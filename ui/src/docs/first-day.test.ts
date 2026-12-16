import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SECTIONS, type Block, type L, type Locale } from './content'

// The first-day guide lives twice: docs/FIRST_DAY.md is its English source in the repository, and the
// in-app section `first-day` says the same thing in both languages, because the app ships in English
// and Portuguese and the repository's docs are English only (#1040, #1085). Two copies of one text
// drift unless something holds them together, so this holds what can be held mechanically: the
// section exists with words in both languages, both languages point at the same places and cite the
// same issues, every in-app docs link lands on a section that exists, and the repository's guide cites
// the issues the section cites.

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const FIRST_DAY_MD = readFileSync(join(ROOT, 'docs/FIRST_DAY.md'), 'utf8')
const LOCALES: Locale[] = ['pt-BR', 'en']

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

describe('the first-day section', () => {
  const section = SECTIONS.find((s) => s.id === 'first-day')

  it('exists, right after the step-by-step section', () => {
    expect(section).toBeDefined()
    const ids = SECTIONS.map((s) => s.id)
    expect(ids.indexOf('first-day')).toBe(ids.indexOf('using-it') + 1)
  })

  it('has words in both languages in every block', () => {
    for (const loc of LOCALES) {
      for (const t of sectionTexts('first-day', loc)) expect(t.trim(), loc).not.toBe('')
    }
  })

  it('points at the same places and cites the same issues in both languages', () => {
    const pt = sectionTexts('first-day', 'pt-BR').join('\n')
    const en = sectionTexts('first-day', 'en').join('\n')
    expect(links(pt)).toEqual(links(en))
    expect([...issues(pt)].sort()).toEqual([...issues(en)].sort())
  })

  it('cites the issues docs/FIRST_DAY.md cites, so the two copies do not drift apart', () => {
    const en = sectionTexts('first-day', 'en').join('\n')
    const md = issues(FIRST_DAY_MD.replace(/\]\(https:\/\/github\.com\/deegalabs\/konclave\/issues\/(\d+)\)/g, ' #$1'))
    expect([...issues(en)].sort()).toEqual([...md].sort())
  })
})

describe('in-app docs links', () => {
  it('land on a section that exists', () => {
    const ids = new Set(SECTIONS.map((s) => s.id))
    const broken: string[] = []
    for (const s of SECTIONS) {
      for (const loc of LOCALES) {
        for (const href of sectionTexts(s.id, loc).flatMap(links)) {
          const m = /^#\/docs\/([\w-]+)$/.exec(href)
          if (m && !ids.has(m[1]!)) broken.push(`${s.id} (${loc}): ${href}`)
        }
      }
    }
    expect(broken).toEqual([])
  })
})
