// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { ToastProvider } from './toast'
import { en as dict } from './i18n/en'
import { mockFeeEstimate } from './fee-estimate-mock'
import { U1 as U1_VECTORS } from './test-addresses'
const en = (k: string): string => dict[k] ?? k

// #1053: a payment has no lines, so the coordinator's refusal of an expired address is worded
// without one, whatever line the answer carries.
const U1 = U1_VECTORS[0]
const createProposal = vi.hoisted(() => vi.fn())
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  // The real estimate needs the wasm, which jsdom does not load; this is the rule's figure (fee-estimate.test.ts).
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
  createProposal,
}))
vi.mock('./useVaultBalance', async (orig) => ({
  ...(await orig<typeof import('./useVaultBalance')>()),
  useVaultBalance: () => ({ bal: { total_zat: 100_000_000, spendable_zat: 100_000_000 }, busy: false }),
}))
const { default: NewPayment } = await import('./screens/NewPayment')

const mount = () => render(<MemoryRouter><I18nProvider><ToastProvider><NewPayment /></ToastProvider></I18nProvider></MemoryRouter>)
const propose = () => screen.getByRole('button', { name: en('payment.proposeBtn') }) as HTMLButtonElement
const fill = async (addr: string) => {
  const to = await screen.findByRole('combobox')
  fireEvent.change(to, { target: { value: addr } })
  fireEvent.click(screen.getByRole('option')) // pick the pasted row: the list closes, as a member's does
  fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '0.01' } })
}

describe('payment: an expired address is refused without naming a line (#1053)', () => {
  beforeEach(() => { localStorage.setItem('konclave.locale', 'en') })
  afterEach(() => cleanup())

  it('an answer naming line 1 is worded as the payment, not as a line', async () => {
    createProposal.mockReset().mockResolvedValue({ ok: false, error: 'destination_expired', detail: 'the address on line 1 has expired', expired: { expiry: 'expired', line: 1 } })
    mount()
    await fill(U1)
    await waitFor(() => expect(propose().disabled).toBe(false))
    fireEvent.click(propose())
    await waitFor(() => expect(createProposal).toHaveBeenCalled())
    expect(await screen.findAllByText(en('error.destinationExpired'))).not.toHaveLength(0)
    expect(screen.queryByText(en('error.destinationExpiredLine').replace('{n}', '1'))).toBeNull()
  })
})
