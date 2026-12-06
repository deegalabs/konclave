// @vitest-environment jsdom
// #605 step 3: "This app" in Settings waits on nothing. With a coordinator that never answers and a vault
// read that never settles, the section is there with its links (a source scan cannot see an early return).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { en as dict } from './i18n/en'

const VID = 'ab'.repeat(32)
localStorage.setItem('konclave.locale', 'en')
localStorage.setItem('konclave.selectedVault', VID)
const never = () => new Promise<never>(() => {})
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  health: never,
  getVault: never,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: never }))
const { default: Settings } = await import('./screens/Settings')
const { I18nProvider } = await import('./i18n')
const { ToastProvider } = await import('./toast')
afterEach(cleanup)

describe('Settings shows "This app" without waiting (#605)', () => {
  it('with the coordinator and the record both silent', async () => {
    render(<MemoryRouter><I18nProvider><ToastProvider><Settings /></ToastProvider></I18nProvider></MemoryRouter>)
    const box = await screen.findByRole('region', { name: dict['set.secApp'] })
    expect(box.querySelector(`a[href*="/releases/tag/v${__APP_VERSION__}"]`)).not.toBeNull()
    expect(box.querySelector(`a[href*="/blob/v${__APP_VERSION__}/docs/VERIFY-WEB.md"]`)).not.toBeNull()
  })
})
