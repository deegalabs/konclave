// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { ToastProvider } from './toast'
import { en as dict } from './i18n/en'
import { storageError } from './storage-errors'
const en = (k: string): string => dict[k] ?? k
const listVaults = vi.hoisted(() => vi.fn())
const loadVault = vi.hoisted(() => vi.fn())
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults, readVaults: listVaults, loadVault }))
vi.mock('./api', async (orig) => ({ ...(await orig<typeof import('./api')>()), health: async () => false, getVaults: async () => [], isVaultUnlocked: () => false }))
vi.mock('./screens/NetVault', () => ({ default: () => null }))
const { default: Vaults } = await import('./screens/Vaults')
const base = { governance: { threshold: 2, total: 2 }, threshold: 2, groupKey: 'g', address: 'u1x', roster: ['Alice', 'Bob'], createdAt: 1, secured: true }
const plain = { ...base, id: 'p', name: 'Plain', plainViewingKey: true }
const mount = () => render(<MemoryRouter initialEntries={['/vaults']}><I18nProvider><ToastProvider><Vaults /></ToastProvider></I18nProvider></MemoryRouter>)
describe('PlainKeyNotice on a damaged record', () => {
  beforeEach(() => { localStorage.setItem('konclave.locale', 'en'); listVaults.mockResolvedValue([plain]); loadVault.mockReset() })
  afterEach(() => { cleanup(); localStorage.clear() })
  it('shows openDamaged, not openFailed', async () => {
    loadVault.mockRejectedValueOnce(storageError('corrupt', 'kdf'))
    mount()
    await screen.findByText('Plain')
    const card = screen.getByText('Plain').closest('.rd-card') as HTMLElement
    fireEvent.change(within(card).getByLabelText(en('vaults.plainKeyPass')), { target: { value: 'x' } })
    fireEvent.click(within(card).getByRole('button', { name: en('vaults.plainKeyBtn') }))
    expect(await within(card).findByText(en('vaults.openDamaged'))).toBeTruthy()
    expect(within(card).queryByText(en('vaults.openFailed'))).toBeNull()
  })
})
