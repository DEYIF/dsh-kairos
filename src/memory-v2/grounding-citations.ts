const maximumSentences = 8
const maximumWindowLength = 450

const chineseWords = new Intl.Segmenter('zh', { granularity: 'word' })
const negationWords = new Set(['不', '没', '未', '无'])
const chineseHazard = /没有|并未|尚未|仍未|从未|并不|不再|不是|不会|不能|未经|无法|不明|不清|不确定|未知|未必|似乎|好像|可能|或许|大概|疑似|难以|看不清|听不清/u
const englishHazard = /\b(?:no|not|never|none|neither|nor|without|uncertain|unknown|unclear|ambiguous|unconfirmed|unlikely|maybe|perhaps|possibly|might|may|appear(?:s|ed)?|seem(?:s|ed)?|unable|cannot|lack(?:s|ed|ing)?|(?:ca|wo|do|does|did|is|are|was|were|have|has|had|could|would|should|must)n['’]t)\b/iu
const chineseUncertainty = /暂缺|缺测|未(?:知|确认|提供|能确认)|不(?:明|清楚|确定)|(?:无法|不能|难以)(?:确认|确定|判断|测量|核实)|(?:缺少|没有)(?:数据|读数|记录|观测|报告)|疑似|似乎|可能|或许/u
const englishUncertainty = /\b(?:unavailable|uncertain|unknown|unclear|ambiguous|unconfirmed|maybe|perhaps|possibly|might|(?:cannot|can't|could not|couldn't|unable to) (?:confirm|tell|determine|verify|measure)|(?:no|missing) (?:data|reading|record|measurement|report))\b/iu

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
