// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { ToastProvider } from './toast'
import { en as dict } from './i18n/en'
import { mockFeeEstimate } from './fee-estimate-mock'
const en = (k: string): string => dict[k] ?? k

// A change of recipient kept the previous payee's memo when the new one had none, so text written
// for one payee could go, encrypted, to another (#1235).
const UA = 'u1' + 'a'.repeat(76)
const UB = 'u1' + 'b'.repeat(76)
const UC = 'u1' + 'c'.repeat(76)
const UD = 'u1' + 'd'.repeat(76)
const createProposal = vi.hoisted(() => vi.fn())
const addBeneficiary = vi.hoisted(() => vi.fn())
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  useFeeEstimate: () => ({ state: 'ready', estimate: (d: number) => mockFeeEstimate(d) }),
}))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  health: async () => true,
  actingAs: async () => ({ ok: true, seat: 1, name: 'Ana' }),
  getVault: async () => ({ id: 'v', name: 'Vault', threshold: 2, total: 2, member_list: [] }),
  getBeneficiaries: async () => [
    { id: 'a', name: 'Alice', address: UA, memo: 'secret' },
    { id: 'b', name: 'Bruno', address: UB, memo: '' },
  ],
  getProposals: async () => [],
  getLedger: async () => [],
  createProposal,
  addBeneficiary,
}))
vi.mock('./useVaultBalance', async (orig) => ({
  ...(await orig<typeof import('./useVaultBalance')>()),
  useVaultBalance: () => ({ bal: { total_zat: 100_000_000, spendable_zat: 100_000_000 }, busy: false }),
}))
const { default: NewPayment } = await import('./screens/NewPayment')

const mount = () => render(<MemoryRouter><I18nProvider><ToastProvider><NewPayment /></ToastProvider></I18nProvider></MemoryRouter>)
const typeTo = async (v: string) => fireEvent.change(await screen.findByRole('combobox'), { target: { value: v } })
const clearTo = () => fireEvent.click(document.querySelector('.rcb-x')!)
const memoField = () => document.querySelector<HTMLInputElement>('input[aria-describedby="pay-memo-help"]')!
const propose = async () => {
  fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '0.01' } })
  const b = screen.getByRole<HTMLButtonElement>('button', { name: en('payment.proposeBtn') })
  await waitFor(() => expect(b.disabled).toBe(false))
  fireEvent.click(b)
  await waitFor(() => expect(createProposal).toHaveBeenCalled())
  return createProposal.mock.calls[0]![1] as { to_address: string; memo?: string }
}

