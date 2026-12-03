// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { en as dict } from './i18n/en'
const en = (k: string): string => dict[k] ?? k

// The seat record has to be reachable from Settings, not only render on its own: a capability that
// exists in a component no screen mounts is the unreachable-feature shape (CLAUDE.md §11, #468).
const VID = 'ab'.repeat(32)
localStorage.setItem('konclave.locale', 'en')
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./signing', async (orig) => ({ ...(await orig<typeof import('./signing')>()), decodeBundle: () => ({ keyPackage: {}, seat: 2 }) }))
vi.mock('./device-key', () => ({ devicePubHex: () => 'c0'.repeat(32), deviceWriteKeyHex: () => 'e1'.repeat(32) }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  health: async () => true,
  getVault: async () => ({ id: VID, name: 'Treasury', threshold: 2, total: 2, member_list: [] }),
  getSelectedVault: () => VID,
}))
vi.mock('./storage', async (orig) => ({
  ...(await orig<typeof import('./storage')>()),
  listVaults: async () => [{ id: VID, name: 'Treasury', governance: 'quorum', myName: 'Ana', groupKey: 'ab'.repeat(32), roster: ['Ana', 'Bia'], secured: true }],
}))
const { default: Settings } = await import('./screens/Settings')
const { I18nProvider } = await import('./i18n')
const { ToastProvider } = await import('./toast')
const session = await import('./session')

const mount = () => render(<MemoryRouter><I18nProvider><ToastProvider><Settings /></ToastProvider></I18nProvider></MemoryRouter>)

describe('Settings mounts the seat record', () => {
  beforeEach(() => localStorage.setItem('konclave.selectedVault', VID))
  afterEach(() => { cleanup(); session.clearUnlockedShare(VID) })

  it('with the share unlocked, Settings shows the values', async () => {
    session.setUnlockedShare(VID, { groupKey: new Uint8Array([0xab]), cp: 2, threshold: 2 } as never)
    mount()
    expect(await screen.findByText('c0'.repeat(32))).toBeTruthy()
    expect(screen.getByText('e1'.repeat(32))).toBeTruthy()
    expect(screen.queryByText(en('seatRecord.locked'))).toBeNull()
  })

  it('with only a passkey unlock, Settings shows the block locked and no values', async () => {
    session.setReadSecret(VID, new Uint8Array(32))
    mount()
    expect(await screen.findByText(en('seatRecord.locked'))).toBeTruthy()
    expect(screen.queryByText('c0'.repeat(32))).toBeNull()
  })
})
