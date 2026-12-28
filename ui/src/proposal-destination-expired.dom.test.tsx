// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withStances } from './test-stances'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en as dict } from './i18n/en'
import { forgetPlansForTests } from './approved-payment'
import { U1 } from './test-addresses'
const en = (k: string): string => dict[k] ?? k

// #1053: the proposal screen words the coordinator's refusal of an expired address with a line only
// when the proposal has that line: a payroll's lines, read from its plan, and none for a payment.

const getProposalDetail = vi.hoisted(() => vi.fn())
const getProposals = vi.hoisted(() => vi.fn())
const getVault = vi.hoisted(() => vi.fn())
const getBalance = vi.hoisted(() => vi.fn())
const readTransactions = vi.hoisted(() => vi.fn())
const sendProposal = vi.hoisted(() => vi.fn())
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), getProposalDetail, getProposals, getVault, getBalance, readTransactions, sendProposal, IS_NET: false,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
vi.mock('./VaultSigner', () => ({ useVaultSigner: () => ({ open: () => {} }) }))
vi.mock('./toast', () => ({ useToast: () => ({ ok: () => {}, err: () => {}, warn: () => {}, info: () => {} }) }))

const { default: Proposal } = await import('./screens/Proposal')

const base = withStances({ vault_id: 'v', proposer: 'Alice', is_public: false, approvals: ['Alice', 'Bob'], refusals: [], approvals_count: 2, state: 'ready', created_at: 1759300000, memo: null })
const payment = withStances({ ...base, id: 'p1', kind: 'payment', to_address: U1[0], value_zat: 1000, value_zec: '0.00001' })
const payroll = withStances({ ...base, id: 'p2', kind: 'payroll', to_address: '', value_zat: 300, value_zec: '0.000003' })
const payrollLines = [
  { label: 'Ana', address: U1[1], value_zat: 100, memo: null, is_public: false },
  { label: 'Bia', address: U1[2], value_zat: 200, memo: null, is_public: false },
]

const mount = (id: string) => render(
  <MemoryRouter initialEntries={[{ pathname: '/proposal', state: { id } }]}><I18nProvider><Proposal /></I18nProvider></MemoryRouter>,
)
const refuseLine = (line: number) => sendProposal.mockReset().mockResolvedValue({ ok: false, error: 'destination_expired', detail: `the address on line ${line} has expired`, expired: { expiry: 'expired', line } })
const validate = async () => {
  fireEvent.click(await screen.findByRole('button', { name: en('proposal.validateBtn') }))
  await waitFor(() => expect(sendProposal).toHaveBeenCalled())
}

describe('proposal: an expired address names only a line the proposal has (#1053)', () => {
  beforeEach(() => {
    localStorage.setItem('konclave.locale', 'en')
    forgetPlansForTests()
    getVault.mockResolvedValue({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [{ name: 'Alice' }, { name: 'Bob' }, { name: 'Carol' }], group_pubkey: 'v', orchard_address: 'u1x' })
    getBalance.mockResolvedValue({ configured: true, spendable_zat: 500000000, total_zat: 500000000, chain_tip_height: 3500120 })
    readTransactions.mockResolvedValue([])
    getProposals.mockResolvedValue([payment, payroll])
    getProposalDetail.mockImplementation(async (id: string) => (id === 'p1' ? { proposal: payment, lines: [] } : { proposal: payroll, lines: payrollLines }))
  })
  afterEach(() => { cleanup(); localStorage.clear() })

  it('a payment: an answer naming line 1 is worded without a line', async () => {
    refuseLine(1)
    mount('p1')
    await validate()
    expect(await screen.findByText(en('error.destinationExpired'))).toBeTruthy()
    expect(screen.queryByText(en('error.destinationExpiredLine').replace('{n}', '1'))).toBeNull()
  })

  it('a payroll of two lines: line 2 is named', async () => {
    refuseLine(2)
    mount('p2')
    await validate()
    expect(await screen.findByText(en('error.destinationExpiredLine').replace('{n}', '2'))).toBeTruthy()
  })

  it('a payroll of two lines: line 3 is not named', async () => {
    refuseLine(3)
    mount('p2')
    await validate()
    expect(await screen.findByText(en('error.destinationExpired'))).toBeTruthy()
    expect(screen.queryByText(en('error.destinationExpiredLine').replace('{n}', '3'))).toBeNull()
  })
})
