import { randomUUID } from 'node:crypto'
import { captureFrameOnEsp32, type Esp32Health } from './esp32-kind.ts'
import type { RunControl } from './run-control.ts'
import type { HomeEntry } from './run-store.ts'
import { homeRunVisible, observationId, type openArchive } from '../scripts/home/archive.mjs'

type Health = Esp32Health & { standalone?: boolean; videoDisabled?: boolean }
type Result = { ok: true; actionId: string } | { ok: false; reason: string }
type Reply = Pick<HomeEntry, 'text' | 'imageId' | 'runs' | 'announcementId'>

// Both Router and explicit Home controls enter through the private Home channel.
// Only the Host supplies the device, observation session and Outbox destination.
export class HomeDevice {
  private capturing = false

  constructor(private control: RunControl, private health: () => Health | undefined,
    private archive: () => ReturnType<typeof openArchive>, private token: string,
    private signal: AbortSignal, private capture = captureFrameOnEsp32) {}

  private blocked(camera = false) {
    const h = this.health()
    const g = this.control.grant
    if (!g.active || this.signal.aborted) return '设备授权已失效。'
    if (!h?.connected || h.deviceId !== g.device) return 'ESP32 离线，请检查设备连接。'
    if (h.standalone) return '设备在仅对话模式，请先在工作台切回联合模式。'
    if (!h.autonomous) return 'ESP32 正在待机，请在现场按下设备按键后重试。'
    if (h.observationIsolated || !h.observationEpoch) return '现场交互已暂停。'
    if (this.control.open().some(r => r.state === 'paused' || (!camera && r.muted))) return '当前活动已暂停或静音。'
    if (camera && (!g.observe || h.videoDisabled || h.camera === false)) return '现场画面未获授权或摄像头未开启。'
  }

  session() { return this.blocked() ? undefined : this.health()?.observationEpoch }

  status() {
    return this.blocked() ?? (this.health()?.foregroundBusy ? '设备正在对话，可短暂排队。' : '可现场播报。')
  }

