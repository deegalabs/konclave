// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { en as dict } from './i18n/en'
const en = (k: string): string => dict[k] ?? k

// #660 on the local bridge: a device with no record of the vault holds no seat in it, so the vote
// screen offers no Approve or Refuse and says why, instead of voting as the first member listed.
localStorage.setItem('konclave.locale', 'en')
localStorage.setItem('konclave.selectedVault', 'X')
const h = vi.hoisted(() => ({ vote: vi.fn(async (..._a: unknown[]) => null) }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  voteProposal: h.vote,
  getVault: async () => ({ id: 'X', name: 'Treasury', threshold: 2, total: 2, member_list: [{ name: 'Ana', pubkey: 'a' }, { name: 'Bia', pubkey: 'b' }] }),
  getProposals: async () => [], getBalance: async () => null, readTransactions: async () => [],
  getProposalDetail: async () => ({ proposal: { id: 'p1', vault_id: 'X', proposer: 'Bia', is_public: false, approvals: ['Bia'], refusals: [], approvals_count: 1,
    stances: [{ seat: 2, name: 'Bia', stance: 'approved', counted: true }, { seat: 1, name: 'Ana', stance: 'none', counted: false }],
    state: 'awaiting', kind: 'payment', to_address: 'u1payee', value_zat: 5000, value_zec: '0.00005' }, lines: [] }),
}))
// No record of this vault on the device.
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
vi.mock('./VaultSigner', () => ({ useVaultSigner: () => ({ open: () => {} }) }))
const { IS_NET } = await import('./api')
const { I18nProvider } = await import('./i18n')
const { ToastProvider } = await import('./toast')
const { default: Proposal } = await import('./screens/Proposal')

const mount = () => render(<MemoryRouter initialEntries={[{ pathname: '/proposal', state: { id: 'p1' } }]}><I18nProvider><ToastProvider><Proposal /></ToastProvider></I18nProvider></MemoryRouter>)
afterEach(() => { cleanup() })

describe('a vote on the local bridge from a device with no record of the vault (#660)', () => {
  it('is the bridge', () => { expect(IS_NET).toBe(false) })
  it('offers no vote and says this device holds no seat here', async () => {
    mount()
    expect(await screen.findByText(en('payment.actingNoRecord'))).toBeTruthy()
    expect(screen.queryByRole('button', { name: new RegExp(en('proposal.approve'), 'i') })).toBeNull()
    expect(screen.queryByRole('button', { name: new RegExp(en('proposal.refuse'), 'i') })).toBeNull()
    expect(h.vote).not.toHaveBeenCalled()
  })
})
