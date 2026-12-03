import { Temporal } from '@js-temporal/polyfill'
import type { TimeIntent } from '../time.ts'

export type ParsedInboxReminderTime =
  | Pick<Extract<TimeIntent, { kind: 'after_source' }>, 'minutes'>
  | Pick<Extract<TimeIntent, { kind: 'source_calendar' }>, 'days' | 'localTime'>
  | Pick<Extract<TimeIntent, { kind: 'calendar' }>, 'date' | 'localTime'>
type ParsedReminder = ParsedInboxReminderTime & { message: string }
type ParsedReminderChange =
  | { action: 'cancel'; target: string }
  | ({ action: 'reschedule'; target: string } & ParsedInboxReminderTime)

const polite = /(?:(?:[请請](?:你|您)?|麻[烦煩](?:你|您)?|[帮幫]我)\s*)?/
const relativeDuration = /(?:(?<amount>[\d０-９]{1,6}|[一二两兩三四五六七八九十]{1,3})\s*(?<unit>分[钟鐘]|(?:[个個]\s*)?小[时時])|(?<half>半\s*(?:[个個]\s*)?小[时時]))/
const relativeTime = pattern(/^/, relativeDuration, /\s*(?:之|以)?[后後]$/)
const command = pattern(
  /^/, polite, /(?:在\s*)?(?<time>.+?)\s*(?:[,，、:：]\s*)?/,
  polite, /提醒我\s*(?:[:：]\s*)?(?<body>.+)$/,
)
const cancelPrefix = pattern(/^/, polite, /取消\s*(?<target>.+?)\s*提醒$/)
const cancelSuffix = pattern(/^/, polite, /把\s*(?<target>.+?)\s*提醒\s*取消$/)
const reschedule = pattern(/^/, polite, /把\s*(?<target>.+?)\s*提醒\s*改[到成为為]\s*(?<time>.+)$/)
const sourceDate = /^(?<day>今天|明天|[后後]天)\s*(?<clock>.+)$/u
const writtenDate = /^(?<year>\d{4}|[零〇一二三四五六七八九]{4})\s*年\s*(?<month>\d{1,2}|[一二三四五六七八九十]{1,2})\s*月\s*(?<day>\d{1,2}|[一二三四五六七八九十]{1,3})\s*[日号號]\s*(?<clock>.+)$/u
const isoDate = /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})\s*(?<clock>.+)$/u
const dayPart = /^(?<part>凌晨|清晨|早上|早晨|上午|中午|下午|傍晚|晚上)\s*(?<clock>.+)$/u
const numericClock = /^(?<hour>\d{1,2}):(?<minute>\d{2})$/u
const clockNumber = /(?:\d{1,2}|[零〇一二两兩三四五六七八九十]{1,3})/
const writtenClock = pattern(
  /^(?<hour>/, clockNumber, /)\s*[点點时時]\s*(?:(?<half>半)|(?<minute>/, clockNumber, /)\s*分)?$/,
)
const chineseDigits = '零一二三四五六七八九'
const dayParts: Readonly<Record<string, readonly [number, number]>> = {
  凌晨: [0, 5], 清晨: [1, 8], 早上: [1, 11], 早晨: [1, 11], 上午: [1, 11],
  中午: [11, 13], 下午: [12, 18], 傍晚: [17, 20], 晚上: [17, 23],
}
const unsupportedCharacters = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
const sentenceEnd = /[。．.！!]$/u
const clauseOrMarkup = /[。．.，,、！？!?；;：:“”‘’"'「」『』<>《》【】\[\]{}@＠\x60]/u
const conditionalOrProvisional = /如果|假如|倘若|要是|只要|除非|否[则則]|的[话話]|有空|看情[况況]|[视視]情[况況]|到[时時]候|[时時][间間]允[许許]|可能|大概|差不多|也[许許]|能不能|可不可以|是不是|要不要|是否|[吗嗎么麼呢]$/u
const reminderEdit = /提醒|通知|取消|撤[回銷销]|改[到成]|改[为為]|[换換]成|重新[设設]置|延期|延[后後]|推[迟遲]/u
const additionalClause = /同[时時]|另外|[顺順]便|[并並且]|(?<=.)[和跟与與]|以及|[还還也]要|或(?:者|是)|(?<=.)(?<!不要|[别別]|不可)再(?!次)|\b(?:and|or|then|also|if|unless|maybe)\b/iu
const previousRequest = /下次|上次|上一[次条條]|之前|[刚剛]才|[这這那](?:件事|[条條]提醒|[个個]提醒|[个個]任[务務])|同一[件条條项項]/u
const anotherTime = /(?:[\d０-９]|[一二两兩三四五六七八九十半几幾])\s*(?:分[钟鐘]|(?:[个個]\s*)?小[时時]|天|[点點])\s*(?:之|以)?[后後]|明天|[后後]天|每天|每[隔次]|次日/u
const targetReference = /^(?:[我你您他她它咱这這那]|其中|[下前]一[条條个個件次]|第[一二三四五六七八九十\d]|(?:一|两|兩|\d+)[条條个個项項]|原[来的來有本]|上[一条條个個]|前面|(?:昨[天日]|今[天晚])的|[刚剛]{2})|^(?:it|that|this|those|all|last|previous)\b/iu
const targetSelection = /全部|所有|任何|任[一意]|最近的|[刚剛]建[的立]|[这這那](?:一)?[条條个個项項]|[个個条條项項]$/u

function pattern(...parts: RegExp[]): RegExp {
  return new RegExp(parts.map(part => part.source).join(''), 'u')
}

function readAmount(amount: string): number | undefined {
  const digits = amount.normalize('NFKC')
  if (/^\d+$/u.test(digits)) return Number(digits)
  if (digits === '两' || digits === '兩') return 2
  const chinese = /^(?:[一二三四五六七八九]|([一二三四五六七八九]?)十([一二三四五六七八九]?))$/u.exec(digits)
  if (!chinese) return
  const [, tens, ones] = chinese
  if (tens === undefined) return chineseDigits.indexOf(digits)
  return (tens ? chineseDigits.indexOf(tens) : 1) * 10 + (ones ? chineseDigits.indexOf(ones) : 0)
}

function durationMinutes(amount?: string, unit?: string, half?: string): number | undefined {
  if (half) return 30
  if (!amount || !unit) return
  const count = readAmount(amount)
  if (count === undefined) return
  const minutes = count * (unit.startsWith('分') ? 1 : 60)
  return minutes >= 1 && minutes <= 525_600 ? minutes : undefined
}

function clockPart(value: string): number | undefined {
  if (value === '零' || value === '〇') return 0
  return readAmount(value.replace(/^[零〇](?=[一二三四五六七八九]$)/u, ''))
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0')
}

function localClock(value: string): string | undefined {
  const meridiem = dayPart.exec(value)?.groups
  const clock = meridiem?.clock ?? value
  const numeric = numericClock.exec(clock)?.groups
  const written = numeric ?? writtenClock.exec(clock)?.groups
  if (!written?.hour) return
  const statedHour = clockPart(written.hour)
  const minute = written.half ? 30 : clockPart(written.minute ?? '0')
  if (statedHour === undefined || statedHour > 23 || minute === undefined || minute > 59) return
  const part = meridiem?.part
  if (!part) {
    // A bare one-to-twelve spoken hour lacks a meridiem. A fixed-width digital time is a 24-hour clock.
    if (!(numeric && written.hour.length === 2) && statedHour >= 1 && statedHour <= 12) return
    return twoDigits(statedHour) + ':' + twoDigits(minute)
  }
  const range = dayParts[part]!
  const hour = part === '凌晨' && statedHour === 12 ? 0
    : range[1] >= 12 && statedHour >= 1 && statedHour <= 11 && statedHour < range[0] ? statedHour + 12 : statedHour
  if (hour >= range[0] && hour <= range[1]) return twoDigits(hour) + ':' + twoDigits(minute)
}

function parseTime(text: string): ParsedInboxReminderTime | undefined {
  const relative = relativeTime.exec(text)?.groups
  if (relative) {
    const minutes = durationMinutes(relative.amount, relative.unit, relative.half)
    if (minutes !== undefined) return { minutes }
    return
  }
  const normalized = text.normalize('NFKC')
  const source = sourceDate.exec(normalized)?.groups
  if (source?.day && source.clock) {
    const localTime = localClock(source.clock)
    const days = source.day === '今天' ? 0 : source.day === '明天' ? 1 : 2
    if (localTime) return { days, localTime }
    return
  }
  const dated = (writtenDate.exec(normalized) ?? isoDate.exec(normalized))?.groups
  if (!dated?.year || !dated.month || !dated.day || !dated.clock) return
  const localTime = localClock(dated.clock)
  const year = dated.year.replace(/[零〇一二三四五六七八九]/gu,
    digit => String(digit === '〇' ? 0 : chineseDigits.indexOf(digit)))
  const month = readAmount(dated.month)
  const day = readAmount(dated.day)
  if (!localTime || year === '0000' || !month || !day || month > 12 || day > 31) return
  const date = year + '-' + twoDigits(month) + '-' + twoDigits(day)
  try { Temporal.PlainDate.from(date) } catch { return }
  return { date, localTime }
}

function isLiteralMessage(message: string): boolean {
  const check = message.normalize('NFKC')
  return !!message && Array.from(message).length <= 240 && /[\p{L}\p{N}]/u.test(message) && !/^(?:的|[们們])/u.test(message)
    && !clauseOrMarkup.test(check) && !conditionalOrProvisional.test(check)
    && !reminderEdit.test(check) && !additionalClause.test(check)
    && !previousRequest.test(check) && !anotherTime.test(check)
}

/** A complete personal reminder with a literal message and a time that can be resolved from the source. */
export function parseInboxReminder(text: string): ParsedReminder | undefined {
  if (text.length > 600 || unsupportedCharacters.test(text)) return
  const parsed = command.exec(text.trim())?.groups
  if (!parsed?.body || !parsed.time) return
  const message = parsed.body.replace(sentenceEnd, '').trim()
  const time = parseTime(parsed.time.trim())
  if (time && isLiteralMessage(message)) return { ...time, message }
}

/** A complete edit against a literal title. The authenticated caller resolves the saved reminder. */
export function parseInboxReminderChange(text: string): ParsedReminderChange | undefined {
  if (text.length > 600 || unsupportedCharacters.test(text)) return
  const line = text.trim().replace(sentenceEnd, '').trimEnd()
  const cancellation = (cancelPrefix.exec(line) ?? cancelSuffix.exec(line))?.groups
  const parsed = cancellation ?? reschedule.exec(line)?.groups
  const target = parsed?.target?.trim()
  if (!target || !isLiteralMessage(target)) return
  const check = target.normalize('NFKC')
  if (targetReference.test(check) || targetSelection.test(check)) return
  if (cancellation) return { action: 'cancel', target }
  const time = parsed?.time && parseTime(parsed.time.trim())
  if (time) return { action: 'reschedule', target, ...time }
}
