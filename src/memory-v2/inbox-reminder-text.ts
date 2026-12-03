import type { TimeIntent } from '../time.ts'

type ParsedReminder = Pick<Extract<TimeIntent, { kind: 'after_source' }>, 'minutes'> & { message: string }

const polite = /(?:(?:[请請](?:你|您)?|麻[烦煩](?:你|您)?|[帮幫]我)\s*)?/
const relativeDuration = /(?:(?<amount>[\d０-９]{1,6}|[一二两兩三四五六七八九十]{1,3})\s*(?<unit>分[钟鐘]|(?:[个個]\s*)?小[时時])|(?<half>半\s*(?:[个個]\s*)?小[时時]))/
const command = new RegExp([
  /^/, polite, /(?:在\s*)?/, relativeDuration, /\s*(?:之|以)?[后後]\s*(?:[,，、:：]\s*)?/,
  polite, /提醒我\s*(?:[:：]\s*)?(?<body>.+)$/,
].map(part => part.source).join(''), 'u')
const chineseDigits = '零一二三四五六七八九'
const unsupportedCharacters = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
const clauseOrMarkup = /[。．.，,、！？!?；;：:“”‘’"'「」『』<>《》【】\[\]{}@＠\x60]/u
const conditionalOrProvisional = /如果|假如|倘若|要是|只要|除非|否[则則]|的[话話]|有空|看情[况況]|[视視]情[况況]|到[时時]候|[时時][间間]允[许許]|可能|大概|差不多|也[许許]|能不能|可不可以|是不是|要不要|是否|[吗嗎么麼呢]$/u
const reminderEdit = /提醒|通知|取消|撤[回銷销]|改[到成]|改[为為]|[换換]成|重新[设設]置|延期|延[后後]|推[迟遲]/u
const additionalClause = /同[时時]|另外|[顺順]便|[并並且]|(?<=.)[和跟与與]|以及|[还還也]要|或(?:者|是)|(?<=.)(?<!不要|[别別]|不可)再(?!次)|\b(?:and|or|then|also|if|unless|maybe)\b/iu
const previousRequest = /下次|上次|上一[次条條]|之前|[刚剛]才|[这這那](?:件事|[条條]提醒|[个個]提醒|[个個]任[务務])|同一[件条條项項]/u
const anotherTime = /(?:[\d０-９]|[一二两兩三四五六七八九十半几幾])\s*(?:分[钟鐘]|(?:[个個]\s*)?小[时時]|天|[点點])\s*(?:之|以)?[后後]|明天|[后後]天|每天|每[隔次]|次日/u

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

/** A complete personal reminder with a literal message and an explicit relative duration. */
export function parseInboxReminder(text: string): ParsedReminder | undefined {
  if (text.length > 600 || unsupportedCharacters.test(text)) return
  const line = text.trim()
  const parsed = command.exec(line)?.groups
  if (!parsed?.body) return
  const { body, amount, unit, half } = parsed
  const message = body.replace(/[。．.！!]$/u, '').trim()
  const textForChecks = message.normalize('NFKC')
  if (!message || Array.from(message).length > 240 || !/[\p{L}\p{N}]/u.test(message) || /^(?:的|[们們])/u.test(message)
    || clauseOrMarkup.test(textForChecks) || conditionalOrProvisional.test(textForChecks)
    || reminderEdit.test(textForChecks) || additionalClause.test(textForChecks)
    || previousRequest.test(textForChecks) || anotherTime.test(textForChecks)) return
  const count = amount ? readAmount(amount) : undefined
  const minutes = half ? 30 : count === undefined ? 0 : count * (unit?.startsWith('分') ? 1 : 60)
  if (minutes >= 1 && minutes <= 525_600) return { minutes, message }
}
