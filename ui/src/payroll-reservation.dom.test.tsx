// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en as dict } from './i18n/en'
import { fmtZecExact } from './format'
import { mockFeeEstimate } from './fee-estimate-mock'
import { U1 } from './test-addresses'
const en = (k: string): string => dict[k] ?? k

/* #293: the Payroll screen read the raw spendable balance, so a second payroll against funds an open
 * proposal already holds validated and died at signing. fits-like-pay.test.ts pins the source (the
 * screen calls the shared rule); this mounts the screen in a browser and reads the result, because
 * a gate fed the raw balance again would leave every regex there green. */

const health = vi.hoisted(() => vi.fn())
const getBeneficiaries = vi.hoisted(() => vi.fn())
const getLedger = vi.hoisted(() => vi.fn())
const getVault = vi.hoisted(() => vi.fn())
const getProposals = vi.hoisted(() => vi.fn())
const readBalance = vi.hoisted(() => vi.fn())
const fee = vi.hoisted(() => ({ ready: true }))
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  // The real estimate needs the wasm, which jsdom does not load; this is the rule's figure (fee-estimate.test.ts).
  useFeeEstimate: () => (fee.ready ? { state: 'ready', estimate: (d: number) => mockFeeEstimate(d) } : { state: 'unavailable' }),
}))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), actingAs: async () => ({ ok: true, seat: 1, name: 'Alice' }), health, getBeneficiaries, getLedger, getVault, getProposals, readBalance, IS_NET: true,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
vi.mock('./toast', () => ({ useToast: () => ({ ok: () => {}, err: () => {}, warn: () => {}, info: () => {} }) }))

const { default: NewPayroll } = await import('./screens/NewPayroll')

const ADDR = U1[9]
const ONE_ZEC = 100_000_000
// An open proposal (awaiting) holding 0.9 of the vault's 1 ZEC.
const holding = {
  id: 'h', vault_id: 'v', kind: 'payment', state: 'awaiting', proposer: 'Alice', memo: 'Rent', is_public: false,
  approvals: ['Alice'], refusals: [], approvals_count: 1, value_zat: 90_000_000, value_zec: '0.9', to_address: ADDR, destinations: 1,
}

const mount = () => render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
const fillOneLine = async () => {
  const to = (await screen.findAllByRole('combobox'))[0]!
  fireEvent.change(to, { target: { value: ADDR } })
  fireEvent.change(screen.getAllByLabelText(en('payroll.colValue'))[0]!, { target: { value: '0.5' } })
}
const submit = () => screen.getByRole('button', { name: en('payroll.submitBtn') }) as HTMLButtonElement

// #1223: a closed button is asserted together with the reason it is described by, so the test
// cannot pass while the button is closed for another reason (an input still loading, say).
const describedBy = (el: Element) => (el.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean)
  .map((id) => document.getElementById(id)?.textContent ?? '').join(' ')

describe('a reservation disables the payroll button, in the browser (#293)', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('konclave.locale', 'en')
    health.mockResolvedValue(true)
    getBeneficiaries.mockResolvedValue([])
    getLedger.mockResolvedValue([])
    getVault.mockResolvedValue({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [{ name: 'Alice' }, { name: 'Bob' }, { name: 'Carol' }], group_pubkey: 'v', orchard_address: ADDR })
    readBalance.mockResolvedValue({ configured: true, total_zat: ONE_ZEC, spendable_zat: ONE_ZEC, total_zec: '1', spendable_zec: '1' })
  })
  afterEach(() => { cleanup(); localStorage.clear() })

  it('0.5 ZEC fits the raw balance but not what is free: the button is disabled and the block names the reservation', async () => {
    getProposals.mockResolvedValue([holding])
    mount()
    await fillOneLine()
    await waitFor(() => expect(submit().disabled).toBe(true))
    const block = document.getElementById('payroll-block')!
    expect(block.textContent).toContain('0.9')
    expect(block.textContent).toContain(en('money.blockReserved').slice(0, 24))
    expect(submit().getAttribute('aria-describedby')).toContain('payroll-block')
  })

  it('an unavailable fee estimate: the fee line says it is not known, never "+ - ZEC", and the button stays closed', async () => {
    getProposals.mockResolvedValue([])
    fee.ready = false
    try {
      mount()
      await fillOneLine()
      await screen.findByText(en('money.blockFeeUnknown'))
      expect(screen.getByText(en('money.feeNotKnown'))).toBeTruthy()
      expect(document.body.textContent).not.toContain('+ - ZEC')
      expect(submit().disabled).toBe(true)
      expect(describedBy(submit())).toContain(en('money.blockFeeUnknown'))
    } finally {
      fee.ready = true
    }
  })

  it('open proposals that could not be read block the button, like an unknown balance', async () => {
    getProposals.mockResolvedValue(null)
    mount()
    await fillOneLine()
    await screen.findByText(en('money.blockReservedUnknown'))
    expect(submit().disabled).toBe(true)
    expect(describedBy(submit())).toContain(en('money.blockReservedUnknown'))
  })

  it('the same line with nothing open proposes', async () => {
    getProposals.mockResolvedValue([])
    mount()
    await fillOneLine()
    await waitFor(() => expect(submit().disabled).toBe(false))
    expect(document.getElementById('payroll-block')!.textContent).toBe('')
  })

  // #1017: the "after" preview is the free funds less what THIS payroll costs, from the one addition
  // (`costZat`) for ITS line count. Five lines make the estimate differ from the one-line floor, so a
  // preview that estimated one destination would show a different figure.
  it('the balance-after preview subtracts the payroll\'s own cost for its line count', async () => {
    getProposals.mockResolvedValue([])
    mount()
    const lines = 5
    for (let i = 1; i < lines; i++) fireEvent.click(await screen.findByText(en('payroll.addRow')))
    const tos = await screen.findAllByRole('combobox')
    const values = screen.getAllByLabelText(en('payroll.colValue'))
    for (let i = 0; i < lines; i++) {
      fireEvent.change(tos[i]!, { target: { value: ADDR } })
      fireEvent.change(values[i]!, { target: { value: '0.01' } })
    }
    const estimate = (d: number) => mockFeeEstimate(d)
    const after = (ONE_ZEC - lines * 1_000_000 - estimate(lines)) / 1e8
    const oneLineFloor = (ONE_ZEC - lines * 1_000_000 - estimate(1)) / 1e8
    expect(estimate(lines)).not.toBe(estimate(1))
    const shown = () => screen.getByText(en('payroll.pvAfter')).parentElement!.textContent!
    await waitFor(() => expect(shown()).toContain(fmtZecExact(after)))
    expect(shown()).not.toContain(fmtZecExact(oneLineFloor))
  })
})
