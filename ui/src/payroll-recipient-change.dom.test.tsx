// @vitest-environment jsdom
// The bridge has the browser's IndexedDB: an empty vault list, not a broken one.
import 'fake-indexeddb/auto'
// A change of recipient on a row kept the previous payee's label and memo when the new one had none,
// so a row could read "Alice" beside an address that is not Alice's, on the proposal approvers read (#1235).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en as dict } from './i18n/en'
import { mockFeeEstimate } from './fee-estimate-mock'

const createPayroll = vi.hoisted(() => vi.fn())
const health = vi.hoisted(() => vi.fn())
const getBeneficiaries = vi.hoisted(() => vi.fn())
const getLedger = vi.hoisted(() => vi.fn())
const getVault = vi.hoisted(() => vi.fn())
const readBalance = vi.hoisted(() => vi.fn())
const addBeneficiary = vi.hoisted(() => vi.fn())
const previewPayroll = vi.hoisted(() => vi.fn())
const getProposals = vi.hoisted(() => vi.fn())
const getProposalDetail = vi.hoisted(() => vi.fn())
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  // The real estimate needs the wasm, which jsdom does not load; this is the rule's figure (fee-estimate.test.ts).
  useFeeEstimate: () => ({ state: 'ready', estimate: (d: number) => mockFeeEstimate(d) }),
}))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), actingAs: async () => ({ ok: true, seat: 0, name: 'Alice' }), createPayroll, health, getBeneficiaries, getLedger, getVault, readBalance, addBeneficiary, previewPayroll,
  getProposals, getProposalDetail, IS_NET: false,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
vi.mock('./toast', () => ({ useToast: () => ({ ok: () => {}, err: () => {}, warn: () => {}, info: () => {} }) }))

const { default: NewPayroll } = await import('./screens/NewPayroll')
const { setSelectedVault } = await import('./api')
const { draftKey } = await import('./payroll-draft')
const DRAFT = draftKey('v')

const B = 'u1' + 'b'.repeat(76)
const C = 'u1' + 'c'.repeat(76)
const D = 'u1' + 'd'.repeat(76)
const SAVED = 'u1' + 's'.repeat(76)

const mount = async () => {
  // A seeded draft is restored asynchronously (through the vault's own storage): wait for its rows.
  let seeded = 0
  try { seeded = (JSON.parse(localStorage.getItem(DRAFT) ?? 'null')?.rows ?? []).length } catch { /* none */ }
  const r = render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
  await screen.findByRole('button', { name: dict['payroll.addRow'] })
  if (seeded > 0) await waitFor(() => expect(r.container.querySelectorAll('.plr-line').length).toBe(seeded))
  return r
}
const lines = (c: HTMLElement) => Array.from(c.querySelectorAll<HTMLElement>('.plr-line'))
const typeAddr = (c: HTMLElement, i: number, v: string) => {
  const input = lines(c)[i]!.querySelector<HTMLInputElement>('input.rcb-input')!
  fireEvent.change(input, { target: { value: v } })
  fireEvent.mouseDown(document.body) // leaves the field, closes the dropdown, as a click elsewhere does
}
const setVal = (c: HTMLElement, i: number, v: string) => fireEvent.change(lines(c)[i]!.querySelector('input.plr-val')!, { target: { value: v } })
const submit = async () => {
  const b = screen.getByRole<HTMLButtonElement>('button', { name: dict['payroll.submitBtn'] })
  await waitFor(() => expect(b.disabled).toBe(false))
  fireEvent.click(b)
  await waitFor(() => expect(createPayroll).toHaveBeenCalled())
  return createPayroll.mock.calls[0]![2] as { address: string; value_zec: string; label?: string; memo?: string }[]
}

const clearRow = (c: HTMLElement, i: number) => fireEvent.click(lines(c)[i]!.querySelector('button.rcb-x')!)
const memoOf = (c: HTMLElement, i: number) => lines(c)[i]!.querySelector<HTMLInputElement>('input.plr-memo')!.value

