import { describe, expect, it } from 'vitest'
import { codeOf } from './source-scan'
import { SECTIONS } from './docs/content'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'

// The first-day guide is linked from the last vault-creation screen, the "keep your backup" screen
// (#1085). A source scan: NetVault does not mount at this phase in a test
// (backup-incomplete-warning.test.ts). The docs menu lists the section on its own, from SECTIONS.
describe('the link to "Your first day" on the backup screen', () => {
  const src = codeOf('screens/NetVault.tsx')
  const at = src.indexOf('ref={backupTitleRef}')
  const end = src.indexOf('</>', src.indexOf("tt('net.backup.savedOpen')", at))
  const screenSrc = src.slice(at, end)

  it('links the first-day docs section, which exists', () => {
    expect(screenSrc).toContain('to="/docs/first-day"')
    expect(SECTIONS.some((s) => s.id === 'first-day')).toBe(true)
  })

  it('shows only once the backup file is taken, so following it never drops an unsaved copy', () => {
    expect(screenSrc).toMatch(/\{backupTaken && \(\s*<p[^>]*>\s*<Link[^>]*to="\/docs\/first-day"/)
  })

  it('selects the new vault first, like the button that opens it', () => {
    expect(screenSrc).toMatch(/to="\/docs\/first-day"[^>]*onClick=\{[^}]*setSelectedVault\(groupVk\)/)
  })

  it('has its words in both languages', () => {
    const key = /tt\('(net\.backup\.firstDay[\w.]*)'\)/.exec(screenSrc)?.[1]
    expect(key, 'the link reads a net.backup.firstDay key').toBeTruthy()
    expect(en[key!]).toBeTruthy()
    expect(ptBR[key!]).toBeTruthy()
  })
})
