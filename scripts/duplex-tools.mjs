import { setTimeout as delay } from 'node:timers/promises'
import { createWeatherQuery } from './duplex-weather.mjs'
import { rectifyJpeg } from './device-media.mjs'
import { promptText } from './prompt-text.mjs'
import { studyManagement } from './study-management.mjs'

export { studyManagement }

const operations = ['start', 'pause', 'resume', 'finish', 'status', 'continue', 'stop']
const lookupKinds = ['search', 'recall']
const description = name => promptText('omni-tools#' + name)
const failure = key => ({ ok: false, error: description(key) })
const string = (name, values) => ({ type: 'string', description: description(name), ...(values && { enum: values }) })
const tool = (name, properties = {}, required = [], details = name) => ({
  type: 'function', function: { name, description: description(details), parameters: { type: 'object', properties, required } },
})

export function duplexTools({ inspectEnabled, harnessEnabled, controls, studyEnabled, studyState = studyEnabled ? 'live' : undefined }) {
  const waiting = studyState === 'waiting'
  const general = !studyState || waiting
  const student = studyState === 'live' || studyState === 'paused'
  return [
    tool('stay_quiet'),
    tool('get_weather', {
      place: string('place'), region: string('region'), englishPlace: string('englishPlace'),
      timeRange: string('timeRange', ['now', 'daily']),
      dayOffset: { type: 'integer', minimum: 0, maximum: 7, description: description('dayOffset') },
    }, ['place', 'timeRange']),
    ...(harnessEnabled ? [
      tool('quick_lookup', { kind: string('kind', lookupKinds), query: string('query') }, ['kind', 'query']),
    ] : []),
    ...(general && harnessEnabled ? [tool('ask_harness', { task: string('task') }, ['task'],
      waiting ? 'general-harness' : 'ask_harness')] : []),
    ...(inspectEnabled ? [tool('inspect_view', {
      question: string('question'),
      corners: { type: 'array', items: { type: 'number' }, description: description('corners') },
    }, ['question'])] : []),
    ...(controls && general ? [tool('control_run', { operation: string('operation', operations) }, ['operation'],
      waiting ? 'general-control' : 'control_run')] : []),
    ...(controls && student ? [tool('study_student', {
      intent: string('study-intent', ['question','answer','feedback','note','help']),
      visual: string('study-visual'),
    }, ['intent'])] : []),
  ]
}

export async function inspectView({ url, model, apiKey, fetcher = fetch }, frame, args, signal, onSubmitted) {
  const { question, corners } = args
  const failed = failure('inspect-failed')
  if (!frame || !model || !url || !question || typeof question !== 'string') return failed
  const image = bytes => ({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + bytes.toString('base64') } })
  const content = [image(frame.bytes)]
  if (corners) {
    try {
      const cropped = rectifyJpeg(frame.bytes, corners)
      if (cropped) content.push(image(cropped))
    } catch {}
  }
  content.push({ type: 'text', text: question.slice(0, 500) })
  const endpoint = url.replace(/\/+$/, '')
  const request = fetcher(endpoint.endsWith('/chat/completions') ? endpoint : endpoint + '/chat/completions', {
    method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({
      model, max_tokens: 420,
      messages: [
        { role: 'system', content: description('inspect') },
        { role: 'user', content },
      ],
    }),
  })
  // Even when the service rejects the request this is the frame we submitted.
  onSubmitted?.(frame)
  const response = await request
  if (!response.ok) {
    await response.body?.cancel()
    return failed
  }
  const value = (await response.json())?.choices?.[0]?.message?.content
  return typeof value === 'string' && value.trim() ? { ok: true, observation: value.slice(0, 1200), capturedAt: frame.capturedAt } : failed
}

// Only pass the public result fields to Omni, never raw errors or Host metadata.
function lookupResult(result, kind, failed) {
  const status = result?.status
  if (status === 'running') return { ...failure('recall-running'), status }
  if (['denied', 'failed', 'missing'].includes(status)) return { ...failed, status }
  if ((status && status !== 'completed') || result?.ok !== true ||
    typeof result.answer !== 'string' || !result.answer.trim()) return failed
  const sources = Array.isArray(result.sources)
    ? result.sources.filter(s => typeof s === 'string' && s.trim()).slice(0, 5).map(s => s.slice(0, 300)) : []
  if (kind === 'search' && !sources.length) return failed
  return {
    ok: true, answer: result.answer.trim().slice(0, 2000),
    ...(typeof result.query === 'string' && { query: result.query.slice(0, 500) }),
    ...(sources.length && { sources }),
    ...(status && { status }),
    ...(['played', 'interrupted', 'uncertain', 'failed', 'pending'].includes(result.playback) && { playback: result.playback }),
  }
}

