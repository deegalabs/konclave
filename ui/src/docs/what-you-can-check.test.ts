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
const flat = (s: string) => s.replace(/^>\s?/gm, '').replace(/\s+/g, ' ')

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

  it('is linked from the security section and from the first day, in both languages', () => {
    for (const from of ['security', 'first-day']) {
      for (const loc of LOCALES) expect(sectionTexts(from, loc).flatMap(links), `${from} (${loc})`).toContain(`#/docs/${ID}`)
    }
  })

  it('is named from the English page, which stays its source', () => {
    expect(PAGE_MD).toContain(`#/docs/${ID}`)
  })
})
