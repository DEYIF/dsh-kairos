import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { homeDefinition, serviceContexts } from './home-service-context.ts'
import type { DuplexRuntime } from './duplex-runtime.ts'
import { duration, elapsedMs, meetingTime, type Action, type Agreement, type Grant, type Plan, type Run, type Source } from './agreements.ts'

const selection = { target: z.string().uuid(), revision: z.number().int().positive() }
const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('preview'), text: z.string().trim().min(1).max(500) }),
  z.object({ action: z.literal('edit'), ...selection,
    text: z.string().trim().max(500).optional(), seconds: z.number().int().min(0).max(86400).optional(),
  }).refine(v => !!v.text || v.seconds !== undefined),
  z.object({ action: z.literal('disable'), ...selection }),
  z.object({ action: z.literal('confirm'), id: z.string().uuid() }),
  z.object({ action: z.literal('preference'), text: z.string().trim().max(500) }),
  z.object({ action: z.literal('persona'), text: z.string().trim().max(800) }),
])

interface Preview {
  id: string; source: Source; plan: Plan; version: string
  homePreset?: Pick<Agreement, 'id' | 'revision'>
}
const pending = new WeakMap<DuplexRuntime, Preview>()

const defaultPersona = '自然热情的陪伴伙伴，像身边的朋友一样说话，适时鼓励，尊重现场节奏。'

function preferences(file: string, grant: Grant) {
  try {
    const p = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    if (p.epoch === grant.epoch && p.device === grant.device) return {
      preference: typeof p.text === 'string' ? p.text.trim().slice(0, 500) : '',
      persona: typeof p.persona === 'string' ? p.persona.trim().slice(0, 800) : '',
    }
  } catch { /* Missing or stale local settings use defaults. */ }
  return { preference: '', persona: '' }
}

interface Service {
  kind: 'active' | 'queued' | 'conditional'
  title: string
  detail: string
  agreementId?: string
  runId?: string
  phase?: string
  at?: number
  purpose?: 'cheer'
}

