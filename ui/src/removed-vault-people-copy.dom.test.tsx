// @vitest-environment jsdom
// A write to the people list that a removal stopped says so, on every screen that writes it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const toast = vi.hoisted(() => ({ ok: vi.fn(), warn: vi.fn(), err: vi.fn(), info: vi.fn() }))
vi.mock('./toast', () => ({ useToast: () => toast }))
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en as dict } from './i18n/en'
import { U1 as REAL_U1 } from './test-addresses'
const en = (k: string): string => dict[k] ?? k

const getBeneficiaries = vi.hoisted(() => vi.fn())
const deleteBeneficiary = vi.hoisted(() => vi.fn())
const addBeneficiary = vi.hoisted(() => vi.fn())
const getVault = vi.hoisted(() => vi.fn())
vi.mock('./api', async (orig) => ({ ...(await orig<typeof import('./api')>()), getBeneficiaries, readPeople: async (v: string | null) => { const b = await getBeneficiaries(v); return b ? { list: b } : { unavailable: 'failed' } }, deleteBeneficiary, addBeneficiary, getVault, IS_NET: false }))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))

const { default: People } = await import('./screens/People')
const { RecipientCombobox } = await import('./RecipientCombobox')
const ana = { id: 'b1', name: 'Ana', address: 'u1' + 'q'.repeat(76), memo: '' }
const U1 = REAL_U1[0]

describe('a people write a removal stopped', () => {
  beforeEach(() => {
    localStorage.setItem('konclave.locale', 'en')
    getVault.mockResolvedValue({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [], group_pubkey: 'v', orchard_address: 'u1x' })
    getBeneficiaries.mockResolvedValue([ana])
    Object.values(toast).forEach((f) => f.mockReset())
  })
  afterEach(() => { cleanup(); localStorage.clear() })

  it('removing a person says the vault was removed', async () => {
    deleteBeneficiary.mockResolvedValue({ ok: false, error: 'storage removed' })
    render(<MemoryRouter><I18nProvider><People /></I18nProvider></MemoryRouter>)
    await screen.findByText('Ana')
    fireEvent.click(screen.getByTitle(en('common.remove')))
    fireEvent.click(screen.getByRole('button', { name: en('people.confirmDeleteAction') }))
    await waitFor(() => expect(toast.err).toHaveBeenCalledWith(en('error.storageRemoved')))
  })

  it('saving a pasted address as a payee says the vault was removed', async () => {
    addBeneficiary.mockResolvedValue({ ok: false, error: 'storage removed' })
    render(<I18nProvider><RecipientCombobox vaultId="v" benefs={[]} address={U1} name={null} onChange={() => {}} /></I18nProvider>)
    fireEvent.click(screen.getByText(en('rec.saveSuggest'), { exact: false }))
    fireEvent.change(screen.getByPlaceholderText(en('rec.saveNamePlaceholder')), { target: { value: 'Ana' } })
    fireEvent.click(screen.getByRole('button', { name: en('rec.saveUse') }))
    await screen.findByText(en('error.storageRemoved'))
  })

  it('adding a new payee says the vault was removed', async () => {
    addBeneficiary.mockResolvedValue({ ok: false, error: 'storage removed' })
    render(<I18nProvider><RecipientCombobox vaultId="v" benefs={[]} address="" name={null} onChange={() => {}} /></I18nProvider>)
    const field = screen.getByRole('combobox')
    fireEvent.focus(field)
    fireEvent.change(field, { target: { value: 'Bia' } })
    fireEvent.click(screen.getByText(en('rec.add').replace('{q}', 'Bia'), { exact: false }))
    fireEvent.change(screen.getByPlaceholderText(en('rec.addAddr')), { target: { value: U1 } })
    fireEvent.click(screen.getByRole('button', { name: en('rec.saveUse') }))
    await screen.findByText(en('error.storageRemoved'))
  })
})
