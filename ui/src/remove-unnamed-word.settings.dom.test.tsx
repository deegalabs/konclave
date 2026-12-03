// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { ToastProvider } from './toast'
import { en as dict } from './i18n/en'
const en = (k: string): string => dict[k] ?? k

// #1083: for a vault this device holds with no name, the vault read answers a stand-in name
// ('Vault', api.ts getVault), and Settings asked the member to type that, a third word beside the
// list's and /net's. The word comes from the device's record.
const GK = 'ab'.repeat(32)
const h = vi.hoisted(() => ({ name: '' }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  health: async () => true,
  getVault: async () => ({ id: 'ab'.repeat(32), name: 'Vault', threshold: 2, total: 2, member_list: [] }),
  getSelectedVault: () => 'ab'.repeat(32),
}))
vi.mock('./storage', async (orig) => ({
  ...(await orig<typeof import('./storage')>()),
  listVaults: async () => [{ id: 'ab'.repeat(32), name: h.name, governance: 'quorum', myName: 'Ana', groupKey: 'ab'.repeat(32), roster: ['Ana', 'Bia'], secured: true }],
}))
const { default: Settings } = await import('./screens/Settings')

describe('removing an unnamed vault from Settings (#1083)', () => {
  beforeEach(() => { localStorage.setItem('konclave.locale', 'en') })
  afterEach(() => cleanup())

  it('asks for the short id, not the stand-in name', async () => {
    h.name = ''
    render(<MemoryRouter><I18nProvider><ToastProvider><Settings /></ToastProvider></I18nProvider></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button', { name: en('settings.remove') }))
    const label = screen.getByLabelText(/Type the vault name/).closest('label')!.textContent!
    expect(label).toContain(GK.slice(0, 8))
    expect(label).not.toMatch(/\(Vault\)/)
  })
})
