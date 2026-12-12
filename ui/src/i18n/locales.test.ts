import { describe, expect, it } from 'vitest'
import { en } from './en'
import { ptBR } from './pt-BR'
import { interpolate } from './index'

describe('locale dictionaries', () => {
  it('are symmetric: EN and PT-BR define exactly the same keys', () => {
    const enKeys = Object.keys(en).sort()
    const ptKeys = Object.keys(ptBR).sort()
    const missingInPt = enKeys.filter((k) => !(k in ptBR))
    const missingInEn = ptKeys.filter((k) => !(k in en))
    expect(missingInPt, `keys missing in pt-BR: ${missingInPt.join(', ')}`).toEqual([])
    expect(missingInEn, `keys missing in en: ${missingInEn.join(', ')}`).toEqual([])
  })

  it('have no empty values', () => {
    for (const [k, v] of Object.entries(en)) expect(v.length, `en.${k} is empty`).toBeGreaterThan(0)
    for (const [k, v] of Object.entries(ptBR)) expect(v.length, `pt-BR.${k} is empty`).toBeGreaterThan(0)
  })

  it('keep the same {placeholder} set per key across locales', () => {
    const vars = (s: string | undefined) => ((s ?? '').match(/\{(\w+)\}/g) ?? []).sort().join(',')
    for (const k of Object.keys(en)) {
      if (k in ptBR) expect(vars(ptBR[k]), `placeholders differ for "${k}"`).toBe(vars(en[k]))
    }
  })
})

describe('interpolate', () => {
  it('substitutes named placeholders', () => {
    expect(interpolate('{n} of {total}', { n: 2, total: 3 })).toBe('2 of 3')
    expect(interpolate('hi {who}', { who: 'Alice' })).toBe('hi Alice')
  })
  it('replaces every occurrence of a placeholder', () => {
    expect(interpolate('{x}-{x}', { x: 'a' })).toBe('a-a')
  })
  it('leaves the string untouched when there are no vars or no match', () => {
    expect(interpolate('plain')).toBe('plain')
    expect(interpolate('{unknown}', { other: 1 })).toBe('{unknown}')
  })
})

// #1048: the frame's hide control and a chart's table toggle sit on the same screen once the amounts
// are shown (the charts render only then). Two buttons with one name that do different things leave
// a screen reader's button list unable to tell them apart.
describe('buttons that share a screen do not share a name', () => {
  const frame = ['common.showAmounts', 'common.hideAmounts']
  const chart = ['chart.showFigures', 'chart.hideFigures']
  for (const [name, dict] of [['en', en], ['pt-BR', ptBR]] as const) {
    it(`${name}: the frame's reveal control and a chart's table toggle`, () => {
      const frameNames = frame.map((k) => dict[k])
      for (const k of chart) expect(frameNames).not.toContain(dict[k])
    })
  }
})

// pt-BR showed "No change" for the refusal that says not to use the vault (`registration.packageDiffers`),
// and the key check above passed, because it compares keys and not what they say.
describe('pt-BR values are Portuguese', () => {
  // Values that are the same in both languages on purpose: language codes, the product name, loanwords
  // the app uses in Portuguese (Memo, Relay, Total, PIN, txid, PDF), and symbol-only labels.
  const SAME_IN_BOTH = new Set([
    'lang.en', 'lang.pt', 'landing.cmpKon', 'settings.relay', 'payment.pvMemo', 'payroll.pvTotal',
    'proposal.colMemo', 'proposal.txid', 'signing.usdNote', 'ledger.exporting', 'ledger.total', 'ledger.pdf',
    'ledger.colMemo', 'net.join.pinWord', 'dashboard.movBy', 'ledger.whoProposed',
  ])
  // Common English words, with a Unicode word boundary so an accented Portuguese word ("notícia") is not cut.
  const ENGLISH_ONLY = new RegExp(
    '(?<![\\p{L}\\p{N}_])(the|and|this|that|your|with|change|you|is|are|not|try|again|device|vault|member|payment|of|to|it|be|will|can|could|has|have|from|was|were|been|please|only|now|when|which|what|there|their|they|should|would|must|yet|still|into|than|then|our|we|if|but|any|each|every|nothing|saved|failed|cancel|loading)(?![\\p{L}\\p{N}_])',
    'iu',
  )

  it('no value is left in English, unless it is the same word in both languages', () => {
    const same = Object.keys(en).filter((k) => ptBR[k] === en[k] && !SAME_IN_BOTH.has(k))
    expect(same, `pt-BR equals English for: ${same.join(', ')}`).toEqual([])
  })

  it('no value uses one of a list of common English words', () => {
    const english = Object.entries(ptBR)
      .filter(([, v]) => ENGLISH_ONLY.test(v.replace(/\{\w+\}/g, '')))
      .map(([k, v]) => `${k}: ${v}`)
    expect(english).toEqual([])
  })

  it('the same-in-both list names keys that exist and still match', () => {
    for (const k of SAME_IN_BOTH) {
      expect(k in en, k).toBe(true)
      expect(ptBR[k], k).toBe(en[k])
    }
  })
})
