import { promptText } from './prompt-text.ts'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { canCite, evidenceFingerprint, evidenceLimits, goalSchema, planSchema, trusted, type Definition, type Agreement, type Grant, type Plan, type Run, type Source } from './agreements.ts'

export interface IntentContext {
  grant: Grant
  agreements: Agreement[]
  runs: Run[]
  recent: Source[]
  homeEdit?: boolean
  valid?: () => boolean
}

// The model proposes changes. The host resolves identities, source quotes,
// timing defaults, active targets and reporting scope.
const goalInput = goalSchema.omit({ condition: true }).extend({
  trigger: goalSchema.shape.condition.optional(),
  condition: goalSchema.shape.condition.optional(),
})
const draftGoal = goalInput.transform(({ trigger, condition, ...goal }) => ({ ...goal, condition: trigger ?? condition }))

const draft = planSchema.omit({ definition: true }).extend({
  inferred: z.boolean().optional(),
  evidence: z.unknown().optional(),
  definition: z.object({
    title: z.string(), subject: z.string(), quote: z.string(), startWhen: z.string(), finishWhen: z.string(),
    durationSeconds: z.number(), netEvidence: z.string().nullish(), activity: z.string().nullish(),
    goals: z.array(draftGoal), assistance: z.array(z.string()), recurring: z.boolean(),
    feedback: z.enum(['requester', 'local']), startNow: z.boolean(),
  }).partial().nullish(),
})

const citation = z.object({ ref: z.string(), quote: z.string().min(1).max(evidenceLimits.length) })

// Only aliases may cross the tool boundary. Never expose the delivery path,
// an answer to a live question, or an arbitrary source identifier as a tool input.
export const intentDecision = z.strictObject({
  id: z.string().uuid(),
  plan: draft.omit({ offer: true }).extend({
    target: z.string().regex(/^[AR][1-9]\d*$/).nullish(),
    evidence: z.array(citation.extend({ ref: z.string().regex(/^M[1-9]\d*$/) }).strict()).max(evidenceLimits.count).optional(),
    definition: draft.shape.definition.unwrap().unwrap().extend({
      goals: z.array(goalInput.strict()).max(8).optional(),
    }).strict().nullish(),
  }).strict(),
})

function resolveEvidence(raw: unknown, candidates: Map<string, Source>) {
  const spans: NonNullable<Plan['evidence']> = []
  if (!Array.isArray(raw)) return spans
  for (const item of raw) {
    const parsed = citation.safeParse(item)
    if (!parsed.success) continue
    const { ref, quote } = parsed.data
    const source = candidates.get(ref)
    if (!source || !quote.trim() || !quote.isWellFormed() || spans.some(i => i.sourceId === source.id)) continue
    const start = source.text.slice(0, evidenceLimits.visible).indexOf(quote)
    if (start < 0) continue
    spans.push({ sourceId: source.id, start, end: start + quote.length, fingerprint: evidenceFingerprint(source) })
    if (spans.length === evidenceLimits.count) break
  }
  return spans
}

function publicInput(s: Source, g: Grant) {
  const group = s.channel === 'feishu'
  const scope = [s.appId, s.tenantKey, s.epoch, s.chat, s.actor]
  return {
    channel: s.channel,
    senderRef: group ? createHash('sha256').update(JSON.stringify(scope)).digest('hex').slice(0, 16) : undefined,
    senderRole: group ? s.actor === g.owner ? 'owner' : 'member' : undefined,
    senderNickname: group ? s.groupNickname || null : undefined,
    nicknameSource: group ? s.nicknameSource ?? (s.groupNickname ? 'snapshot' : 'unavailable') : undefined,
    text: s.text.slice(0, evidenceLimits.visible), topic: s.topic,
  }
}

function relatedInput(current: Source, prior: Source, grant: Grant) {
  if (prior.id === current.id || prior.epoch !== grant.epoch || prior.at < grant.since ||
    prior.at > current.at || prior.channel !== current.channel) return false
  if (current.channel === 'voice') return trusted(grant, prior)
  // Include same-group speakers for context only. The current operation still requires trusted().
  return !!prior.actor && !!current.chat && current.chat === prior.chat &&
    (grant.chat === '*' || prior.chat === grant.chat) &&
    current.appId === prior.appId && current.tenantKey === prior.tenantKey
}

