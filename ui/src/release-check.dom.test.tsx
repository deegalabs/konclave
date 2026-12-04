// @vitest-environment jsdom
// #605 step 3: the app says which build it is (version and commit), links that version's release page
// (which carries web-manifest.json, the list of every file of the build) and the guide to the check, pinned at the same tag. It asks
// nobody for anything to say so, and it says that what a page tells about itself is not the check.
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { I18nProvider } from './i18n'
import { codeOf } from './source-scan'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'

const { ReleaseCheck, releasePage, releaseGuide } = await import('./release-check')
const { default: LockOverlay } = await import('./LockOverlay')

const page = `https://github.com/deegalabs/konclave/releases/tag/v${__APP_VERSION__}`
const guide = `https://github.com/deegalabs/konclave/blob/v${__APP_VERSION__}/docs/VERIFY-WEB.md`
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const fetchSpy = vi.fn(async () => new Response('{}'))

beforeEach(() => { localStorage.clear(); localStorage.setItem('konclave.locale', 'en'); vi.stubGlobal('fetch', fetchSpy); fetchSpy.mockClear() })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('the release this build says it is (#605)', () => {
  it('the release page is the tag of the version the build was made from', () => {
    expect(releasePage('0.27.0')).toBe('https://github.com/deegalabs/konclave/releases/tag/v0.27.0')
    expect(releasePage(__APP_VERSION__)).toBe(page)
  })
  it('the guide to the check is the one published with that version, pinned at its tag', () => {
    expect(releaseGuide('0.27.0')).toBe('https://github.com/deegalabs/konclave/blob/v0.27.0/docs/VERIFY-WEB.md')
    expect(releaseGuide(__APP_VERSION__)).toBe(guide)
  })
  it('a version that is not one gives no link, so nothing odd lands in an href', () => {
    expect(releasePage('0.27.0"><x')).toBeNull()
    expect(releasePage('')).toBeNull()
    expect(releaseGuide('0.27.0"><x')).toBeNull()
  })
  it('shows the version, the commit and the release page, and says the check that counts is made outside', () => {
    render(<I18nProvider><ReleaseCheck /></I18nProvider>)
    const box = screen.getByRole('region', { name: en['set.secApp'] })
    expect(box.textContent).toContain(`v${__APP_VERSION__}`)
    expect(box.textContent).toContain(__COMMIT_SHA__)
    const link = screen.getByRole('link', { name: new RegExp(esc(en['release.pageLink']!.replace('{v}', __APP_VERSION__))) })
    expect(link.getAttribute('href')).toBe(page)
    expect(link.getAttribute('rel')).toContain('noreferrer')
    const how = screen.getByRole('link', { name: new RegExp('^' + esc(en['release.guideLink']!)) })
    expect(how.getAttribute('href')).toBe(guide)
    expect(how.getAttribute('rel')).toContain('noreferrer')
    expect(box.textContent).toContain(en['release.selfSaid'])
  })
  it('the copy claims only what the release page carries, and an unpublished page is not called a fake', () => {
    // The release body is the CHANGELOG plus one line naming web-manifest.json and its SHA-256: no
    // command. "fingerprint" is the vault's word in this app. A release sits as a draft for a while
    // after the site serves it, so "does not exist" must not read as "not a release".
    for (const d of [en, ptBR]) {
      const s = d['release.selfSaid']!
      expect(s).not.toMatch(/command|comando|fingerprint|impress[aã]o digital|another computer|outro computador|not a release|não é uma release/i)
      // The page shows web-manifest.json and one line about it, not a list of files.
      expect(s).not.toMatch(/lists every file|lista cada arquivo/i)
      expect(s).toContain('web-manifest.json')
    }
  })
  it('asks nobody: rendering it makes no request', () => {
    render(<I18nProvider><ReleaseCheck /></I18nProvider>)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
  it('the copy is in both languages', () => {
    for (const k of ['release.pageLink', 'release.guideLink', 'release.selfSaid', 'release.unlockLink', 'release.newTab'] as const) {
      expect(en[k], k).toBeTruthy()
      expect(ptBR[k], k).toBeTruthy()
    }
  })
  it('the unlock screen carries the link too, before the passphrase is typed', () => {
    render(<I18nProvider><LockOverlay vaultId={'aa'.repeat(32)} vaultName="Alpha" src={'net' as never} onUnlocked={() => {}} onCancel={() => {}} /></I18nProvider>)
    const link = screen.getByRole('link', { name: new RegExp('^' + esc(en['release.unlockLink']!) + '.*' + esc(en['release.newTab']!)) })
    expect(link.getAttribute('href')).toBe(guide)
    expect(link.getAttribute('rel')).toContain('noreferrer')
    expect(document.body.textContent).toContain(`v${__APP_VERSION__}`)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
  it('Settings shows it for every vault, outside the waits on the coordinator and on the record', () => {
    const src = codeOf('screens/Settings.tsx')
    expect(src.match(/<ReleaseCheck \/>/g)).toHaveLength(1)
    // After the close of the `live !== null` fragment (the wait on the coordinator) and before the
    // dialogs, so neither the coordinator nor the record holds it back.
    const gateOpen = src.indexOf('{live !== null && <>')
    const gateClose = src.indexOf('\n      </>}\n', gateOpen)
    expect(gateOpen).toBeGreaterThan(0)
    expect(src.indexOf('<ReleaseCheck />')).toBeGreaterThan(gateClose)
    expect(src.slice(gateClose, src.indexOf('<ReleaseCheck />'))).not.toMatch(/&&|\?/)
  })
  it('the /vaults unlock and import dialogs carry the line too, at their foot, after the buttons', () => {
    // At the foot, as on LockOverlay: placed before the field, its links took the dialog's first focus,
    // so typing went nowhere and Enter opened GitHub instead of unlocking (a11y delta R1, GSP D2).
    const src = codeOf('screens/Vaults.tsx')
    const notices = [...src.matchAll(/<HostNotice \/>/g)].map((m) => m.index!)
    expect(notices.length).toBeGreaterThanOrEqual(2)
    for (const i of notices) {
      const dialog = src.slice(i, src.indexOf('</Dialog>', i))
      expect(dialog).toMatch(/<ReleaseLine \/>\s*$/)
      expect(dialog.indexOf('<ReleaseLine />')).toBeGreaterThan(dialog.lastIndexOf('className="unlock-btns"'))
      expect(dialog.match(/<ReleaseLine \/>/g)).toHaveLength(1)
    }
  })
  it('the links read as links in both themes, not in the browser\'s own blue', () => {
    const css = readFileSync('src/redesign.css', 'utf8')
    expect(css).toMatch(/\.release-said a[^{]*\{[^}]*color: var\(--text-muted\)/)
  })
})
