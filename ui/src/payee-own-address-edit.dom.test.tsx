// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { en as dict } from './i18n/en'
const en = (k: string): string => dict[k] ?? k

// #1231, the People screen's EDIT path: an edit is "add the new entry, then drop the old one", so a
// refused add must leave the old entry where it was (no delete, no write at all).
localStorage.setItem('konclave.coord.mode', 'custom')
localStorage.setItem('konclave.coord.url', 'https://coordinator.invalid')
localStorage.setItem('konclave.locale', 'en')
const OWN = 'u1' + 'a'.repeat(76)
const CHANGE = 'u1' + 'c'.repeat(76)
const PAYEE = 'u1' + 'd'.repeat(76)
const OTHER = 'u1' + 'e'.repeat(76)
const spies = vi.hoisted(() => ({
  update: vi.fn(async (..._a: unknown[]) => 'written' as const),
  list: { value: [] as unknown[] },
}))
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./wasm-pkg/konclave_wasm.js', () => ({
  uaReceiver: (ua: string) => {
    if (!ua.startsWith('u1')) throw new Error('not a unified address')
    return ua[2]!.repeat(86)
  },
}))
vi.mock('./vault-local', async (orig) => ({
  ...(await orig<typeof import('./vault-local')>()),
  readLocal: async () => ({ s: 'ok' as const, value: spies.list.value }),
  updateLocal: spies.update,
}))
vi.mock('./storage', async (orig) => ({
  ...(await orig<typeof import('./storage')>()),
  listVaults: async () => [{ id: 'X', name: 'Treasury X', governance: 'open', myName: 'Ana', groupKey: 'x'.repeat(64), roster: ['Ana', 'Bia'], secured: false, address: OWN, changeReceiver: CHANGE }],
}))
vi.mock('./helper', async (orig) => ({ ...(await orig<typeof import('./helper')>()), listMembers: async () => ['Ana', 'Bia'] }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  health: async () => true,
  getVault: async () => ({ id: 'X', name: 'Treasury X', threshold: 2, total: 2, member_list: [{ name: 'Ana', pubkey: 'a' }, { name: 'Bia', pubkey: 'b' }] }),
}))
const { I18nProvider } = await import('./i18n')
const { ToastProvider } = await import('./toast')
const { default: People } = await import('./screens/People')

const wrap = (el: React.ReactNode) => (
  <MemoryRouter><I18nProvider><ToastProvider>{el}</ToastProvider></I18nProvider></MemoryRouter>
)
beforeEach(() => {
  localStorage.setItem('konclave.selectedVault', 'X')
  spies.update.mockClear()
  spies.list.value = [{ id: 'n1', name: 'Nuria', address: PAYEE, memo: '', is_public: false }]
})
afterEach(() => cleanup())

async function editNuriaTo(addr: string) {
  render(wrap(<People />))
  fireEvent.click(await screen.findByTitle(en('people.edit')))
  fireEvent.change(screen.getByLabelText(en('people.address')), { target: { value: addr } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en('people.saveChanges') })) })
}

describe('People edit to the vault\'s own address (#1231)', () => {
  it('is refused, and the old entry is neither deleted nor rewritten', async () => {
    await editNuriaTo(OWN)
    expect(await screen.findByText(en('payment.toOwnVault'))).toBeTruthy()
    expect(spies.update).not.toHaveBeenCalled()
    expect(screen.getByText('Nuria')).toBeTruthy()
    expect(screen.getByRole('button', { name: en('people.saveChanges') })).toBeTruthy() // form stays open
  })
  it('pair: an edit to another valid address adds the new entry, then drops the old one', async () => {
    await editNuriaTo(OTHER)
    expect(spies.update).toHaveBeenCalledTimes(2)
    expect(spies.update.mock.calls.map((c) => c[1])).toEqual(['benef', 'benef'])
  })
})

describe('combobox pair (#1231): a different valid address still saves', () => {
  it('typed quick add with another address writes the payee', async () => {
    const { RecipientCombobox } = await import('./RecipientCombobox')
    const onChange = vi.fn()
    render(wrap(<RecipientCombobox vaultId="X" benefs={[]} address="" name={null} onChange={onChange} />))
    const input = screen.getByRole('combobox')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'Lia' } })
    fireEvent.click(screen.getByRole('option', { name: /Lia/ }))
    fireEvent.change(screen.getByPlaceholderText(en('rec.addAddr')), { target: { value: OTHER } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en('rec.saveUse') })) })
    expect(spies.update).toHaveBeenCalledWith('X', 'benef', expect.any(Function))
    expect(screen.queryByText(en('payment.toOwnVault'))).toBeNull()
  })
})