  announce(epoch: number, sourceId: string, text: string, requestedSession: string | undefined): Result {
    const { store, grant: g } = this.control
    const parent = store.get('home', sourceId)
    const at = this.control.now()
    if (!parent || parent.role !== 'user' || parent.epoch !== epoch || epoch !== g.epoch ||
      parent.at < Math.max(g.since, at - 60_000) || parent.at > at + 1000)
      return { ok: false, reason: '这条喊话请求已失效，未播报。' }
    const content = text.trim()
    if (!content || content.length > 140 || /[<>\u0000-\u001f]|(?:ou_|oc_|cli_)\w+|https?:\/\//i.test(content))
      return { ok: false, reason: '请用 140 字以内的单行短句喊话，不要包含链接或标签。' }
    const blocked = this.blocked()
    if (blocked) return { ok: false, reason: '没有播报。' + blocked }
    const observationEpoch = this.session()
    if (!observationEpoch || requestedSession !== observationEpoch) return { ok: false, reason: '设备状态已变化，未播报。' }
    if (store.pending(epoch).some(a => a.purpose === 'announcement' && a.sourceId !== sourceId))
      return { ok: false, reason: '上一次喊话还在处理中，这次没有重复下发。' }
    const actionId = this.control.queue({ purpose: 'announcement', sourceId, content, observationEpoch,
      validUntil: at + 20_000 })
    return { ok: true, actionId }
  }

  receipt(epoch: number, id: string) {
    const a = this.control.store.get('action', id)
    if (!a || a.epoch !== epoch || epoch !== this.control.grant.epoch || a.purpose !== 'announcement')
      return '这次喊话的记录已不可用。'
    const quote = '「' + a.content + '」'
    if (a.phase === 'confirmed' && a.result === 'played') return 'ESP32 已播完' + quote
    if (a.result === 'interrupted') return 'ESP32 播报被打断，未完整播出' + quote
    if (a.phase === 'uncertain' || (a.phase === 'submitted' && this.control.now() >= a.validUntil))
      return '尚未收到 ESP32 的完整播放回执。'
    if (a.phase === 'cancelled' || a.phase === 'failed' || this.control.now() >= a.validUntil) {
      if (a.result === 'expired' || a.result === 'stale') return '此次喊话已超时，未确认播出，不会补播。'
      return '未完成播报。' + (this.blocked() ?? '请确认 ESP32 状态后再试。')
    }
    return (a.phase === 'submitted' ? '已下发，等待 ESP32 播放回执' : '已排队，等待 ESP32 空闲') + quote
  }

  // Explicit slash commands are handled only on a new, authenticated chat POST.
  // History, quoted references, reviews and tool outputs cannot trigger them.
  async shortcut(epoch: number, text: string) {
    const photo = text === '/看现场'
    const voice = /^\/喊话(?:\s+|$)/.exec(text)
    if (!photo && !voice) return false
    const { store, grant: g } = this.control
    const at = this.control.now()
    if (this.signal.aborted || !g.active || g.epoch !== epoch) throw new Error('授权已变化')
    const id = randomUUID()
    const record = (reply: Reply) => {
      if (this.signal.aborted || this.control.grant.epoch !== epoch || !this.control.grant.active) return
      store.save('home', { id: 'reply:' + id, at: this.control.now(), epoch, role: 'assistant', ...reply })
    }
    store.atomic(() => {
      store.save('home', { id, epoch, at, role: 'user', text })
      if (!voice) return
      const result = this.announce(epoch, id, text.slice(voice[0].length), this.session())
      record(result.ok ? { text: this.receipt(epoch, result.actionId), announcementId: result.actionId }
        : { text: result.reason })
    })
    if (photo) record(await this.snapshot(epoch))
    return true
  }

  async snapshot(epoch: number, study?: string): Promise<Reply> {
    const blocked = this.blocked(true)
    if (blocked) return { text: '没有拍照。' + blocked }
    if (this.capturing) return { text: '正在获取上一张现场画面。' }
    const { grant: g, store } = this.control
    const observation = this.health()?.observationEpoch
    const runs = this.control.open().map(r => r.id)
    const permitted = () => {
      if (this.signal.aborted || epoch !== this.control.grant.epoch || this.blocked(true) ||
        this.health()?.observationEpoch !== observation) return false
      const live = this.control.open()
      const hidden = store.unshared(epoch)
      return live.length === runs.length && live.every(r => runs.includes(r.id) &&
        homeRunVisible(g, r, store.get('origin', r.sourceId), hidden, this.control.now()))
    }
    const changed = { text: '当前现场不允许查看或状态已改变，未返回画面。' }
    if (!permitted()) return changed
    const requested = this.control.now()
    this.capturing = true
    try {
      const frame = await this.capture({ device: g.device, requireAutonomous: true, token: this.token, signal: this.signal,
        ...(study && { fresh: true }) })
      if (!permitted()) return changed
      if (typeof frame === 'string' || frame.deviceId !== g.device || frame.contentType !== 'image/jpeg')
        return { text: '没有取得设备的最新画面，请稍后重试。' }
      const at = Date.parse(frame.capturedAt)
      const age = this.control.now() - at
      if (!Number.isFinite(age) || age > 1800 || age < -200 || at < g.since || (study && at < requested))
        return { text: '画面已过期，请重新拍摄。' }
      const archive = this.archive()
      const imageId = observationId(epoch, g.device, at)
      if (!archive.image({ ...frame, deviceId: g.device, kind: 'observation', runs: study ? [study] : runs }) || !archive.picture(imageId)) return changed
      return { text: 'ESP32 现场画面', imageId, runs }
    } catch {
      return { text: '暂时无法获取现场画面，请检查摄像头后重试。' }
    } finally { this.capturing = false }
  }
}
