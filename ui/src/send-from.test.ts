import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { SECTIONS, type Block, type L, type Locale } from './docs/content'
import { SEND_FROM_CHECKED, checkedOn } from './docs/send-from'
import { codeOf } from './source-scan'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'

// #310 part 3: Receive stated the constraint ("shielded only") and withheld where you can send from.
// The wallet list lives on a dated docs page, which can be corrected on its own; the screen keeps
// what stays true, the exchange fallback and the link. The list in the issue was from August and
// two of its four wallets no longer send (Ywallet was never updated for Ironwood, Nighthawk dropped
// Zcash), which is why the date is part of the page.

const LOCALES: Locale[] = ['pt-BR', 'en']
const texts = (b: Block): L[] => (b.k === 'p' || b.k === 'h' || b.k === 'h3' || b.k === 'note' ? [b.t] : b.k === 'ul' ? b.items : [])
const say = (dict: Record<string, string>, k: string): string => { const v = dict[k]; if (v === undefined) throw new Error(`no key ${k}`); return v }
const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..')

describe('where you can send from (#310)', () => {
  const page = SECTIONS.find((s) => s.id === 'send-from')

  it('is a docs page, right after the first-day guide', () => {
    expect(page).toBeDefined()
    const ids = SECTIONS.map((s) => s.id)
    expect(ids.indexOf('send-from')).toBe(ids.indexOf('first-day') + 1)
  })

  it('lists the wallets that send today, and only those, first', () => {
    const list = page!.blocks.find((b) => b.k === 'ul')
    if (list?.k !== 'ul') throw new Error('no list')
    for (const loc of LOCALES) {
      const names = list.items.map((i) => /^\*\*([^*]+)\*\*/.exec(i[loc])?.[1])
      expect(names, loc).toEqual(['Zodl', 'Zingo', 'Zkool'])
    }
  })

  it('says when the list was checked, in both languages, from one date', () => {
    expect(SEND_FROM_CHECKED).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(checkedOn(SEND_FROM_CHECKED, 'en')).toBe('December 19, 2026')
    expect(checkedOn(SEND_FROM_CHECKED, 'pt-BR')).toBe('19 de dezembro de 2026')
    for (const loc of LOCALES) {
      const all = page!.blocks.flatMap(texts).map((l) => l[loc]).join('\n')
      expect(all, loc).toContain(checkedOn(SEND_FROM_CHECKED, loc))
    }
  })

  it('gives the fallback for money coming from an exchange, and no exchange by name', () => {
    for (const loc of LOCALES) {
      const all = page!.blocks.flatMap(texts).map((l) => l[loc]).join('\n')
      expect(all, loc).toContain(loc === 'en' ? say(en, 'receive.fromFallback') : say(ptBR, 'receive.fromFallback'))
      expect(all, loc).not.toMatch(/Binance|Coinbase|Kraken|Gemini|KuCoin|Trust Wallet/)
    }
  })

  it('Receive keeps the fallback and links to the page with its date', () => {
    const rcv = codeOf('./screens/Receive.tsx')
    expect(rcv).toMatch(/to="\/docs\/send-from"/)
    expect(rcv).toMatch(/checkedOn\(SEND_FROM_CHECKED/)
    expect(rcv).toMatch(/t\('receive\.fromFallback'\)/)
    for (const k of ['receive.fromTitle', 'receive.fromFallback', 'receive.fromLink']) {
      expect(say(ptBR, k)).not.toBe(say(en, k))
    }
    expect(say(en, 'receive.fromLink')).toContain('{date}')
    expect(say(ptBR, 'receive.fromLink')).toContain('{date}')
  })

  it('the first-day guide no longer says any wallet works, nor that a deposit shows as pending', () => {
    const md = readFileSync(join(ROOT, 'docs/FIRST_DAY.md'), 'utf8')
    const day = SECTIONS.find((s) => s.id === 'first-day')!
    const app = LOCALES.map((loc) => day.blocks.flatMap(texts).map((l) => l[loc]).join('\n'))
    for (const s of [md, ...app]) {
      expect(s).not.toMatch(/any Zcash wallet|qualquer carteira Zcash/)
      expect(s).not.toMatch(/"pending"|"pendente"/)
    }
    for (const s of app) expect(s).toContain('(#/docs/send-from)')
  })
})