describe('payroll: a new recipient on a row does not inherit the previous payee\'s label or memo (#1235)', () => {
  beforeEach(() => {
    localStorage.setItem('konclave.locale', 'en')
    setSelectedVault('v')
    getProposals.mockResolvedValue([])
    createPayroll.mockReset()
    createPayroll.mockResolvedValue({ ok: false, error: 'stop here' })
    addBeneficiary.mockReset()
    health.mockResolvedValue(true)
    getBeneficiaries.mockResolvedValue([
      { id: 'b1', name: 'Alice', address: SAVED, memo: 'for Alice' },
      { id: 'b2', name: 'Bruno', address: B, memo: '' },
    ])
    getLedger.mockResolvedValue([])
    getVault.mockResolvedValue({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [{ name: 'Alice' }], group_pubkey: 'v', orchard_address: 'u1x' })
    readBalance.mockResolvedValue({ configured: true, spendable_zat: 500000000, total_zat: 500000000 })
  })
  afterEach(async () => { cleanup(); await new Promise((r) => setTimeout(r, 80)); localStorage.clear() })

  it('Alice -> clear -> a pasted address: the row and the line sent carry no Alice and no memo', async () => {
    const { container: c } = await mount()
    typeAddr(c, 0, SAVED)
    await waitFor(() => expect(memoOf(c, 0)).toBe('for Alice'))
    clearRow(c, 0)
    typeAddr(c, 0, C)
    expect(memoOf(c, 0)).toBe('')
    expect(lines(c)[0]!.textContent).not.toContain('Alice')
    setVal(c, 0, '0.1')
    const sent = await submit()
    expect(sent[0]!.address).toBe(C)
    expect(sent[0]!.label ?? '').not.toBe('Alice')
    expect(sent[0]!.memo ?? '').toBe('')
  })

  it('Alice -> clear -> Bruno (no memo): Bruno\'s name, no memo', async () => {
    const { container: c } = await mount()
    typeAddr(c, 0, SAVED)
    await waitFor(() => expect(memoOf(c, 0)).toBe('for Alice'))
    clearRow(c, 0)
    typeAddr(c, 0, B)
    setVal(c, 0, '0.1')
    const sent = await submit()
    expect(sent[0]).toMatchObject({ address: B, label: 'Bruno' })
    expect(sent[0]!.memo ?? '').toBe('')
  })

  it('picking a payee with a memo still fills the row', async () => {
    const { container: c } = await mount()
    typeAddr(c, 0, SAVED)
    setVal(c, 0, '0.1')
    const sent = await submit()
    expect(sent[0]).toMatchObject({ address: SAVED, label: 'Alice', memo: 'for Alice' })
  })

  it('a pasted address saved under a name keeps the row\'s memo, read when the save answers', async () => {
    let answer: (v: unknown) => void = () => {}
    addBeneficiary.mockImplementation(() => new Promise((r) => { answer = r }))
    const { container: c } = await mount()
    typeAddr(c, 0, C)
    const memo = () => lines(c)[0]!.querySelector<HTMLInputElement>('input.plr-memo')!
    fireEvent.change(memo(), { target: { value: 'first' } })
    fireEvent.click(screen.getByRole('button', { name: new RegExp(dict['rec.saveSuggest']!) }))
    fireEvent.change(screen.getByPlaceholderText(dict['rec.saveNamePlaceholder']!), { target: { value: 'Ana' } })
    fireEvent.click(screen.getByRole('button', { name: dict['rec.saveUse'] }))
    fireEvent.change(memo(), { target: { value: 'typed note' } })
    answer({ ok: true, beneficiary: { id: 'n', name: 'Ana', address: C, memo: '' } })
    await waitFor(() => expect(lines(c)[0]!.textContent).toContain('Ana'))
    expect(memoOf(c, 0)).toBe('typed note')
    setVal(c, 0, '0.1')
    const sent = await submit()
    expect(sent[0]).toMatchObject({ address: C, label: 'Ana', memo: 'typed note' })
  })

  it('an address changed while the save is on its way stays on the row, with its memo (#1242)', async () => {
    let answer: (v: unknown) => void = () => {}
    addBeneficiary.mockImplementation(() => new Promise((r) => { answer = r }))
    const { container: c } = await mount()
    typeAddr(c, 0, C)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(dict['rec.saveSuggest']!) }))
    fireEvent.change(screen.getByPlaceholderText(dict['rec.saveNamePlaceholder']!), { target: { value: 'Ana' } })
    fireEvent.click(screen.getByRole('button', { name: dict['rec.saveUse'] }))
    // The row moves to another address before the save answers, and a memo is written for it.
    clearRow(c, 0)
    typeAddr(c, 0, D)
    const memo = lines(c)[0]!.querySelector<HTMLInputElement>('input.plr-memo')!
    fireEvent.change(memo, { target: { value: 'for D' } })
    answer({ ok: true, beneficiary: { id: 'n', name: 'Ana', address: C, memo: '' } })
    await waitFor(() => expect(addBeneficiary).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 0))
    expect(lines(c)[0]!.textContent).not.toContain('Ana')
    expect(memoOf(c, 0)).toBe('for D')
    setVal(c, 0, '0.1')
    const sent = await submit()
    expect(sent[0]).toMatchObject({ address: D, memo: 'for D' })
    expect(sent[0]!.label ?? '').not.toBe('Ana')
  })

  it('a new payee saved from a name does not replace a payee picked on the row meanwhile (#1242)', async () => {
    let answer: (v: unknown) => void = () => {}
    addBeneficiary.mockImplementation(() => new Promise((r) => { answer = r }))
    const { container: c } = await mount()
    fireEvent.change(lines(c)[0]!.querySelector('input.rcb-input')!, { target: { value: 'Zed' } })
    fireEvent.click(screen.getByRole('option', { name: /Zed/ }))
    fireEvent.change(screen.getByPlaceholderText(dict['rec.addAddr']!), { target: { value: C } })
    fireEvent.click(screen.getByRole('button', { name: dict['rec.saveUse'] }))
    // Before the save answers, the row gets Bruno instead.
    typeAddr(c, 0, B)
    await waitFor(() => expect(lines(c)[0]!.textContent).toContain('Bruno'))
    answer({ ok: true, beneficiary: { id: 'n', name: 'Zed', address: C, memo: '' } })
    await new Promise((r) => setTimeout(r, 0))
    setVal(c, 0, '0.1')
    const sent = await submit()
    expect(sent[0]).toMatchObject({ address: B, label: 'Bruno' })
  })
})
