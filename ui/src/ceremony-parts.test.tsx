// The code-check screen is where the members' check happens; these pin what it lets through.
import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { CodeCheck, confirmReady } from './screens/CeremonyParts'
import { codeOf } from './source-scan'
import { I18nProvider } from './i18n'

const pe = (_pt: string, en: string) => en

describe('the code check', () => {
  it('confirms only once every other listed person is checked', () => {
    expect(confirmReady([false, false, false], 1)).toBe(false)
    expect(confirmReady([false, true, false], 1)).toBe(false)
    expect(confirmReady([false, true, true], 1)).toBe(true) // this device's own row needs no tick
  })

  it('starts with confirm disabled, no checkbox for this device, and a warning for an unnamed seat', () => {
    const html = renderToStaticMarkup(
      <I18nProvider><CodeCheck code="ABC-DEF-GHJ" names={['Ana', '', 'Caio']} quorum={2} total={3} governance="quorum" mySeat={1} onConfirm={() => {}} onMismatch={() => {}} pe={pe} /></I18nProvider>,
    )
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Everyone read the same check code/)
    expect((html.match(/type="checkbox"/g) ?? []).length).toBe(2)
    expect(html).toContain('Person 2 gave no name')
    expect(html).toContain('3 people are in this vault')
    expect(html).toContain('Ask them to read their check code to you first')
  })

  // #1282: the quorum is read on the same screen as the code that covers it, from the ceremony's
  // config, before anyone confirms; worded as the vault card words it.
  it('shows how many of the people a payment needs, next to the headcount', () => {
    const html = renderToStaticMarkup(
      <I18nProvider><CodeCheck code="ABC-DEF-GHJ" names={['Ana', 'Bia', 'Caio']} quorum={2} total={3} governance="quorum" mySeat={1} onConfirm={() => {}} onMismatch={() => {}} pe={pe} /></I18nProvider>,
    )
    expect(html).toContain('<strong>Quorum 2 of 3.</strong>')
    expect(html).toContain('Each payment will need 2 of these 3 people to approve it. Is that the rule you agreed?')
    expect(html.indexOf('Quorum 2 of 3')).toBeLessThan(html.indexOf('cv-code-big'))
    // The code covers the rule, so the way out names it too (audit of #1282).
    expect(html).toContain('A check code differs, someone is missing or the rule is wrong: stop')
  })

  it('says when every person must approve, rather than "3 of these 3"', () => {
    const html = renderToStaticMarkup(
      <I18nProvider><CodeCheck code="ABC-DEF-GHJ" names={['Ana', 'Bia', 'Caio']} quorum={3} total={3} governance="quorum" mySeat={1} onConfirm={() => {}} onMismatch={() => {}} pe={pe} /></I18nProvider>,
    )
    expect(html).toContain('Each payment will need all 3 of you to approve it, with no recovery margin.')
    expect(html).not.toContain('3 of these 3')
  })

  it('flags two members with the same name', () => {
    const html = renderToStaticMarkup(
      <I18nProvider><CodeCheck code="ABC-DEF-GHJ" names={['Ana', 'Bia', 'bia ']} quorum={2} total={3} governance="quorum" mySeat={1} onConfirm={() => {}} onMismatch={() => {}} pe={pe} /></I18nProvider>,
    )
    expect((html.match(/Two members are called/g) ?? []).length).toBe(2)
    // The warning describes the box; the label still says what ticking means.
    expect(html).toContain('aria-describedby="cv-check-2-twice"')
    expect(html).toContain('bia  (person 3) read me the same check code')
  })
})

describe('the invite card', () => {
  it('shares, copies and draws the QR of one link, made by inviteLink', () => {
    const c = codeOf('./screens/CeremonyParts.tsx')
    expect((c.match(/inviteLink\(/g) ?? []).length).toBe(1)
    expect(c).toMatch(/const link = inviteLink\(code\)/)
    expect(c).toMatch(/navigator\.share\(\{ url: link \}\)/)
    expect(c).toMatch(/copyText\(what === 'code' \? code : link\)/)
    expect(c).toMatch(/encodeQR\(link, 'svg'\)/)
    // #625: the hidden field copies through the same `act`, not a second copy path, and the QR is
    // drawn from that one link only.
    expect((c.match(/copyText\(/g) ?? []).length).toBe(1)
    expect((c.match(/encodeQR\(/g) ?? []).length).toBe(1)
    expect(c).toMatch(/cv-invite-hidden" aria-describedby="cv-invite-hint" onClick=\{\(\) => void act\('code'\)\}/)
  })
})

