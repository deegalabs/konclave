// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { en as dict } from './i18n/en'
import { mockFeeEstimate } from './fee-estimate-mock'
const en = (k: string): string => dict[k] ?? k

// #691. The payment and payroll screens accepted the vault's own address, and every device refused
// the payment at signing, after the quorum approved it: the gate reads an output to the vault's own
// receivers as change. The screens now ask the gate's question up front, with the gate's receivers.
const OWN = 'u1' + 'a'.repeat(76)
const OWN_OTHER_ENCODING = 'u1' + 'b'.repeat(76) // another UA carrying the same Orchard receiver
const CHANGE = 'u1' + 'c'.repeat(76)
const PAYEE = 'u1' + 'd'.repeat(76)
const rec = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./wasm-pkg/konclave_wasm.js', () => ({
  // This file is about which receiver is the vault's, so the receivers are mocked by spelling; the
  // verdict follows the same mock, every u1 here being a payable unified address (#1187).
  destinationVerdict: (a: string) => (a.startsWith('u1') && a.length > 10 ? 'shielded' : 'invalid_address'),
  uaReceiver: (ua: string) => {
    if (!ua.startsWith('u1')) throw new Error('not a unified address')
    return ua[2] === 'b' ? 'a'.repeat(86) : ua[2]!.repeat(86)
  },
}))
vi.mock('./storage', async (orig) => ({
  ...(await orig<typeof import('./storage')>()),
  listVaults: async () => [{ id: 'v', ...rec.value }],
}))
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  useFeeEstimate: () => ({ state: 'ready', estimate: (d: number) => mockFeeEstimate(d) }),
}))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  health: async () => true,
  actingAs: async () => ({ ok: true, seat: 1, name: 'Ana' }),
  getVault: async () => ({ id: 'v', name: 'Vault', threshold: 2, total: 2, member_list: [] }),
  getBeneficiaries: async () => [],
  getProposals: async () => [],
  getLedger: async () => [],
  createProposal: vi.fn(),
}))
vi.mock('./useVaultBalance', async (orig) => ({
  ...(await orig<typeof import('./useVaultBalance')>()),
  useVaultBalance: () => ({ bal: { total_zat: 100_000_000, spendable_zat: 100_000_000 }, busy: false }),
}))
const { setSelectedVault, clearSelectedVault, addressRefusal } = await import('./api')
const { ownAddressTest } = await import('./own-address')
const { rowIssue } = await import('./screens/NewPayroll')
const { default: NewPayment } = await import('./screens/NewPayment')
const { default: NewPayroll } = await import('./screens/NewPayroll')
const { I18nProvider } = await import('./i18n')
const { ToastProvider } = await import('./toast')
const shell = (c: React.ReactNode) => render(<MemoryRouter><I18nProvider><ToastProvider>{c}</ToastProvider></I18nProvider></MemoryRouter>)
const propose = () => screen.getByRole('button', { name: en('payment.proposeBtn') }) as HTMLButtonElement
const submit = () => screen.getByRole('button', { name: en('payroll.submitBtn') }) as HTMLButtonElement
const fill = async (addr: string, amountPlaceholder = '0.00') => {
  fireEvent.change(await screen.findByRole('combobox'), { target: { value: addr } })
  fireEvent.click(screen.getByRole('option'))
  fireEvent.change(screen.getByPlaceholderText(amountPlaceholder), { target: { value: '0.01' } })
}

beforeEach(() => {
  localStorage.setItem('konclave.locale', 'en')
  setSelectedVault('v')
  rec.value = { address: OWN, changeReceiver: CHANGE }
})
afterEach(() => { cleanup(); clearSelectedVault() })

describe('the vault\'s own address is refused before a proposal, by the gate\'s receivers (#691)', () => {
  it('one rule: the receiver decides, not the spelling, and an unknown set refuses nothing', async () => {
    const { ourReceiversFrom } = await import('./approved-payment')
    const { uaReceiver } = await import('./wasm-pkg/konclave_wasm.js')
    const isOwn = ownAddressTest(ourReceiversFrom({ address: OWN, changeReceiver: CHANGE }, uaReceiver), uaReceiver)
    expect(addressRefusal(OWN, true, isOwn)).toBe('own')
    expect(addressRefusal(OWN_OTHER_ENCODING, true, isOwn)).toBe('own')
    expect(addressRefusal(CHANGE, true, isOwn)).toBe('own')
    expect(addressRefusal(PAYEE, true, isOwn)).toBeNull()
    expect(addressRefusal(OWN, true)).toBeNull()
    expect(rowIssue({ label: '', value: '1', memo: '', address: OWN }, isOwn)).toBe('payroll.cellOwnVault')
    // A protocol-3 record whose receivers this device has not verified: nothing is known to be the
    // vault's own (the gate answers the same and refuses at signing).
    const unverified = ownAddressTest(ourReceiversFrom({ address: OWN, changeReceiver: CHANGE, cp: 3 }, uaReceiver), uaReceiver)
    expect(addressRefusal(OWN, true, unverified)).toBeNull()
  })

  it('Pay: the vault\'s own address keeps Propose closed and says why', async () => {
    shell(<NewPayment />)
    await fill(OWN)
    expect(await screen.findByText(en('payment.toOwnVault'))).toBeTruthy()
    expect(propose().disabled).toBe(true)
    expect(propose().getAttribute('aria-describedby')).toContain('pay-to-refused')
    // The recipient field does not call it a good destination, or offer to save it, beside the refusal.
    expect(screen.queryByText(en('rec.shieldedOk'))).toBeNull()
    expect(screen.queryByText(en('rec.saveSuggest'))).toBeNull()
  })

  it('Pay: another address opens Propose', async () => {
    shell(<NewPayment />)
    await fill(PAYEE)
    await waitFor(() => expect(propose().disabled).toBe(false))
    expect(screen.queryByText(en('payment.toOwnVault'))).toBeNull()
    expect(screen.getByText(en('rec.shieldedOk'))).toBeTruthy()
  })

  it('Payroll: a line to the vault\'s own address is flagged on the line and closes submit', async () => {
    shell(<NewPayroll />)
    await fill(OWN, '0.0000')
    expect(await screen.findByText(en('payroll.cellOwnVault'))).toBeTruthy()
    expect(submit().disabled).toBe(true)
    expect(screen.queryByText(en('rec.shieldedOk'))).toBeNull()
  })

  it('Payroll: a good line beside one to the vault keeps submit closed and says why', async () => {
    shell(<NewPayroll />)
    await fill(PAYEE, '0.0000')
    fireEvent.click(await screen.findByText(en('payroll.addRow')))
    const boxes = screen.getAllByRole('combobox')
    fireEvent.change(boxes[1]!, { target: { value: OWN } })
    fireEvent.click(screen.getByRole('option'))
    fireEvent.change(screen.getAllByPlaceholderText('0.0000')[1]!, { target: { value: '0.01' } })
    expect(await screen.findByText(en('payroll.cellOwnVault'))).toBeTruthy()
    // The good line must not send the payroll without the refused one.
    expect(submit().disabled).toBe(true)
    expect(screen.getByText(en('payroll.errFixRows'))).toBeTruthy()
  })

  it('Payroll: a line to another address is not flagged', async () => {
    shell(<NewPayroll />)
    await fill(PAYEE, '0.0000')
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByText(en('payroll.cellOwnVault'))).toBeNull()
  })
})
