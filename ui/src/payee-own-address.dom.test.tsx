// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { en as dict } from './i18n/en'
const en = (k: string): string => dict[k] ?? k

// #1231. #691 made the payment and payroll screens refuse the vault's own address, and three ways
// to SAVE a payee still took it: the combobox's quick add (typed and pasted) and the People screen.
// Every save goes through `addBeneficiary`, so the question is asked there, once, with the same
// receivers and the same comparison the screens and the signing gate use.
localStorage.setItem('konclave.coord.mode', 'custom')
localStorage.setItem('konclave.coord.url', 'https://coordinator.invalid')
localStorage.setItem('konclave.locale', 'en')
const OWN = 'u1' + 'a'.repeat(76)
const OWN_OTHER_ENCODING = 'u1' + 'b'.repeat(76) // another UA carrying the same Orchard receiver
const CHANGE = 'u1' + 'c'.repeat(76)
const PAYEE = 'u1' + 'd'.repeat(76)
const spies = vi.hoisted(() => ({
  update: vi.fn(async (..._a: unknown[]) => 'written' as const),
  rec: { value: {} as Record<string, unknown> },
}))
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./wasm-pkg/konclave_wasm.js', () => ({
  uaReceiver: (ua: string) => {
    if (!ua.startsWith('u1')) throw new Error('not a unified address')
    return ua[2] === 'b' ? 'a'.repeat(86) : ua[2]!.repeat(86)
  },
}))
vi.mock('./vault-local', async (orig) => ({
  ...(await orig<typeof import('./vault-local')>()),
  readLocal: async () => ({ s: 'absent' as const }),
  updateLocal: spies.update,
}))
vi.mock('./storage', async (orig) => ({
  ...(await orig<typeof import('./storage')>()),
  listVaults: async () => [{ id: 'X', name: 'Treasury X', governance: 'open', myName: 'Ana', groupKey: 'x'.repeat(64), roster: ['Ana', 'Bia'], secured: false, ...spies.rec.value }],
}))
vi.mock('./helper', async (orig) => ({ ...(await orig<typeof import('./helper')>()), listMembers: async () => ['Ana', 'Bia'] }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  health: async () => true,
  getVault: async () => ({ id: 'X', name: 'Treasury X', threshold: 2, total: 2, member_list: [{ name: 'Ana', pubkey: 'a' }, { name: 'Bia', pubkey: 'b' }] }),
}))
const api = await import('./api')
const { I18nProvider } = await import('./i18n')
const { ToastProvider } = await import('./toast')
const { RecipientCombobox } = await import('./RecipientCombobox')
const { default: People } = await import('./screens/People')

const RECEIVERS = { address: OWN, changeReceiver: CHANGE }
const wrap = (el: React.ReactNode) => (
  <MemoryRouter><I18nProvider><ToastProvider>{el}</ToastProvider></I18nProvider></MemoryRouter>
)
beforeEach(() => { localStorage.setItem('konclave.selectedVault', 'X'); spies.update.mockClear(); spies.rec.value = RECEIVERS })
afterEach(() => cleanup())

describe('a payee is never saved with the vault\'s own address (#1231)', () => {
  it('addBeneficiary refuses the vault\'s address, another encoding of it and its change receiver, and writes nothing', async () => {
    for (const addr of [OWN, OWN_OTHER_ENCODING, CHANGE]) {
      const res = await api.addBeneficiary('X', 'Treasury', addr)
      expect(res.ok).toBe(false)
      expect(api.vaultRefusalText(en, res.ok ? undefined : res.error)).toBe(en('payment.toOwnVault'))
    }
    expect(spies.update).not.toHaveBeenCalled()
  })
  it('pair: a different valid address saves', async () => {
    expect(await api.addBeneficiary('X', 'Nuria', PAYEE)).toMatchObject({ ok: true })
    expect(spies.update).toHaveBeenCalledWith('X', 'benef', expect.any(Function))
  })
  it('a device with no loaded receivers saves as before (the signing gate stays the authority)', async () => {
    spies.rec.value = { address: OWN }
    expect(await api.addBeneficiary('X', 'Treasury', OWN)).toMatchObject({ ok: true })
  })

  it('combobox quick add (typed): the refusal is shown and nothing is saved', async () => {
    const onChange = vi.fn()
    render(wrap(<RecipientCombobox vaultId="X" benefs={[]} address="" name={null} onChange={onChange} />))
    const input = screen.getByRole('combobox')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'Treasury' } })
    fireEvent.click(screen.getByRole('option', { name: new RegExp('Treasury') }))
    fireEvent.change(screen.getByPlaceholderText(en('rec.addAddr')), { target: { value: OWN } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en('rec.saveUse') })) })
    expect(await screen.findByText(en('payment.toOwnVault'))).toBeTruthy()
    expect(spies.update).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'Treasury' }))
  })
  it('combobox quick add (pasted): the refusal is shown and nothing is saved', async () => {
    render(wrap(<RecipientCombobox vaultId="X" benefs={[]} address={OWN} name={null} onChange={() => {}} />))
    fireEvent.click(screen.getByText(new RegExp(en('rec.saveSuggest'))))
    fireEvent.change(screen.getByPlaceholderText(en('rec.saveNamePlaceholder')), { target: { value: 'Treasury' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en('rec.saveUse') })) })
    expect(await screen.findByText(en('payment.toOwnVault'))).toBeTruthy()
    expect(spies.update).not.toHaveBeenCalled()
  })
  it('People screen: the refusal is shown and the list is unchanged', async () => {
    render(wrap(<People />))
    fireEvent.change(await screen.findByLabelText(en('people.name')), { target: { value: 'Treasury' } })
    fireEvent.change(screen.getByLabelText(en('people.address')), { target: { value: OWN } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en('people.savePerson') })) })
    expect(await screen.findByText(en('payment.toOwnVault'))).toBeTruthy()
    expect(spies.update).not.toHaveBeenCalled()
  })
  it('People screen pair: a different address saves', async () => {
    render(wrap(<People />))
    fireEvent.change(await screen.findByLabelText(en('people.name')), { target: { value: 'Nuria' } })
    fireEvent.change(screen.getByLabelText(en('people.address')), { target: { value: PAYEE } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en('people.savePerson') })) })
    expect(spies.update).toHaveBeenCalledWith('X', 'benef', expect.any(Function))
  })
})
