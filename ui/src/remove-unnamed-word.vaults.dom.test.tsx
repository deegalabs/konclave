// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { ToastProvider } from './toast'
import { en as dict } from './i18n/en'
const en = (k: string): string => dict[k] ?? k

// #1083: removing a vault with no name asked for "Shared vault" on the vault list, the placeholder
// the card shows, while the other screens asked for the short id. The word to type comes from the
// device's record (`removeLabel`), never from what a screen draws in its place.
const h = vi.hoisted(() => ({ list: vi.fn() }))
vi.mock('./screens/NetVault', () => ({ default: () => null }))
vi.mock('./helper', async (orig) => ({ ...(await orig<typeof import('./helper')>()), helperConfigured: () => true }))
vi.mock('./api', async (orig) => ({ ...(await orig<typeof import('./api')>()), health: async () => false, getVaults: async () => [], isVaultUnlocked: () => true, setSelectedVault: vi.fn() }))
vi.mock('./remove-vault', () => ({ removeVaultFromDevice: async () => true, clearVaultTraces: vi.fn() }))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: h.list, readVaults: h.list }))
const Vaults = (await import('./screens/Vaults')).default

const GK = 'ab'.repeat(32)
const rec = (over: object) => ({ id: GK, name: '', governance: 'quorum', myName: 'A', creatorName: 'A', groupKey: GK, address: 'u1aaa', roster: ['A', 'B'], createdAt: 1, threshold: 2, total: 2, cp: 3, receiversState: 'verified', viewingFingerprint: 'CODEX', codeCompared: true, ...over })
const show = () => render(<MemoryRouter><I18nProvider><ToastProvider><Vaults /></ToastProvider></I18nProvider></MemoryRouter>)

describe('removing an unnamed vault from the vault list (#1083)', () => {
  afterEach(cleanup)

  it('asks for the short id, as Settings and /net do, while the card still shows the placeholder', async () => {
    h.list.mockResolvedValue([rec({})])
    show()
    await screen.findByText(en('vaults.networkedVault'))
    fireEvent.click(await screen.findByRole('button', { name: en('dashboard.deleteThisVault') }))
    const field = await screen.findByLabelText(/Type the vault name/)
    const label = field.closest('label')!.textContent!
    expect(label).toContain(GK.slice(0, 8))
    expect(label).not.toContain(en('vaults.networkedVault'))
    // The toast after removing names the vault the same way.
    fireEvent.change(field, { target: { value: GK.slice(0, 8) } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en('dashboard.deletePermanently') })) })
    expect((await screen.findAllByText(en('toast.vaultRemoved').replace('{name}', GK.slice(0, 8)))).length).toBeGreaterThan(0)
  })

  it('a named vault still asks for its name', async () => {
    h.list.mockResolvedValue([rec({ name: 'Family' })])
    show()
    fireEvent.click(await screen.findByRole('button', { name: en('dashboard.deleteThisVault') }))
    const field = await screen.findByLabelText(/Type the vault name/)
    expect(field.closest('label')!.textContent).toContain('Family')
  })
})
