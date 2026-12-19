// @vitest-environment jsdom
// #1286, part 2: the governance mode had three wordings for one value ("Open" / "Aberto" on the
// creation form, "No quorum" / "Sem quórum" in Settings) and none on the code check, which covers it.
// "Open" was also the badge of an unprotected vault, and "No quorum" read as the opposite of what is
// true: moving funds needs the quorum in both modes. One name per mode now, on all three screens.
import { afterEach, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { CodeCheck } from './screens/CeremonyParts'
import { GOV_LABEL_KEY, GOV_NOTE_KEY } from './governance-words'
import { I18nProvider } from './i18n'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { codeOf } from './source-scan'

const say = (dict: Record<string, string>, k: string): string => { const v = dict[k]; if (v === undefined) throw new Error(`no key ${k}`); return v }
const dicts = [['en', en, (_p: string, e: string) => e], ['pt-BR', ptBR, (p: string) => p]] as const

describe('the governance mode has one name per mode (#1286)', () => {
  afterEach(() => { localStorage.clear() })
  it('the open mode is "Any member edits" / "Qualquer membro edita"; the quorum mode keeps its name', () => {
    expect(say(en, GOV_LABEL_KEY.open)).toBe('Any member edits')
    expect(say(ptBR, GOV_LABEL_KEY.open)).toBe('Qualquer membro edita')
    expect(say(en, GOV_LABEL_KEY.quorum)).toBe('Quorum-gated')
    expect(say(ptBR, GOV_LABEL_KEY.quorum)).toBe('Sob quórum')
  })

  it('no mode shares its name with the badge of an unprotected vault', () => {
    for (const [, dict] of dicts) {
      for (const k of Object.values(GOV_LABEL_KEY)) expect(say(dict, k)).not.toBe(say(dict, 'vaults.openBadge'))
    }
  })

  for (const [lang, dict, pe] of dicts) {
    for (const g of ['quorum', 'open'] as const) {
      it(`${lang}: the code check shows the ${g} mode and what it means, before anyone confirms`, () => {
        localStorage.setItem('konclave.locale', lang)
        const html = renderToStaticMarkup(
          <I18nProvider><CodeCheck code="ABC-DEF-GHJ" names={['Ana', 'Bia', 'Caio']} quorum={2} total={3} governance={g} mySeat={1} onConfirm={() => {}} onMismatch={() => {}} pe={pe} /></I18nProvider>,
        )
        expect(html).toContain(say(dict, GOV_LABEL_KEY[g]))
        expect(html).toContain(say(dict, GOV_NOTE_KEY[g]))
        expect(html.indexOf(say(dict, GOV_LABEL_KEY[g]))).toBeLessThan(html.indexOf('<button'))
      })
    }
  }

  it('the creation form, the code check and Settings name the mode through the one map', () => {
    const net = codeOf('./screens/NetVault.tsx')
    const settings = codeOf('./screens/Settings.tsx')
    expect(net).toMatch(/GOV_LABEL_KEY\.(quorum|open)|GOV_LABEL_KEY\[/)
    expect(settings).toMatch(/GOV_LABEL_KEY\[gov === 'quorum' \? 'quorum' : 'open'\]/)
    expect((net.match(/<CodeCheck\b[^>]*\bgovernance=\{/g) ?? []).length).toBe((net.match(/<CodeCheck\b/g) ?? []).length)
    expect(net).toMatch(/setCode\(\{[^}]*governance: cer\.config\?\.g \?\? governanceRef\.current \}\)/)
    for (const src of [net, settings]) expect(src).not.toMatch(/'(net\.create\.open|net\.create\.quorumGated|settings\.govQuorum|set\.govNoQuorum|net\.create\.govOpenNote|net\.create\.govQuorumNote)'/)
  })

  it('the old wordings are gone from both dictionaries', () => {
    for (const [, dict] of dicts) {
      expect(dict['set.govNoQuorum']).toBeUndefined()
      expect(dict['settings.govQuorum']).toBeUndefined()
    }
  })
})