function upcoming(rt: DuplexRuntime, grant: Grant, agreements: Agreement[], contexts: ReturnType<typeof serviceContexts>) {
  const { control, store } = rt
  const now = control.now()
  const { forAgreement, runContexts, cluesByAgreement } = contexts
  const own = new Set(agreements.map(a => a.id))
  const visible = (r: Run) => Object.hasOwn(runContexts, r.id)
  const refs = (r: Run) => ({ runId: r.id, ...(own.has(r.agreement) ? { agreementId: r.agreement } : {}) })
  const open = control.open()
  const runs = open.filter(visible)
  const occupied = new Set(open.map(r => r.agreement))
  const active = new Set(runs.map(r => r.agreement))
  const services: Service[] = []
  const conditions: Service[] = []
  for (const r of runs) {
    const { title, durationSeconds: target, clock } = r.definition
    const counted = meetingTime(r, now)
    if (r.state === 'closed' || r.state === 'revoked') continue
    const status = { running: '进行中', paused: '已暂停', due: '已达标，等待是否继续', extended: '已延长' }[r.state]
    const detail = [status, (clock === 'observed' ? '已确认活动' : '已计时') + duration(counted)]
    if (target) detail.push('目标' + duration(target))
    if (r.muted) detail.push('主动提醒已关闭')
    const remaining = target * 1000 - elapsedMs(r, now)
    const timed = r.state === 'running' && clock === 'elapsed' && remaining > 0
    services.push({ kind: 'active', ...refs(r), title, phase: r.state, detail: detail.join('，'),
      ...(timed ? { at: now + remaining } : {}) })
    if (r.muted || (r.state !== 'running' && r.state !== 'extended')) continue
    const goals = r.tracks.filter(t => !t.until && t.goal.notify).map(t => t.goal.label)
    if (grant.observe && goals.length) conditions.push({ kind: 'conditional', ...refs(r), title: title + ' · 现场提醒',
      detail: '只有画面确认“' + goals.join('”或“') + '”时，才会尝试提醒。' })
    const next = rt.companion.nextCheer?.(r, now)
    if (next !== undefined) conditions.push({ kind: 'conditional', purpose: 'cheer', ...refs(r), title: title + ' · 阶段鼓励',
      detail: '计时达到' + duration(next) + '时，视现场状态和对话空闲情况决定是否鼓励。' })
  }
  const purposes: Partial<Record<Action['purpose'], string>> = {
    start: '开始提示', end: '结束提示', due: '达标询问', reminder: '现场提醒', gap: '观察中断提示', companion: '陪伴鼓励',
  }
  for (const a of store.pending(grant.epoch)) {
    const purpose = purposes[a.purpose]
    if (a.channel !== 'voice' || !a.run || !purpose || !control.valid(a, grant.device)) continue
    const r = store.get('run', a.run)
    if (!r || !visible(r)) continue
    services.push({ kind: 'queued', ...refs(r), phase: a.phase,
      title: r.definition.title + ' · ' + purpose,
      detail: a.phase === 'submitted' ? '已提交播报，等待设备回执。' : '等待设备空闲后播报，过期或条件变化会取消。' })
  }
  for (const a of agreements) {
    if (occupied.has(a.id)) continue
    const d = a.definition
    const tasks = [d.durationSeconds ? '计时' + duration(d.durationSeconds) : '',
      d.goals.length ? '留意' + d.goals.map(t => t.label).join('、') : ''].filter(Boolean)
    conditions.push({ kind: 'conditional', title: d.title, agreementId: a.id,
      detail: '等待现场开始信号“' + d.startWhen + '”，再' + tasks.join('，') + '。' })
  }
  return { agreements: agreements.map(a => ({
    id: a.id, revision: a.revision, group: a.channel === 'feishu', ...homeDefinition(a.definition),
    active: active.has(a.id), context: forAgreement(a),
  })), runContexts, cluesByAgreement, services: [...services, ...conditions] }
}

