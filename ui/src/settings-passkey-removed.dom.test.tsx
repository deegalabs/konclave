// @vitest-environment jsdom
// Turning the passkey shortcut on waits for the device's passkey prompt. When a vault is removed from
// this browser while that prompt is open, the shortcut is not kept for it, and the screen says why
// instead of going quiet. Mounted for real; only the ceremony, the session secret and the reads are fakes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { ToastProvider } from './toast'
import { en as dict } from './i18n/en'
const en = (k: string): string => dict[k] ?? k

const h = vi.hoisted(() => {
  let open: () => void = () => {}
  return { gate: () => new Promise<void>((r) => { open = r }), release: () => open() }
})
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  health: async () => true,
  getVault: async () => ({ id: 'v', name: 'Treasury', threshold: 2, total: 2, member_list: [] }),
  getSelectedVault: () => 'v',
}))
vi.mock('./storage', async (orig) => ({
  ...(await orig<typeof import('./storage')>()),
  listVaults: async () => [{ id: 'v', name: 'Treasury', governance: 'quorum', myName: 'Ana', groupKey: 'ab'.repeat(32), roster: ['Ana', 'Bia'], secured: true }],
}))
vi.mock('./session', async (orig) => ({
  ...(await orig<typeof import('./session')>()),
  readSecretFor: () => new Uint8Array(32).fill(9),
}))
vi.mock('./prf-wrap', async (orig) => ({
  ...(await orig<typeof import('./prf-wrap')>()),
  enrolPrf: async () => {
    await h.gate()
    return { credentialId: 'AQID', salt: 'aa'.repeat(32), iv: 'bb'.repeat(12), cipher: 'cc'.repeat(48), backupEligible: false }
  },
}))
const { default: Settings } = await import('./screens/Settings')
const { clearVaultTraces } = await import('./remove-vault')
const { prfKey } = await import('./prf-store')

describe('a vault removed while the passkey prompt is open', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('konclave.locale', 'en')
    Object.defineProperty(navigator, 'credentials', { value: { create: vi.fn(), get: vi.fn() }, configurable: true })
  })
  afterEach(() => cleanup())

  it('keeps no shortcut for it, and says so', async () => {
    render(<MemoryRouter><I18nProvider><ToastProvider><Settings /></ToastProvider></I18nProvider></MemoryRouter>)
    const btn = await screen.findByRole('button', { name: en('set.passkeyOn') })
    await act(async () => { fireEvent.click(btn) })
    clearVaultTraces('v')
    await act(async () => { h.release() })
    expect(localStorage.getItem(prfKey('v'))).toBeNull()
    expect(await screen.findByText(en('error.storageRemoved'))).toBeTruthy()
    expect(screen.queryByRole('button', { name: en('set.passkeyOff') })).toBeNull()
  })
})
