import type { MemoryQueryHit } from './query.ts'

const shortRequest = /^(?:查记忆|查記憶|查一下我的记忆|查一下我的記憶)([ :].*)?$/u
const naturalRequest = /^(?:帮我查一下关于(.+)的记忆|幫我查一下關於(.+)的記憶)$/u
const requestControls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
const emptyReply = '当前没有可显示的相关记忆。'
const maximumItems = 5
const kairosAddress = /^(?:kairos(?=[ ,:。!?])|[凯凱][罗羅洛]斯)[ ,:、。!?]*/iu
const addressBoundary = /^[ ,:、。!?]+/u
const aliasForm = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} -]{0,38}[\p{L}\p{M}\p{N}]$/u

export function normalizeSpokenAddressAlias(alias: string): string {
  return alias.normalize('NFKC').trim().replace(/\p{Zs}+/gu, ' ').toLowerCase()
}

export function isSpokenAddressAlias(alias: string): boolean {
  return !requestControls.test(alias) && aliasForm.test(normalizeSpokenAddressAlias(alias))
}

export function spokenKairosRequest(text: string, aliases: readonly string[] = []): string | undefined {
  if (requestControls.test(text)) return
  const line = text.normalize('NFKC').trim().replace(/\p{Zs}+/gu, ' ')
  const configured = aliases.filter(isSpokenAddressAlias).map(normalizeSpokenAddressAlias)
    .sort((left, right) => right.length - left.length)
    .find(alias => line.slice(0, alias.length).toLowerCase() === alias && addressBoundary.test(line.slice(alias.length)))
  if (configured) return line.slice(configured.length).replace(addressBoundary, '').trim() || undefined
  const address = kairosAddress.exec(line)
  if (address) return line.slice(address[0].length).trim() || undefined
}

export function parseMemoryRecall(text: string): { query: string } | undefined {
  if (text.length > 256 || requestControls.test(text)) return
  const line = text.normalize('NFKC').replace(/\p{Zs}+/gu, ' ').trim().replace(/[。!?]$/u, '').trimEnd()
  const command = shortRequest.exec(line)
  if (command && command[1] === undefined) return { query: '' }
  const natural = command ? undefined : naturalRequest.exec(line)
  const query = (command?.[1]?.trimStart().replace(/^: */u, '') ?? natural?.[1] ?? natural?.[2])?.trim()
  if (!query || /[。!?]/u.test(query) || Array.from(query).length > 80) return
  return { query }
}

/** Room audio must contain an explicit address to Kairos before the full recall request. */
export function parseSpokenMemoryRecall(text: string, aliases?: readonly string[]): { query: string } | undefined {
  if (text.length > 256) return
  const request = spokenKairosRequest(text, aliases)
  if (request) return parseMemoryRecall(request)
}

export function parseRoomNoticeMute(request: string): boolean | undefined {
  const match = /^(?:请|請)?\s*(暂停|暫停|恢复|恢復)\s*(?:我的)?\s*主动提醒[。!.！]?$/u.exec(request)
  if (match) return match[1] === '暂停' || match[1] === '暫停'
}

export function renderMemoryRecall(hits: MemoryQueryHit[]): string {
  const lines: string[] = []
  for (const hit of hits) {
    if (hit.state === 'retracted') continue
    const predicate = displayText(hit.predicate, 80)
    const value = displayText(String(hit.value), 160)
    if (!predicate || !value) continue
    lines.push(evidenceLabel(hit) + '｜' + predicate + '＝' + value)
    if (lines.length === maximumItems) break
  }
  return lines.length ? lines.join('\n') : emptyReply
}

function evidenceLabel(hit: MemoryQueryHit): string {
  const supports = hit.evidence.some(item => item.stance === 'supports')
  const refutes = hit.evidence.some(item => item.stance === 'contradicts')
  if (supports && refutes) return '证据有分歧'
  let label = '证据不足'
  if (refutes) label = '证据反驳'
  else if (supports && hit.origin === 'observed') label = '观察记录'
  else if (supports && hit.origin === 'reported') label = '转述记录'
  return hit.state === 'disputed' ? '有争议 · ' + label : label
}

function displayText(text: string, maxLength: number): string {
  // Plain chat text can still be interpreted as a mention, link or markup.
  const cleaned = text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/<[^<>]*>/gu, '')
    .replace(/\b(?:https?:\/\/|ftp:\/\/|mailto:)\S+/giu, '［链接］')
    .replaceAll('<', '‹')
    .replaceAll('>', '›')
    .replaceAll('&', '＆')
    .replaceAll('@', '＠')
    .replaceAll('[', '［')
    .replaceAll(']', '］')
    .replaceAll('\u0060', '｀')
    .replaceAll('*', '＊')
    .replaceAll('~', '～')
    .replace(/\s+/gu, ' ')
    .trim()
  return Array.from(cleaned).slice(0, maxLength).join('')
}
