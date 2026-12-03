import OpenCC from 'opencc-js'

const han = /\p{Script=Han}/u
let converters: { simplified: (text: string) => string; traditional: (text: string) => string } | undefined

export function sameWrittenBehavior(left: string, right: string): boolean {
  if (left === right) return true
  if (!han.test(left) || !han.test(right)) return left.toLowerCase() === right.toLowerCase()
  converters ??= {
    simplified: OpenCC.Converter({ from: 't', to: 'cn' }),
    traditional: OpenCC.Converter({ from: 'cn', to: 't' }),
  }
  // Simplification alone can merge distinct Traditional Chinese words.
  return converters.simplified(left) === converters.simplified(right)
    && converters.traditional(left) === converters.traditional(right)
}
