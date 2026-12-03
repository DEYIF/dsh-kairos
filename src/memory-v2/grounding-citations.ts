const maximumSentences = 8
const maximumWindowLength = 450

const chineseWords = new Intl.Segmenter('zh', { granularity: 'word' })
const negationWords = new Set(['不', '没', '未', '无'])
const chineseHazard = /没有|并未|尚未|仍未|从未|并不|不再|不是|不会|不能|未经|无法|不明|不清|不确定|未知|未必|似乎|好像|可能|或许|大概|疑似|难以|看不清|听不清/u
const englishHazard = /\b(?:no|not|never|none|neither|nor|without|uncertain|unknown|unclear|ambiguous|unconfirmed|unlikely|maybe|perhaps|possibly|might|may|appear(?:s|ed)?|seem(?:s|ed)?|unable|cannot|lack(?:s|ed|ing)?|(?:ca|wo|do|does|did|is|are|was|were|have|has|had|could|would|should|must)n['’]t)\b/iu
const chineseUncertainty = /暂缺|缺测|未(?:知|确认|提供|能确认)|不(?:明|清楚|确定)|(?:无法|不能|难以)(?:确认|确定|判断|测量|核实)|(?:缺少|没有)(?:数据|读数|记录|观测|报告)|疑似|似乎|可能|或许/u
const englishUncertainty = /\b(?:unavailable|uncertain|unknown|unclear|ambiguous|unconfirmed|maybe|perhaps|possibly|might|(?:cannot|can't|could not|couldn't|unable to) (?:confirm|tell|determine|verify|measure)|(?:no|missing) (?:data|reading|record|measurement|report))\b/iu
const visualSetupRelations = [
  /\b(?:hold(?:s|ing)?|held|carry(?:ing|ies)?|grasp(?:s|ing|ed)?|in (?:their|his|her|both|one) hands?)\b|(?:手[裡里中上])?[拿握捏抱持][着著]|手[持握]|手[裡里中上]有/giu,
  /\b(?:sit(?:s|ting)?|sat|seated|stand(?:s|ing)?|stood|kneel(?:ing|s)?|knelt|leaning)\b|(?:坐|站|跪|蹲)(?:在|着|著|於|于)|(?:倚|靠)着/giu,
  /\b(?:rest(?:s|ing)?|placed|positioned|located|visible|seen|near|beside)\b|放[在着著]|摆[在着著]|擺[在著]|位[于於]|(?:畫面|画面|镜头|鏡頭)[裡里中][有是]/giu,
]
const genericPerson = /^(?:a|the|one) (?:person|woman|man|child|girl|boy|adult|individual)(?: (?:with|wearing) (?:a|an|the) [\p{L}\p{N} -]{1,65}?)? is /iu
const otherPerson = /\b(?:another|second|other|someone|people|person|woman|man|child|girl|boy|adult|individual|he|she|they|who|while|but|and)\b/iu
const descriptiveEnding = /^(?: with (?:a|an|the) [\p{L}\p{N} -]+)?[.!]?$/iu

/** A quoted setup can establish its own relation, but has no proof of a different activity. */
export function onlyReportsVisualSetup(quote: string, hypothesis: string): boolean {
  const text = quote.normalize('NFKC')
  const condition = hypothesis.normalize('NFKC').replace(/[_.-]+/gu, ' ')
  const relation = visualSetupRelations.map(pattern => text.search(pattern) >= 0)
  if (!relation.some(Boolean) || relation.some((found, index) => found && condition.search(visualSetupRelations[index]!) >= 0)) return false
  if (hasPolarityHazard(text)) return false
  const remainder = visualSetupRelations.reduce((source, pattern) => source.replace(pattern, ' '), text)
  // Leave mixed descriptions and movement clauses to the review. The guard only handles recognizable setup language.
  return !/\b(?:[a-z]{3,}(?:ing|ed)|while|then)\b|正在|開始|开始|一邊|一边|隨後|随后|同時|同时|接著|接着|沿著|沿着|往前|向前/iu.test(remainder)
}

function sourceSentences(text: string) {
  return text.matchAll(/[^\r\n]+?(?:[。！？!?；;]|\.(?=\s|$)|(?=[\r\n]|$))/gu)
}

function hasPolarityHazard(text: string): boolean {
  if (chineseHazard.test(text) || englishHazard.test(text)) return true
  if (!/[不没未无]/u.test(text)) return false
  for (const { segment } of chineseWords.segment(text)) {
    if (negationWords.has(segment)) return true
  }
  return false
}
function normalizeCitation(text: string): string {
  return text.normalize('NFC').replace(/\s+/gu, ' ').trim()
}

/**
 * Recover an exact predicate after model abstention from a verified single-person caption.
 * Use a whole simple caption so a clipped quote cannot change the actor or polarity.
 */
export function literalVisualAffirmation(text: string, condition: string): string | undefined {
  const caption = normalizeCitation(text)
  const action = normalizeCitation(condition)
  if (caption.length > maximumWindowLength || hasPolarityHazard(caption) || !/^[a-z]+ing(?: [a-z0-9-]+)+$/iu.test(action)) return
  const subject = genericPerson.exec(caption)?.[0]
  if (!subject) return
  const qualifier = subject.match(/ (?:with|wearing) (.+) is $/iu)?.[1]
  const description = caption.slice(subject.length)
  if (otherPerson.test(qualifier ?? '') || otherPerson.test(description)
    || !description.toLowerCase().startsWith(action.toLowerCase()) || !descriptiveEnding.test(description.slice(action.length))) return
  return caption
}

/** Keep offsets so adjacent source sentences preserve punctuation and whitespace verbatim. */
export function groundingWindows(text: string): Array<{ id: number; text: string }> {
  const sentences: { start: number; end: number }[] = []
  for (const match of sourceSentences(text)) {
    sentences.push({ start: match.index, end: match.index + match[0].length })
    if (sentences.length === maximumSentences) break
  }
  const adjacent = sentences.slice(1).map((right, index) => ({ start: sentences[index]!.start, end: right.end }))
  const excerpts = new Set([...sentences, ...adjacent].map(({ start, end }) => text.slice(start, end).trim())
    .filter(excerpt => excerpt.length > 0 && excerpt.length <= maximumWindowLength))
  return [...excerpts].map((excerpt, index) => ({ id: index + 1, text: excerpt }))
}

/** A clipped citation can leave a negation outside the cited span. */
export function affirmationNeedsCitation(span: string, text: string): boolean {
  return citationHasCue(span, text, hasPolarityHazard)
}

/** An unavailable observation must not be read as the opposite value. */
export function refutationNeedsCitation(span: string, text: string): boolean {
  return citationHasCue(span, text, sentence => chineseUncertainty.test(sentence) || englishUncertainty.test(sentence))
}

function citationHasCue(span: string, text: string, hasCue: (text: string) => boolean): boolean {
  const citation = normalizeCitation(span)
  if (!citation) return false
  if (hasCue(citation)) return true
  for (const [sentence] of sourceSentences(text)) {
    const normalized = normalizeCitation(sentence)
    if (normalized.includes(citation) && hasCue(normalized)) return true
  }
  return false
}