describe('payment: a new recipient does not inherit the previous payee\'s memo (#1235)', () => {
  beforeEach(() => {
    localStorage.setItem('konclave.locale', 'en')
    createProposal.mockReset()
    createProposal.mockResolvedValue({ ok: false, error: 'stop here' })
    addBeneficiary.mockReset()
  })
  afterEach(async () => { cleanup(); await new Promise((r) => setTimeout(r, 50)); localStorage.clear() })

  it('Alice (memo) -> clear -> Bruno (no memo): the request carries Bruno and no memo', async () => {
    mount()
    await typeTo(UA)
    await waitFor(() => expect(memoField().value).toBe('secret'))
    clearTo()
    await typeTo(UB)
    expect(memoField().value).toBe('')
    const sent = await propose()
    expect(sent.to_address).toBe(UB)
    expect(sent.memo).toBeUndefined()
  })

  it('Alice (memo) -> clear -> a pasted address: no memo', async () => {
    mount()
    await typeTo(UA)
    await waitFor(() => expect(memoField().value).toBe('secret'))
    clearTo()
    await typeTo(UC)
    fireEvent.click(screen.getByRole('option'))
    const sent = await propose()
    expect(sent.to_address).toBe(UC)
    expect(sent.memo).toBeUndefined()
  })

  it('picking a payee with a memo still fills it', async () => {
    mount()
    await typeTo(UA)
    const sent = await propose()
    expect(sent).toMatchObject({ to_address: UA, memo: 'secret' })
  })

  it('a pasted address saved under a name keeps the memo written for it, read when the save answers', async () => {
    let answer: (v: unknown) => void = () => {}
    addBeneficiary.mockImplementation(() => new Promise((r) => { answer = r }))
    mount()
    await typeTo(UC)
    fireEvent.click(screen.getByRole('option'))
    fireEvent.change(memoField(), { target: { value: 'first' } })
    fireEvent.click(screen.getByRole('button', { name: new RegExp(en('rec.saveSuggest')) }))
    fireEvent.change(screen.getByPlaceholderText(en('rec.saveNamePlaceholder')), { target: { value: 'Ana' } })
    fireEvent.click(screen.getByRole('button', { name: en('rec.saveUse') }))
    // Typed while the save is on its way: the answer must not put back the memo of the click.
    fireEvent.change(memoField(), { target: { value: 'typed note' } })
    answer({ ok: true, beneficiary: { id: 'n', name: 'Ana', address: UC, memo: '' } })
    await waitFor(() => expect(document.querySelector('.rcb-picked')?.textContent).toContain('Ana'))
    expect(memoField().value).toBe('typed note')
    const sent = await propose()
    expect(sent).toMatchObject({ to_address: UC, memo: 'typed note' })
  })

  it('an address changed while the save is on its way stays, with its memo, and the saved payee is not selected (#1242)', async () => {
    let answer: (v: unknown) => void = () => {}
    addBeneficiary.mockImplementation(() => new Promise((r) => { answer = r }))
    mount()
    await typeTo(UC)
    fireEvent.click(screen.getByRole('option'))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(en('rec.saveSuggest')) }))
    fireEvent.change(screen.getByPlaceholderText(en('rec.saveNamePlaceholder')), { target: { value: 'Ana' } })
    fireEvent.click(screen.getByRole('button', { name: en('rec.saveUse') }))
    // The member corrects the address before the save answers, and writes a memo for it.
    await typeTo(UD)
    fireEvent.click(screen.getByRole('option'))
    fireEvent.change(memoField(), { target: { value: 'for D' } })
    await act(async () => { answer({ ok: true, beneficiary: { id: 'n', name: 'Ana', address: UC, memo: '' } }) })
    expect(document.querySelector('.rcb-picked')).toBeNull()
    expect(memoField().value).toBe('for D')
    const sent = await propose()
    expect(sent).toMatchObject({ to_address: UD, memo: 'for D' })
  })

  it('a new payee saved from a name does not replace a payee picked while the save is on its way (#1242)', async () => {
    let answer: (v: unknown) => void = () => {}
    addBeneficiary.mockImplementation(() => new Promise((r) => { answer = r }))
    mount()
    await typeTo('Zed')
    fireEvent.click(screen.getByRole('option', { name: /Zed/ }))
    fireEvent.change(screen.getByPlaceholderText(en('rec.addAddr')), { target: { value: UC } })
    fireEvent.click(screen.getByRole('button', { name: en('rec.saveUse') }))
    // Before the save answers, the member picks Bruno instead.
    await typeTo(UB)
    await waitFor(() => expect(document.querySelector('.rcb-picked')?.textContent).toContain('Bruno'))
    await act(async () => { answer({ ok: true, beneficiary: { id: 'n', name: 'Zed', address: UC, memo: '' } }) })
    expect(document.querySelector('.rcb-picked')?.textContent).toContain('Bruno')
    const sent = await propose()
    expect(sent.to_address).toBe(UB)
  })

  it('a new payee saved from a name, with nothing changed meanwhile, is selected (#1242)', async () => {
    let answer: (v: unknown) => void = () => {}
    addBeneficiary.mockImplementation(() => new Promise((r) => { answer = r }))
    mount()
    await typeTo('Zed')
    fireEvent.click(screen.getByRole('option', { name: /Zed/ }))
    fireEvent.change(screen.getByPlaceholderText(en('rec.addAddr')), { target: { value: UC } })
    fireEvent.click(screen.getByRole('button', { name: en('rec.saveUse') }))
    await act(async () => { answer({ ok: true, beneficiary: { id: 'n', name: 'Zed', address: UC, memo: '' } }) })
    expect(document.querySelector('.rcb-picked')?.textContent).toContain('Zed')
    const sent = await propose()
    expect(sent.to_address).toBe(UC)
  })
})
