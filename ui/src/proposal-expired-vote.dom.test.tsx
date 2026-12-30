// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { en as dict } from './i18n/en'
const en = (k: string): string => dict[k] ?? k

// An awaiting payment past its deadline on this device is worded as expired everywhere, and the
// screen offers no vote on it: the stamp, the closing box and the buttons say one thing.
localStorage.setItem('konclave.locale', 'en')
localStorage.setItem('konclave.selectedVault', 'X')
const h = vi.hoisted(() => ({ vote: vi.fn(async (..._a: unknown[]) => null), planReadable: true }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  voteProposal: h.vote,
  getVault: async () => ({ id: 'X', name: 'Treasury', threshold: 2, total: 2, member_list: [{ name: 'Ana', pubkey: 'a' }, { name: 'Bia', pubkey: 'b' }] }),
  getProposals: async () => [], getBalance: async () => null, readTransactions: async () => [],
  getProposalDetail: async () => ({ proposal: { id: 'p1', vault_id: 'X', proposer: 'Bia', is_public: false, approvals: ['Bia'], refusals: [], approvals_count: 1,
    stances: [{ seat: 2, name: 'Bia', stance: 'approved', counted: true }, { seat: 1, name: 'Ana', stance: 'none', counted: false }],
    state: 'awaiting', expiry_unix: Math.floor(Date.now() / 1000) - 3600, kind: 'payment', to_address: h.planReadable ? 'u1payee' : null, value_zat: h.planReadable ? 5000 : 0, value_zec: '0.00005' }, lines: [] }),
}))
// This device holds Ana's seat.
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [{ id: 'X', myName: 'Ana' }] }))
vi.mock('./VaultSigner', () => ({ useVaultSigner: () => ({ open: () => {} }) }))
const { I18nProvider } = await import('./i18n')
const { ToastProvider } = await import('./toast')
const { default: Proposal } = await import('./screens/Proposal')

afterEach(() => { cleanup(); h.planReadable = true })

describe('an awaiting payment past its deadline', () => {
  it('says expired in the stamp and the closing box, and offers no Approve or Refuse', async () => {
    render(<MemoryRouter initialEntries={[{ pathname: '/proposal', state: { id: 'p1' } }]}><I18nProvider><ToastProvider><Proposal /></ToastProvider></I18nProvider></MemoryRouter>)
    await screen.findByText(/passed without reaching quorum/)
    expect(document.querySelector('.stamp')!.textContent).toBe(en('stamp.expired'))
    expect(screen.queryByRole('button', { name: new RegExp(en('proposal.approve'), 'i') })).toBeNull()
    expect(screen.queryByRole('button', { name: new RegExp(en('proposal.refuse'), 'i') })).toBeNull()
    expect(document.querySelector('.st.on')).toBeNull()
    expect(h.vote).not.toHaveBeenCalled()
  })

  it('a payment past its deadline whose plan cannot be read offers no Refuse and no Approve', async () => {
    h.planReadable = false
    render(<MemoryRouter initialEntries={[{ pathname: '/proposal', state: { id: 'p1' } }]}><I18nProvider><ToastProvider><Proposal /></ToastProvider></I18nProvider></MemoryRouter>)
    await waitFor(() => expect(document.querySelector('.stamp')!.textContent).toBe(en('stamp.expired')))
    await act(async () => { await new Promise((r) => setTimeout(r, 100)) })
    expect(screen.queryByRole('button', { name: new RegExp(en('proposal.refuse'), 'i') })).toBeNull()
    expect(screen.queryByRole('button', { name: new RegExp(en('proposal.approve'), 'i') })).toBeNull()
    expect(h.vote).not.toHaveBeenCalled()
  })
})
