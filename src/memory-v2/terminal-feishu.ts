import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { INBOX_SEND_URL } from '../inbox-kind.ts'
import type { ReportAttachment } from './report-delivery.ts'
import type { NoticeAction } from './runtime.ts'

export const FEISHU_NOTICE_CHANNEL = 'feishu-private'

export type FeishuDeliveryMessage = Pick<NoticeAction, 'id' | 'scopeId' | 'recipientId' | 'text' | 'channel' | 'report'>

export interface FeishuNoticeOptions<Action extends FeishuDeliveryMessage = NoticeAction> {
  /** The local bridge's configured files root. */
  workDir: string
  resolveUserId(action: Action): string | undefined
  readAttachment?: (action: Action) => ReportAttachment | undefined
  token?: string
  endpoint?: string
  fetchImpl?: typeof fetch
}

export type FeishuResult = 'sent' | 'gone' | { status: 'unknown'; detail?: string }
const maxAttachmentBytes = 20 * 1024 * 1024
const extensions = new Set(['.md', '.txt', '.csv', '.html', '.doc', '.docx', '.pdf', '.ppt', '.pptx', '.xls', '.xlsx', '.json', '.png', '.jpg', '.jpeg', '.webp', '.gif'])

/** Sends a bound private notice at most once through the configured local bridge. */
export function createFeishuNoticeTransport<Action extends FeishuDeliveryMessage = NoticeAction>(
  options: FeishuNoticeOptions<Action>,
): (action: Action) => Promise<FeishuResult> {
  const endpoint = new URL(options.endpoint ?? INBOX_SEND_URL)
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.pathname !== '/send'
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('Invalid local Feishu bridge endpoint')
  const send = options.fetchImpl ?? fetch
  const token = options.token?.trim()

  return async action => {
    if (action.channel !== FEISHU_NOTICE_CHANNEL) return 'gone'
    const userId = options.resolveUserId(action)
    if (!userId || userId.trim() !== userId || !/^ou_[A-Za-z0-9_-]+$/u.test(userId) || !action.text.trim()) return 'gone'

    mkdirSync(options.workDir, { recursive: true })
    const root = realpathSync(options.workDir)
    const journal = ownedDir(root, 'kairos-feishu')
    const directory = ownedDir(journal, digest(action.id))
    const attempt = join(directory, 'attempt.json')
    const receipt = join(directory, 'receipt.json')
    const signature = digest(JSON.stringify([action.id, action.scopeId, action.recipientId, userId, action.text, action.report]))
    const claim = JSON.stringify({ signature })
    if (existsSync(attempt)) return existingResult(attempt, receipt, claim)

    const path = action.report && stageReport(directory, action.report.digest, options.readAttachment?.(action))
    if (action.report && !path) return 'gone'
    if (!publish(directory, attempt, claim)) return existingResult(attempt, receipt, claim)

    const result = await deliver(send, endpoint, token, { id: action.id, userId, text: action.text, ...(path ? { files: [path] } : {}) })
    if (typeof result === 'string') publish(directory, receipt, JSON.stringify(result))
    return result
  }
}

function stageReport(directory: string, expectedDigest: string, attachment: ReportAttachment | undefined): string | undefined {
  if (!attachment || attachment.content.byteLength > maxAttachmentBytes || digest(attachment.content) !== expectedDigest) return
  const { name, content } = attachment
  if (!extensions.has(extname(name).toLowerCase()) || /[\x00-\x1f<>:"/\\|?*]|[. ]$/u.test(name)) return
  const files = ownedDir(directory, 'files')
  const path = join(files, `report-${name}`)
  if (!publish(files, path, content) && (!lstatSync(path).isFile() || digest(readFileSync(path)) !== expectedDigest)) return
  return path
}

function ownedDir(parent: string, name: string): string {
  const directory = join(parent, name)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (!lstatSync(directory).isDirectory()) throw new Error('Feishu staging directory must be a real directory')
  return directory
}

function existingResult(attempt: string, receipt: string, claim: string): FeishuResult {
  if (!lstatSync(attempt).isFile() || readFileSync(attempt, 'utf8') !== claim) return 'gone'
  if (existsSync(receipt) && lstatSync(receipt).isFile()) {
    const text = readFileSync(receipt, 'utf8')
    if (text === '"sent"') return 'sent'
    if (text === '"gone"') return 'gone'
  }
  return { status: 'unknown', detail: 'Earlier Feishu submission has no definitive receipt' }
}

function publish(directory: string, path: string, data: string | Buffer): boolean {
  const temporary = join(directory, `.${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, data, { flag: 'wx', mode: 0o600, flush: true })
    linkSync(temporary, path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  } finally {
    rmSync(temporary, { force: true })
  }
}

function digest(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex') }

interface FeishuPayload { id: string; userId: string; text: string; files?: string[] }

async function deliver(send: typeof fetch, endpoint: URL, token: string | undefined, payload: FeishuPayload): Promise<FeishuResult> {
  try {
    const response = await send(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: { 'content-type': 'application/json', ...(token ? { 'x-kairos-token': token } : {}) },
      body: JSON.stringify(payload),
    })
    if ([400, 401, 403, 404].includes(response.status)) return 'gone'
    if (!response.ok) return { status: 'unknown', detail: `Feishu bridge returned HTTP ${response.status}` }
    const result = await response.json() as { ok?: unknown; messageId?: unknown; files?: unknown }
    if (result && result.ok === true && messageId(result.messageId) && Array.isArray(result.files)
      && result.files.length === (payload.files?.length ?? 0)
      && result.files.every(item => item && messageId(item.messageId))) return 'sent'
    return { status: 'unknown', detail: 'Feishu bridge receipt was incomplete' }
  } catch {
    return { status: 'unknown', detail: 'Feishu bridge did not return a confirmed receipt' }
  }
}

function messageId(value: unknown): boolean { return typeof value === 'string' && value.trim().length > 0 }