function describe(d: Definition) {
  return {
    title: d.title, subject: d.subject, startWhen: d.startWhen, durationSeconds: d.durationSeconds,
    activity: d.activity, recurring: d.recurring, feedback: d.feedback,
    goals: d.goals.map(({ condition, ...goal }) => ({ ...goal, trigger: condition })),
  }
}

// Ownership and the last editor may differ (e.g. a Home edit of a group preset).
// Older, revised agreements do not reliably identify their creating channel.
function describeOrigin(a: Agreement) {
  if (!a.origin) return a.revision === 1 ? { createdFrom: a.channel } : undefined
  const { createdFrom, updatedFrom, homeIntent } = a.origin
  return { createdFrom, updatedFrom, homeIntent }
}

function single(value: unknown) {
  return Array.isArray(value) && value.length === 1 ? value[0] as unknown : value
}

function clarify(detail = '需要操作哪一项活动？') {
  return planSchema.parse({ kind: 'clarify', detail })
}

function resolveTarget<T extends { id: string }>(items: T[], alias: string, id?: string | null) {
  if (!id) return items.length === 1 ? items[0] : undefined
  return items.find((item, i) => id === item.id || id === alias + (i + 1))
}

export function prepareIntent(s: Source, ctx: IntentContext, householdPolicy?: string) {
  const g = ctx.grant
  if (!trusted(g, s)) return
  const mayReport = g.share && (s.channel === 'feishu' || !!g.owner)
  const agreements = ctx.agreements.filter(a => a.epoch === g.epoch && a.state === 'waiting')
  // An inferred follow-up must not take over a different speaker's agreement or expand a report.
  const canSupplement = (a: Agreement) => a.channel === 'feishu' && a.creator === s.actor &&
    a.definition.feedback === 'local' && !a.definition.goals.some(goal => goal.notify)
  const runs = ctx.runs.filter(r => r.epoch === g.epoch && r.start <= s.at && !r.end && r.state !== 'revoked' && r.state !== 'closed')
  const recent = ctx.recent.filter(i => relatedInput(s, i, g))
    .sort((a, b) => a.at - b.at).slice(-10)
  const candidates = new Map<string, Source>()
  const policy = householdPolicy?.trim()
  const input = {
    subject: g.subject, mayReport,
    agreements: agreements.map((a, i) => ({
      id: 'A' + (i + 1), ...describe(a.definition), origin: policy ? describeOrigin(a) : undefined,
      canSupplement: s.channel === 'feishu' ? canSupplement(a) : undefined,
    })),
    running: runs.map((r, i) => {
      const index = agreements.findIndex(a => a.id === r.agreement)
      return {
        id: 'R' + (i + 1), state: r.state, title: r.definition.title,
        agreement: index < 0 ? undefined : 'A' + (index + 1),
        activeDefinition: r.version === agreements[index]?.revision ? undefined : describe(r.definition),
      }
    }),
    recent: recent.map(item => {
      const index = runs.findIndex(r => r.id === item.run)
      const ref = canCite(g, s, item) ? 'M' + (candidates.size + 1) : undefined
      if (ref) candidates.set(ref, { ...item })
      return { ...publicInput(item, g), ref, run: index < 0 ? undefined : 'R' + (index + 1) }
    }),
    current: { ...publicInput(s, g), homeIntent: policy && s.channel === 'home' ? s.homeIntent : undefined },
  }
  const intent = (key: string) => promptText('run-intent#' + key)
  const rules = [intent('intent')]
  if (s.channel === 'feishu') rules.push(intent('concern'))
  if (policy) rules.push(policy, intent('policy'))
  if (s.channel === 'home') {
    rules.push(intent(policy && s.homeIntent === 'discovery' ? 'discovery' : 'home'), intent('future'))
    if (policy) rules.push(intent('notify'))
    if (ctx.homeEdit) rules.push(intent('edit'))
  } else if (candidates.size) rules.push(promptText('run-intent#evidence', evidenceLimits))
  const prompt = rules.join('\n')
  const resolve = (value: unknown): Plan => {
    const result = draft.safeParse(single(value))
    if (!result.success) throw new Error('约定结构校验失败 ' + result.error.issues.map(i => i.path.join('.')).slice(0, 4).join(','))
    const { kind, definition: d, target, operation, detail, offer, startNow, apply, inferred } = result.data
    if (kind === 'ignore' || kind === 'clarify') return planSchema.parse({ kind, detail })
    if (inferred && (s.channel !== 'feishu' || (kind !== 'create' && kind !== 'revise'))) return clarify()
    const run = resolveTarget(runs, 'R', target)
    const agreement = resolveTarget(agreements, 'A', target) ??
      (target && run ? agreements.find(a => a.id === run.agreement) : undefined)
    if (kind === 'question') {
      if (!run || run.state === 'paused' || s.channel !== 'voice' || !detail) return planSchema.parse({ kind: 'ignore' })
      const prior = recent.some(i => i.run === run.id && i.channel === 'voice' && i.topic && i.at >= run.start)
      return planSchema.parse({ kind, target: run.id, detail, offer: prior ? offer : undefined })
    }
    if (kind === 'control') {
      const live = run ?? (agreement && target ? runs.find(r => r.agreement === agreement.id) : undefined)
      const id = operation === 'start' || operation === 'stop' ? agreement?.id : live?.id
      if (!operation || !id) return clarify()
      const continuation = operation === 'continue' || operation === 'resume'
      return planSchema.parse({ kind, operation: continuation ? (live?.state === 'due' ? 'continue' : 'resume') : operation, target: id })
    }
    if (kind === 'revise' && !agreement) return clarify()
    if (!d) return clarify('具体想让我留意什么？')
    const prior = kind === 'revise' ? agreement : undefined
    if (inferred && prior && !canSupplement(prior)) return clarify('需要调整已有的约定吗？')
    const current = prior && !inferred && apply === 'current' ? runs.find(r => r.agreement === prior.id) : undefined
    const base = current?.definition ?? prior?.definition
    const { netEvidence, activity, startNow: defStartNow, ...changes } = d
    const immediate = /^(现在|立刻|立即|马上|当下)(开始|启动|执行)?$/.test((d.startWhen ?? '').trim())
    const effectiveStartNow = !inferred && Boolean(startNow || defStartNow || (kind === 'create' && immediate))
    const quote = s.text.length <= 500 ? s.text.trim() : d.quote
    if (!quote || !s.text.includes(quote)) return clarify('请用一句话说明本次要求。')
    if (netEvidence && (!activity || !quote.includes(netEvidence))) return clarify('哪些时间应该计入这次活动？')
    const observed = !!netEvidence || (activity !== null && base?.clock === 'observed')
    const subject = base?.subject || g.subject || d.subject
    if (!subject || (!g.subject && !base && subject === s.groupNickname)) return clarify('你想让我协助谁？')
    const definition = {
      ...base, ...changes, subject, quote,
      feedback: mayReport && !inferred ? d.feedback ?? base?.feedback ?? 'requester' : 'local',
      clock: observed ? 'observed' : 'elapsed',
      activity: observed ? activity ?? base?.activity : undefined,
    }
    // An inferred follow-up may add a silent goal, never replace existing settings or reminders.
    if (inferred) {
      const goals = [...(base?.goals ?? [])]
      for (const goal of changes.goals ?? []) {
        if (!goal.condition) return clarify('具体要留意什么情况？')
        if (!goals.some(g => g.condition === goal.condition)) goals.push({ ...goal, condition: goal.condition, notify: false })
      }
      if (goals.length > 8) return clarify('要保留哪些观察项？')
      if (base) Object.assign(definition, base, { quote })
      else if (immediate || !changes.startWhen) definition.startWhen = '现场明确宣布开始这项活动'
      definition.goals = goals
    }
    const plan = planSchema.safeParse({
      kind, target: prior?.id, startNow: effectiveStartNow, apply: inferred ? 'future' : apply, definition,
    })
    if (!plan.success) throw new Error('约定结构校验失败 ' + plan.error.issues.map(i => i.path.join('.')).slice(0, 4).join(','))
    const evidence = resolveEvidence(result.data.evidence, candidates)
    return evidence.length ? { ...plan.data, evidence } : plan.data
  }
  return { prompt, input, resolve }
}
