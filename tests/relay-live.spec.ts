import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { expect, test } from 'vitest'
import { agentTools } from '../src/agent-tools.ts'
import { AvailabilityStore } from '../src/availability.ts'
import { JsonState } from '../src/data.ts'
import { EmergentServices } from '../src/emergent-services.ts'
import { createEsp32Voice } from '../src/esp32-voice.ts'
import { EventStore } from '../src/events.ts'
import { FactStore } from '../src/facts.ts'
import { watchInbox } from '../src/inbox.ts'
import { MemoRsiClient } from '../src/memo-rsi-client.ts'
import { ObservationStore } from '../src/observations.ts'
import { ProactiveBridge } from '../src/proactive-bridge.ts'
import { readPrompt } from '../src/prompts.ts'
import { ReportStore } from '../src/reports.ts'
import { rsiTools } from '../src/rsi-tools.ts'
import { registerFactTools } from '../src/tools.ts'
import { UnitStore } from '../src/units.ts'

// Real DeepSeek native tool calls and DSH ToolRuntime. The loop is local, not a deployed master session.
const mode = process.env.KAIROS_RELAY_LIVE
test.runIf(mode === '1' || mode === 'voice' || mode === 'novel' || mode === 'fresh')('isolated inbox relay registration on DeepSeek', async () => {
  const lab = resolve('docs/internal/relay-lab')
  const fixture = readFileSync(resolve('tests/fixtures/relay', mode === '1' ? 'sealed.json' : mode + '.json'))
  const cases = JSON.parse(fixture.toString()).cases
  const key = process.env.MEMO_RSI_LEAN_DEEPSEEK_KEY || parseEnv(readFileSync('.env', 'utf8')).MEMO_RSI_LEAN_DEEPSEEK_KEY
  if (!key) throw new Error('Missing DeepSeek credentials')
  const load = createRequire(resolve(process.env.DSH_SUPERAGENT_ROOT || '../dsh-superagent-rsi', 'package.json'))
  const { Context } = load('@deepseek-ai/cordis')
  const { ToolRuntime } = load('@deepseek-ai/dsh-tools')
  const { default: SystemPrompt } = load('@deepseek-ai/dsh-system-prompt')
  mkdirSync(lab, { recursive: true })
  const evidence = mkdtempSync(join(lab, 'run-' + Date.now() + '-'))
  const template = await readPrompt(resolve('config'), 'inbox')
  const model = 'deepseek-flash'
  const record = (id: string, row: object) => appendFileSync(join(evidence, id + '.jsonl'),
    JSON.stringify({ at: new Date().toISOString(), ...row }).replaceAll(key, '[redacted]') + '\n')
  record('manifest', { model, fixture: createHash('sha256').update(fixture).digest('hex'), template })
  console.log(evidence)
  async function run(c: (typeof cases)[number]) {
    const started = performance.now()
    const dir = mkdtempSync(join(tmpdir(), 'relay-'))
    const ctx = new Context()
    const plugins = [ctx.plugin(SystemPrompt), ctx.plugin(ToolRuntime)]
    await new Promise(resolve => setImmediate(resolve))
    const state = new JsonState(join(dir, 'state.json'))
    const facts = new FactStore(state)
    const units = new UnitStore(state)
    const events = new EventStore(state)
    const observations = new ObservationStore(state)
    const availability = new AvailabilityStore(state)
    const reports = new ReportStore(state)
    const workspaceDir = join(dir, 'work')
    const inboxDir = join(dir, 'kairos-inbox', 'feishu')
    mkdirSync(workspaceDir)
    mkdirSync(inboxDir, { recursive: true })
    const principal = { name: '小林', feishuUserId: 'ou_synthetic_owner' }
    const client = new MemoRsiClient('http://isolated.invalid', async url => {
      // No sidecar, no network. The production trace path handles unavailability locally.
      if (new URL(String(url)).pathname === '/sources/upsert') return Response.json({ ok: true })
      return Response.json({}, { status: 503 })
    })
    let relay: { id: string, prompt: string } | undefined
    const host = { masterId: 'isolated', outbox: { withdraw() {} }, sessions: {
      async prompt(_session: string, request: string, text: string) {
        relay = { id: 'dsh-superagent:' + request, prompt: text }
      },
    } } as never
    const deps = { state, facts, units, events, principal, host, client }
    const services = new EmergentServices({ ...deps, enabled: true })
    const bridge = new ProactiveBridge({ ...deps, services })
    const voice = createEsp32Voice({ host, observations, dataDir: dir, state,
      serviceContext: () => services.context(), onUtterance: obs => bridge.routeUtterance(obs),
      notify: message => record(c.id, { isolatedVoiceReply: message.text }),
    })
    const session = { id: 'isolated' }
    const listeners = new Map()
    const agent = { id: session.id, session, ctx }
    const context = { agents: new Map([[session.id, agent]]), on(event: string, fn: unknown) { listeners.set(event, fn) } }
    const dispose = registerFactTools(context as never, host, facts, events, resolve('config'), units,
      observations, undefined, undefined, { principal, inboxState: state, reports, workspaceDir, dataDir: dir, availability,
        esp32Reply: voice.reply,
        extraTools: [...rsiTools({ client, state, defaultActor: principal.feishuUserId }), ...agentTools(services)] })
    // Device and delivery tools remain visible for selection, but never execute outside the sandbox.
    const tools = ctx.tools.schemas().map((schema: object) => ({ type: 'function', function: schema }))
    record(c.id, { tools: tools.map((t: any) => t.function.name) })
    let sequence = 0
    const messages: any[] = []
    const issues: string[] = []
    async function route(text: string) {
      const now = new Date()
      relay = undefined
      if (c.channel === 'voice') {
        const result = await voice.utterance({ text, deviceId: 'local-synthetic', requestId: c.id + '-' + sequence++,
          at: now.toISOString(), duringPlayback: false })
        record(c.id, { voiceInput: text, result })
        return 'voice:' + result.observationId
      }
      const msg = { text, id: 'om_' + c.id + '_' + sequence++, source: 'feishu', sender: c.sender,
        conversation: 'oc_' + c.room, at: now.toISOString(), capturedAt: now.toISOString(), chat_type: 'group' }
      writeFileSync(join(inboxDir, msg.id + '.json'), JSON.stringify(msg))
      const control = new AbortController()
      const inboxHost = { masterId: session.id, sessions: {
        async prompt(_session: string, request: string, text: string) {
          relay = { id: 'dsh-superagent:' + request, prompt: text }
          control.abort()
        },
      } }
      await watchInbox({
        ctx: { ready: Promise.resolve(), state, configured: () => true, config: () => ({ batchSize: 1 }),
          deployment: { stateDir: dir, configDir: resolve('config') },
          report(_kind: string, value: object) { record(c.id, { inbox: value }) },
        } as never,
        host: inboxHost as never, events, observations, facts, availability, principal,
        signal: AbortSignal.any([control.signal, AbortSignal.timeout(4000)]),
        onInboundBatch: async batch => { await bridge.ingestInboxBatch(batch) },
        serviceContext: batch => services.context(batch[0]?.conversation),
      })
      return 'feishu:' + msg.id
    }
    async function turn(text: string, target: number) {
      const turnStarted = performance.now()
      const source = await route(text)
      if (!relay) throw new Error('Missing production relay')
      const { id, prompt } = relay
      const event = listeners.get('session/event')
      event(session, { type: 'turn/start' })
      event(session, { type: 'user/message', data: { id, source: { kind: 'dsh-superagent', form: 'relay' } } })
      messages.push({ role: 'user', content: prompt })
      record(c.id, { prompt })
      for (let i = 0; i < 6; i++) {
        const response = await fetch('https://api.deepseek.com/chat/completions', {
          method: 'POST', signal: AbortSignal.timeout(120_000),
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
          body: JSON.stringify({ model, messages, tools, thinking: { type: 'enabled' } }),
        })
        if (!response.ok) throw new Error('DeepSeek HTTP ' + response.status)
        const body = await response.json() as any
        const answer = body.choices[0].message
        const { reasoning_content, ...visible } = answer
        const finish = body.choices[0].finish_reason
        record(c.id, { responseId: body.id, model: body.model, answer: visible, finish, usage: body.usage })
        if (finish !== 'stop' && finish !== 'tool_calls') throw new Error('Model stopped with ' + finish)
        messages.push(answer)
        if (!answer.tool_calls?.length) break
        for (const call of answer.tool_calls) {
          const name = call.function.name
          const args = JSON.parse(call.function.arguments)
          const reply = name === 'kairos_device_say' && typeof args.replyTo === 'string'
          const blocked = (!reply && name.startsWith('kairos_device_')) || name === 'kairos_fact_deliver'
          const result = blocked ? { isError: true, content: [{ text: 'External action disabled' }] }
            : await ctx.tools.execute({ callId: call.id, name, arguments: args,
              signal: AbortSignal.timeout(10_000) })
          record(c.id, { callId: call.id, name, result })
          messages.push({ role: 'tool', tool_call_id: call.id, content: result.content.map((b: any) => b.text).join('\n') })
          if (result.isError || result.value?.ok === false) issues.push('tool error ' + name)
        }
        if (i === 5) issues.push('tool loop limit')
      }
      event(session, { type: 'turn/end' })
      const active = services.visualTargets()
      const offers = services.overview().offers
      record(c.id, { source, target, services: services.services(), active, actions: services.actions(), offers,
        turnMs: Math.round(performance.now() - turnStarted) })
      if (active.length !== target || active.some(s => s.action !== 'voice' || !s.evidenceIds.includes(source)))
        issues.push('registration ' + source)
      if (services.actions().length || offers.length) issues.push('unexpected extra action or offer')
    }
    try {
      let oldId
      if (c.prior) {
        await turn(c.prior, 1)
        oldId = services.visualTargets()[0]?.serviceId
        if (oldId) services.command(oldId, 'stop')
        record(c.id, { stopped: oldId, services: services.services() })
      }
      for (const [i, text] of c.messages.entries()) await turn(text, c.counts[i])
      if (c.final && (services.services().length !== 1 || services.services()[0]?.state !== c.final))
        issues.push('expected final service state ' + c.final)
      if (c.prior && (!oldId || !services.services().some(s => s.serviceId === oldId && s.state === 'stopped')))
        issues.push('prior service missing or no longer stopped')
    } catch (error) {
      issues.push(String(error).replaceAll(key, '[redacted]').slice(0, 300))
    } finally {
      record(c.id, { issues, elapsedMs: Math.round(performance.now() - started) })
      console.log(c.id, issues.length ? issues : 'structural pass')
      dispose()
      for (const plugin of plugins.reverse()) plugin.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    }
    return issues.map(issue => [c.id, issue])
  }
  const results = []
  for (let i = 0; i < cases.length; i += 3) results.push(...await Promise.all(cases.slice(i, i + 3).map(run)))
  expect(results.flat()).toEqual([])
}, 900_000)
