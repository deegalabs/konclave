// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { ToastProvider } from './toast'
import { en as dict } from './i18n/en'
import { addressRefusal } from './api'
import { rowIssue } from './screens/NewPayroll'
import { mockFeeEstimate } from './fee-estimate-mock'
const en = (k: string): string => dict[k] ?? k

// The payment screen kept "Propose" open for an address the vault cannot pay: a pasted Sapling one,
// or a saved payee's address that is no address. The coordinator refused it, after the click. The
// payroll line already refused both; the two now ask one rule.
const ZS = 'zs1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq'
const T1 = 't1Rv4exT7bqhZqi2j7xz8bUHDMxwosrjADU'
const U1 = 'u1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq'
const benefs = vi.hoisted(() => ({ list: [] as unknown[] }))
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  // The real estimate needs the wasm, which jsdom does not load; this is the rule's figure (fee-estimate.test.ts).
  useFeeEstimate: () => ({ state: 'ready', estimate: (d: number) => mockFeeEstimate(d) }),
}))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  health: async () => true,
  // Late on purpose: the proposer arrives after the field is filled, as on a slow CI runner (#1210),
  // so an assertion made before it is known fails every run, not now and then.
  actingAs: () => new Promise((r) => setTimeout(() => r({ ok: true, seat: 1, name: 'Ana' }), 50)),
  getVault: async () => ({ id: 'v', name: 'Vault', threshold: 2, total: 2, member_list: [] }),
  getBeneficiaries: async () => benefs.list,
  getProposals: async () => [],
  getLedger: async () => [],
  createProposal: vi.fn(),
}))
vi.mock('./useVaultBalance', async (orig) => ({
  ...(await orig<typeof import('./useVaultBalance')>()),
  useVaultBalance: () => ({ bal: { total_zat: 100_000_000, spendable_zat: 100_000_000 }, busy: false }),
}))
const { default: NewPayment } = await import('./screens/NewPayment')

const mount = () => render(<MemoryRouter><I18nProvider><ToastProvider><NewPayment /></ToastProvider></I18nProvider></MemoryRouter>)
const propose = () => screen.getByRole('button', { name: en('payment.proposeBtn') }) as HTMLButtonElement
// Propose needs the proposer, which the mount reads asynchronously. A closed button is only evidence
// about the address once the proposer is known; otherwise it is closed for the wrong reason.
const proposerKnown = () => waitFor(() => expect(document.querySelector('.ctx-as b')?.textContent).toBe('Ana'))
const fill = async (addr: string) => {
  const to = await screen.findByRole('combobox')
  fireEvent.change(to, { target: { value: addr } })
  fireEvent.click(screen.getByRole('option')) // pick the pasted row: the list closes, as a member's does
  fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '0.01' } })
}

describe('an address the vault cannot pay closes Propose and says why (#294)', () => {
  beforeEach(() => { localStorage.setItem('konclave.locale', 'en'); benefs.list = [] })
  afterEach(() => cleanup())

  it('one rule: what it refuses, and the payroll line asks the same', () => {
    expect(addressRefusal(ZS)).toBe('sapling')
    expect(addressRefusal('not an address')).toBe('unknown')
    expect(addressRefusal(U1)).toBeNull()
    // Transparent is the path's: the local bridge pays it as a warned public payment, the hosted
    // coordinator refuses any address without an Orchard receiver.
    expect(addressRefusal(T1, false)).toBeNull()
    expect(addressRefusal(T1, true)).toBe('transparent')
    const row = { label: '', value: '1', memo: '' }
    expect(rowIssue({ ...row, address: ZS })).toBe('payroll.cellSapling')
    expect(rowIssue({ ...row, address: 'not an address' })).toBe('payroll.issueUnknown')
  })

  it('a pasted Sapling address: Propose stays closed, and the field says why', async () => {
    mount()
    await fill(ZS)
    expect(screen.getByText(en('payment.toSapling'))).toBeTruthy()
    expect(document.querySelector('.rcb .hint')).toBeNull() // said once, by the field's refusal
    await proposerKnown()
    expect(propose().disabled).toBe(true)
    expect(propose().getAttribute('aria-describedby')).toContain('pay-to-refused')
  })

  it('on the local bridge a transparent address is paid as public, and the field says so', async () => {
    mount()
    await fill(T1)
    expect(screen.getByText(en('rec.publicWarn'))).toBeTruthy()
    expect(screen.queryByText(en('payment.toTransparent'))).toBeNull()
    // Propose also waits on the proposer, the vault and the open proposals the mount reads (#1210).
    await waitFor(() => expect(propose().disabled).toBe(false))
  })

  it('a saved payee whose address is no address: Propose stays closed', async () => {
    benefs.list = [{ id: 'b1', name: 'Old Bia', address: 'bia-old-address', memo: '' }]
    mount()
    const to = await screen.findByRole('combobox')
    fireEvent.focus(to)
    fireEvent.change(to, { target: { value: 'Old' } })
    fireEvent.click(await screen.findByText('Old Bia'))
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '0.01' } })
    expect(screen.getByText(en('payment.toUnknown'))).toBeTruthy()
    await proposerKnown()
    expect(propose().disabled).toBe(true)
    expect(propose().getAttribute('aria-describedby')).toContain('pay-to-refused')
  })

  it('a unified address with an amount the vault holds: Propose opens', async () => {
    mount()
    await fill(U1)
    expect(screen.queryByText(en('payment.toSapling'))).toBeNull()
    // Propose also waits on the vault and the open proposals the mount reads; wait for them, not a render.
    await waitFor(() => expect(propose().disabled).toBe(false))
  })
})