export function createDuplexToolRunner({ vision, readFrame, runUrl, harnessUrl, token, canControl, readStudy, trace, fetcher = fetch, onInspect }) {
  const weather = createWeatherQuery()
  return async (name, args, { context, signal, transcriptPromise, callId }) => {
    signal.throwIfAborted()
    if (name === 'get_weather') {
      const result = await weather(args, signal)
      trace('duplex.weather', { callId, turnId: context?.turnId, requestId: result.requestId,
        source: result.source, place: result.place, time: result.time, timezone: result.timezone,
        ok: result.ok, error: result.error })
      return result
    }
    if (name === 'quick_lookup' && harnessUrl) {
      const kind = args?.kind
      const query = typeof args?.query === 'string' ? args.query.trim() : ''
      if (!lookupKinds.includes(kind) || !query || query.length > 500) return failure('tool-failed')
      const failed = failure(kind === 'recall' ? 'recall-failed' : 'lookup-failed')
      if (!context?.deviceId || !context.turnId || !context.observationEpoch || !callId || !canControl?.(context)) return failed
      const { deviceId, turnId, at, observationEpoch } = context
      const started = Date.now()
      let ok = false
      try {
        // Resolve only this device's authorized voice results at the Host. Never
        // copy the /say stream (also used for private reminders) into live chat.
        const response = await fetcher(new URL('lookup', harnessUrl).href, {
          method: 'POST', redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(kind === 'recall' ? 3000 : 15_000)]),
          headers: { 'content-type': 'application/json', 'x-kairos-token': token },
          body: JSON.stringify({ deviceId, turnId, requestId: `${turnId}:${callId}`, at, observationEpoch, kind, query }),
        })
        if (!response.ok) {
          await response.body?.cancel()
          return failed
        }
        const result = await response.json()
        if (signal.aborted || !canControl(context)) return failed
        const output = lookupResult(result, kind, failed)
        ok = output.ok
        return output
      } catch {
        return failed
      } finally {
        trace('duplex.lookup', { callId, turnId, kind, ok, elapsedMs: Date.now() - started })
      }
    }
    // Check the live scope again at dispatch. A just-enabled service may
    // supersede the tool list that the model saw when this turn started.
    const transcript = () => Promise.race([transcriptPromise, delay(2000, '', { signal, ref: false })])
    let verified
    if (readStudy && (name === 'ask_harness' || name === 'control_run')) {
      verified = await transcript()
      const study = await readStudy()
      const states = [context?.studyState, study?.state].filter(Boolean)
      if (states.some(state => state !== 'waiting')) return failure('study-denied')
      if (states.length && (!verified || studyManagement(verified) || studyManagement(args.task))) return failure('study-denied')
      signal.throwIfAborted()
      if (!canControl(context)) return failure('unconfirmed')
    }
    if (name === 'ask_harness' && harnessUrl) {
      const task = typeof args?.task === 'string' ? args.task.trim().slice(0, 4000) : ''
      if (!task) return failure('task-missing')
      const started = Date.now()
      try {
        const response = await fetcher(harnessUrl, {
          method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          headers: { 'content-type': 'application/json', 'x-kairos-token': token },
          body: JSON.stringify({
            task,
            deviceId: context?.deviceId || 'lckfb-szpi',
            turnId: context?.turnId || 'turn',
            requestId: `${context?.turnId || 'turn'}:${callId || 'call'}`,
            at: context?.at || new Date().toISOString(),
          }),
        })
        if (!response.ok) {
          await response.body?.cancel()
          trace('duplex.harness', { callId, turnId: context?.turnId, ok: false, status: 'http_' + response.status, elapsedMs: Date.now() - started })
          return failure('task-failed')
        }
        const result = await response.json()
        trace('duplex.harness', { callId, turnId: context?.turnId, ok: result?.ok === true, status: result?.status, elapsedMs: Date.now() - started })
        return {
          ok: result?.ok === true,
          status: result?.status,
          ...(result?.answer ? { answer: String(result.answer).slice(0, 800) } : {}),
          ...(result?.summary ? { summary: String(result.summary).slice(0, 400) } : {}),
          ...(result?.error ? { error: String(result.error).slice(0, 300) } : {}),
        }
      } catch {
        trace('duplex.harness', { callId, turnId: context?.turnId, ok: false, status: 'error', elapsedMs: Date.now() - started })
        return failure('task-unavailable')
      }
    }
    if (name === 'inspect_view' && vision) {
      const frame = await readFrame(context, signal)
      signal.throwIfAborted()
      const result = await inspectView(vision, frame, args, signal, submitted => onInspect?.(context, submitted))
      trace('duplex.inspect', { callId, turnId: context?.turnId, sequence: frame?.sequence,
        capturedAt: frame?.capturedAt, ok: result.ok })
      return result
    }
    const studying = name === 'study_student'
    if (runUrl && (studying || name === 'control_run' && operations.includes(args.operation))) {
      if (context.controlSent) return failure('already-submitted')
      const text = verified ?? await transcript()
      signal.throwIfAborted()
      if (text && canControl(context)) {
        context.controlSent = true
        const response = await fetcher(runUrl, {
          method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(3300)]),
          headers: { 'content-type': 'application/json', 'x-kairos-token': token },
          body: JSON.stringify({
            text, deviceId: context.deviceId, turnId: context.turnId, requestId: context.turnId,
            at: context.at, observationEpoch: context.observationEpoch, operation: studying ? 'study' : args.operation,
            ...(studying && { intent: args.intent, visual: typeof args.visual === 'string' && args.visual.trim() ?
              args.visual.trim().slice(0, 50) : undefined }),
          }),
        })
        if (!response.ok) await response.body?.cancel()
        else {
          const result = await response.json()
          if (signal.aborted || !canControl(context)) return failure('unconfirmed')
          const pending = result?.status === 'pending'
          trace('duplex.control', { turnId: context.turnId, operation: args.operation,
            status: pending ? 'pending' : result?.ok === true ? 'confirmed' : 'unconfirmed' })
          // This is the result at submission time only. A later question can read
          // the current run without copying any unrelated /say into Omni.
          if (pending) return { ok: false, accepted: true, status: 'pending', followUp: 'status', summary: description('control-pending') }
          return { ok: result?.ok === true, status: result?.status, summary: String(result?.summary ?? '').slice(0, 600) }
        }
      }
    }
    return failure('unconfirmed')
  }
}
