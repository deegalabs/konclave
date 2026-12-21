// #1286: creating a vault shows two codes minutes apart, and both said "compare". The one-off code on
// the code check was called "Vault code" and the permanent one "Vault fingerprint", and the
// permanent one was then "Fingerprint" in Settings and the guide. Each now has one name, and the
// permanent one's help says the two differ.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { CodeCheck } from './screens/CeremonyParts'
import { I18nProvider } from './i18n'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { codeOf } from './source-scan'

const CHECK = { en: 'check code', pt: 'código de conferência' }
const render = (lang: 'en' | 'pt-BR') => {
  vi.stubGlobal('localStorage', { getItem: () => lang, setItem: () => {} })
  return renderToStaticMarkup(
    <I18nProvider><CodeCheck code="ABC-DEF-GHJ" names={['Ana', 'Bia', 'Caio']} quorum={2} total={3} governance="quorum" mySeat={1} onConfirm={() => {}} onMismatch={() => {}} /></I18nProvider>,
  )
}

describe('the one-off code is the check code (#1286)', () => {
  afterEach(() => { vi.unstubAllGlobals() })
  for (const [lang, name] of [['en', CHECK.en], ['pt-BR', CHECK.pt]] as const) {
    it(`${lang}: the code check names it, in its label, heading, instructions and both buttons`, () => {
      const html = render(lang)
      expect(html).not.toMatch(/vault code|código do cofre/i)
      // The code's spoken label (CodeText's sr-only text: "<label>: A B C, ...").
      const label = html.match(/class="net-code[^"]*">.*?<span class="sr-only">([^<:]*):/)?.[1] ?? ''
      expect(label.toLowerCase()).toBe(name)
      const heading = html.match(/<h2[^>]*>([^<]*)<\/h2>/)![1]!
      expect(heading.toLowerCase()).toContain(name)
      expect(html.match(/class="cv-lead">([^<]*)</)![1]!.toLowerCase()).toContain(name)
      const buttons = [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]!.toLowerCase())
      expect(buttons).toHaveLength(2)
      for (const b of buttons) expect(b).toContain(name)
    })
  }

  it('no string in either dictionary calls any code a vault code', () => {
    for (const dict of [en, ptBR]) {
      expect(Object.values(dict).filter((v) => /vault code|código do cofre/i.test(v))).toEqual([])
    }
  })
})

describe('the permanent code has one name (#1286)', () => {
  const guide = codeOf('./docs/content.ts')
  for (const [lang, dict, name, check] of [['en', en, 'Vault fingerprint', CHECK.en], ['pt', ptBR, 'Impressão do cofre', CHECK.pt]] as const) {
    it(`${lang}: the save step, the creation screen, Settings and the guide all say "${name}"`, () => {
      expect(dict['members.fpTitle']).toBe(name)
      expect(dict['set.fingerprint']).toBe(name)
      expect(guide).toContain(`**${name}**`)
    })

    it(`${lang}: its help says it is not the check code`, () => {
      expect(dict['ceremony.fpHelp']!.toLowerCase()).toContain(check)
    })
  }

  it('the guide no longer names the Settings row by the short name', () => {
    expect(guide).not.toMatch(/\*\*(Fingerprint|Impressão)\*\*/)
  })
})