// Only reachable after the loopback panel checks the private Home credential.
// A group preset is editable only by explicit, versioned selection. No group
// messages or delivery destinations are included in the planner's edit request.
export async function homeAgreements(rt: DuplexRuntime, epoch: number, payload?: unknown) {
  const { control, opts } = rt
  const g = control.grant
  if (!g.active || epoch !== g.epoch) throw new Error('设备授权已变化')
  const file = join(opts.root, 'home-preference.json')
  const contexts = serviceContexts(rt.store, g, control.now(), () => rt.household?.scene(g, control.now()) ?? [])
  const editable = (ctx: typeof contexts) => control.waiting().filter(a =>
    a.channel === 'feishu' ? ctx.eligibleGroup(a) : a.creator === g.device)
  const agreements = editable(contexts)
  const version = (items: Agreement[]) => JSON.stringify(items.map(a => [a.id, a.revision]))
  if (payload === undefined) return { ...preferences(file, g), defaultPersona, ...upcoming(rt, g, agreements, contexts) }

  const data = input.parse(payload)
  if (data.action === 'preference' || data.action === 'persona') {
    const settings = preferences(file, g)
    settings[data.action] = data.text
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify({ epoch, device: g.device, text: settings.preference, persona: settings.persona }), { mode: 0o600 })
    renameSync(tmp, file)
    if (data.action === 'persona') return { ok: true, summary: data.text ? '家庭人设已保存' : '已恢复默认人设' }
    return { ok: true, summary: data.text ? '交流偏好已保存' : '已清除交流偏好' }
  }
  if (data.action === 'confirm') {
    const draft = pending.get(rt)
    const now = control.now()
    if (!draft || data.id !== draft.id || draft.source.epoch !== epoch || draft.source.at < g.since ||
      now - draft.source.at > 120_000 || draft.version !== version(agreements)) throw new Error('预览已失效，请重新预览')
    pending.delete(rt)
    return control.apply(draft.source, draft.plan, false, draft.homePreset)
  }
  const at = control.now()
  const selected = data.action !== 'preview' ? agreements.find(a => a.id === data.target && a.revision === data.revision) : undefined
  if (data.action !== 'preview' && !selected) throw new Error('这项约定已发生变化，请刷新后重试')
  const text = data.action === 'disable' ? '停用后续约定“' + selected!.definition.title + '”'
    : data.text || '将“' + selected!.definition.title + '”的后续目标时长改为' + duration(data.action === 'edit' ? data.seconds! : 0)
  const source: Source = { id: 'home:' + randomUUID(), actor: g.device, epoch, channel: 'home', text, at, received: at }
  const id = randomUUID()
  if (data.action === 'disable') {
    if (selected!.channel === 'feishu') throw new Error('可调整本设备的执行预设，不能从家庭端停用群约定')
    const plan: Plan = { kind: 'control', operation: 'stop', target: selected!.id, startNow: false, apply: 'future' }
    pending.set(rt, { id, source, plan, version: version(agreements) })
    const d = selected!.definition
    return { ok: true, id, title: d.title, operation: 'disable', prior: d.title, startWhen: d.startWhen,
      seconds: d.durationSeconds, clock: d.clock, goals: d.goals, summary: '停用后不再启动此约定，正在进行的活动保持不变。' }
  }
  // Leave room for the response inside Home's 25 s proxy deadline.
  const plan: Plan = data.action === 'edit' && !data.text
    ? { kind: 'revise', definition: { ...selected!.definition, quote: text }, target: selected!.id, startNow: false, apply: 'future' }
    : await rt.planner.plan(source, { grant: g, agreements: selected ? [selected] : agreements.filter(a => a.channel !== 'feishu'),
      homeEdit: !!selected, runs: [], recent: [], valid: () => {
        const live = control.grant
        return live.active && live.epoch === epoch && live.since <= at &&
          version(agreements) === version(editable(serviceContexts(rt.store, live, control.now())))
      } }, AbortSignal.timeout(23_500))
  const current = control.grant
  if (!current.active || epoch !== current.epoch || at < current.since ||
    version(agreements) !== version(editable(serviceContexts(rt.store, current, control.now()))))
    throw new Error('约定或授权已变化，请重试')
  const d = plan.definition
  const prior = agreements.find(a => a.id === plan.target)
  if (!selected && prior?.channel === 'feishu') throw new Error('请先选中要修改的群约定')
  if (selected && (plan.kind !== 'revise' || prior?.id !== selected.id))
    return { ok: false, summary: plan.kind === 'clarify' && plan.detail || '请具体说明要修改这项约定的哪些要求。' }
  if (d && data.action === 'edit' && data.seconds !== undefined) d.durationSeconds = data.seconds
  if (!d || (plan.kind !== 'create' && (plan.kind !== 'revise' || !prior)) || (!d.durationSeconds && !d.goals.length))
    return { ok: false, summary: plan.kind === 'clarify' && plan.detail || '请说明下次活动的时长或需要观察的事项。对话方式请选交流偏好。' }
  if ((!g.observe && (d.goals.length || d.clock === 'observed'))) throw new Error('现场尚未开启画面观察')
  // An app edit cannot start the device, change a running activity or grant external delivery.
  plan.startNow = false
  plan.apply = 'future'
  d.feedback = prior?.definition.feedback ?? 'local'
  d.recurring = prior?.definition.recurring ?? true
  const homePreset = selected?.channel === 'feishu' ? { id: selected.id, revision: selected.revision } : undefined
  pending.set(rt, { id, source, plan, version: version(agreements), homePreset })
  return { ok: true, id, operation: prior ? 'edit' : 'create', title: d.title, prior: prior?.definition.title, startWhen: d.startWhen,
    seconds: d.durationSeconds, clock: d.clock, goals: d.goals.map(t => ({ ...t, reminder: t.notify ? t.reminder : '' })) }
}
