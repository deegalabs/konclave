import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SECTIONS, type Block, type L, type Locale } from './content'

// "What you can check, what is open, and what we do not claim" lives twice: docs/WHAT_IS_PROVEN.md is
// its English source in the repository, and the in-app section `what-you-can-check` says the same in
// both languages (#1041). This holds what can be held mechanically: the section exists with words in
// both languages, both languages point at the same places and cite the same issues, the section
// cites the issues the page cites, and the README's warning is in it word for word, no softer.

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const PAGE_MD = readFileSync(join(ROOT, 'docs/WHAT_IS_PROVEN.md'), 'utf8')
const README = readFileSync(join(ROOT, 'README.md'), 'utf8')
const SECURITY = readFileSync(join(ROOT, 'SECURITY.md'), 'utf8')
const LOCALES: Locale[] = ['pt-BR', 'en']
const ID = 'what-you-can-check'

function texts(b: Block): L[] {
  switch (b.k) {
    case 'p': case 'h': case 'h3': case 'note': return [b.t]
    case 'ul': return b.items
    case 'img': return [b.alt]
    default: return []
  }
}

function sectionTexts(id: string, loc: Locale): string[] {
  const s = SECTIONS.find((x) => x.id === id)!
  return [s.nav, s.title, s.lead, ...s.blocks.flatMap(texts)].map((l) => l[loc])
}

const links = (s: string) => [...s.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]!)
const issues = (s: string) => new Set([...s.matchAll(/#(\d{2,})\b/g)].map((m) => Number(m[1])))
const flat = (s: string) => s.replace(/^>\s?/gm, '').replace(/[‘’]/g, "'").replace(/\s+/g, ' ')
const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1)

// The English double-quoted sentences, except an issue's title or words, which live on GitHub.
function quotes(s: string): string[] {
  return [...s.matchAll(/(issue’s (?:title|words): [^"]*)?"([^"]+)"/g)].filter((m) => !m[1]).map((m) => flat(m[2]!))
}

describe('the what-you-can-check section', () => {
  it('exists, right after the security section', () => {
    const ids = SECTIONS.map((s) => s.id)
    expect(ids).toContain(ID)
    expect(ids.indexOf(ID)).toBe(ids.indexOf('security') + 1)
  })

  it('has words in both languages in every block', () => {
    for (const loc of LOCALES) {
      for (const t of sectionTexts(ID, loc)) expect(t.trim(), loc).not.toBe('')
    }
  })

  it('points at the same places and cites the same issues in both languages', () => {
    const pt = sectionTexts(ID, 'pt-BR').join('\n')
    const en = sectionTexts(ID, 'en').join('\n')
    expect(links(pt)).toEqual(links(en))
    expect([...issues(pt)].sort()).toEqual([...issues(en)].sort())
  })

  it('cites the issues docs/WHAT_IS_PROVEN.md cites, so the two copies do not drift apart', () => {
    const en = sectionTexts(ID, 'en').join('\n')
    const md = issues(PAGE_MD.replace(/\]\(https:\/\/github\.com\/deegalabs\/konclave\/issues\/(\d+)\)/g, ' #$1'))
    expect([...issues(en)].sort()).toEqual([...md].sort())
  })

  it("carries the README's warning word for word", () => {
    const warning = /Konclave has not been independently audited[^]*?Do not keep significant funds in it yet\./.exec(flat(README))?.[0]
    expect(warning).toBeDefined()
    expect(flat(sectionTexts(ID, 'en').join('\n'))).toContain(warning)
  })

  it('quotes SECURITY.md and the README as they are written, no softer', () => {
    const security = flat(SECURITY)
    const readme = flat(README)
    const found = (hay: string, q: string) => hay.includes(q) || hay.includes(lowerFirst(q))
    const qs = sectionTexts(ID, 'en').flatMap(quotes)
    for (const q of qs) expect(found(security, q) || found(readme, q), q).toBe(true)
    expect(qs.filter((q) => found(security, q)).length).toBeGreaterThanOrEqual(4)
  })

  it("carries the README's warning in English inside the Portuguese note, with its last sentence translated", () => {
    const warning = /Konclave has not been independently audited[^]*?Do not keep significant funds in it yet\./.exec(flat(README))![0]
    const pt = flat(sectionTexts(ID, 'pt-BR').join('\n'))
    expect(pt).toContain(warning)
    expect(pt).toContain('Não guarde valores significativos nele ainda.')
  })

  it('keeps both halves of what the web check does not do, here and in the English page', () => {
    const half = 'does not prove what another member received'
    expect(flat(SECURITY)).toContain(half)
    expect(flat(sectionTexts(ID, 'en').join('\n'))).toContain(half)
    expect(flat(PAGE_MD)).toContain(half)
    expect(flat(sectionTexts(ID, 'pt-BR').join('\n'))).toContain('não prova o que outro membro recebeu')
  })

  it('is linked from the security section and from the first day, in both languages', () => {
    for (const from of ['security', 'first-day']) {
      for (const loc of LOCALES) expect(sectionTexts(from, loc).flatMap(links), `${from} (${loc})`).toContain(`#/docs/${ID}`)
    }
  })

  it('is named from the English page, which stays its source', () => {
    expect(PAGE_MD).toContain(`#/docs/${ID}`)
  })
})
