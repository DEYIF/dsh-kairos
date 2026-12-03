import type { TimeIntent } from '../time.ts'

type ParsedReminder = Pick<Extract<TimeIntent, { kind: 'after_source' }>, 'minutes'> & { message: string }
type ParsedReminderChange =
  | { action: 'cancel'; target: string }
  | { action: 'reschedule'; target: string; minutes: number }

const polite = /(?:(?:[请請](?:你|您)?|麻[烦煩](?:你|您)?|[帮幫]我)\s*)?/
const relativeDuration = /(?:(?<amount>[\d０-９]{1,6}|[一二两兩三四五六七八九十]{1,3})\s*(?<unit>分[钟鐘]|(?:[个個]\s*)?小[时時])|(?<half>半\s*(?:[个個]\s*)?小[时時]))/
const relativeAfter = /\s*(?:之|以)?[后後]/
const command = pattern(
  /^/, polite, /(?:在\s*)?/, relativeDuration, relativeAfter, /\s*(?:[,，、:：]\s*)?/,
  polite, /提醒我\s*(?:[:：]\s*)?(?<body>.+)$/,
)
const cancelPrefix = pattern(/^/, polite, /取消\s*(?<target>.+?)\s*提醒$/)
const cancelSuffix = pattern(/^/, polite, /把\s*(?<target>.+?)\s*提醒\s*取消$/)
const reschedule = pattern(
  /^/, polite, /把\s*(?<target>.+?)\s*提醒\s*改[到成为為]\s*/, relativeDuration, relativeAfter, /$/,
)
const chineseDigits = '零一二三四五六七八九'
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

function isLiteralMessage(message: string): boolean {
  const check = message.normalize('NFKC')
  return !!message && Array.from(message).length <= 240 && /[\p{L}\p{N}]/u.test(message) && !/^(?:的|[们們])/u.test(message)
    && !clauseOrMarkup.test(check) && !conditionalOrProvisional.test(check)
    && !reminderEdit.test(check) && !additionalClause.test(check)
    && !previousRequest.test(check) && !anotherTime.test(check)
}

/** A complete personal reminder with a literal message and an explicit relative duration. */
export function parseInboxReminder(text: string): ParsedReminder | undefined {
  if (text.length > 600 || unsupportedCharacters.test(text)) return
  const parsed = command.exec(text.trim())?.groups
  if (!parsed?.body) return
  const { body, amount, unit, half } = parsed
  const message = body.replace(sentenceEnd, '').trim()
  const minutes = durationMinutes(amount, unit, half)
  if (minutes !== undefined && isLiteralMessage(message)) return { minutes, message }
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
  const minutes = durationMinutes(parsed?.amount, parsed?.unit, parsed?.half)
  if (minutes !== undefined) return { action: 'reschedule', target, minutes }
}
