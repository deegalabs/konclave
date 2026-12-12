// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { en as dict } from './i18n/en'
const en = (k: string): string => dict[k] ?? k

// #660. The vote read this device's stored `myName`. A rename on another device leaves that name old,
// the coordinator refuses a vote under a name that is not the seat's, and the member was told to use
// the device that holds their seat, while holding it. The vote now names the unlocked seat as the
// coordinator lists it, the same reader a proposal uses (#591).
localStorage.setItem('konclave.coord.mode', 'custom')
localStorage.setItem('konclave.coord.url', 'https://coordinator.invalid')
localStorage.setItem('konclave.locale', 'en')
const h = vi.hoisted(() => ({ vote: vi.fn(async (..._a: unknown[]) => null), served: ['Ana Paula', 'Bia'] as string[] | null, seat1: 'Ana Paula' }))
vi.mock('./helper', async (orig) => ({ ...(await orig<typeof import('./helper')>()), voteProposal: h.vote, listMembers: async () => h.served }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  getVault: async () => ({ id: 'X', name: 'Treasury', threshold: 2, total: 2, member_list: [{ name: h.seat1, pubkey: 'a' }, { name: 'Bia', pubkey: 'b' }] }),
  getProposals: async () => [], getBalance: async () => null, readTransactions: async () => [],
  getProposalDetail: async () => ({ proposal: { id: 'p1', vault_id: 'X', proposer: 'Bia', is_public: false, approvals: ['Bia'], refusals: [], approvals_count: 1,
    stances: [{ seat: 2, name: 'Bia', stance: 'approved', counted: true }, { seat: 1, name: h.seat1, stance: 'none', counted: false }],
    state: 'awaiting', kind: 'payment', to_address: 'u1payee', value_zat: 5000, value_zec: '0.00005' }, lines: [] }),
}))
// The record this device keeps still says 'Ana': the rename happened elsewhere.
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()),
  listVaults: async () => [{ id: 'X', name: 'Treasury', governance: 'open', myName: 'Ana', groupKey: 'x'.repeat(64), roster: ['Ana', 'Bia'], secured: false }] }))
vi.mock('./VaultSigner', () => ({ useVaultSigner: () => ({ open: () => {} }) }))
const { I18nProvider } = await import('./i18n')
const { ToastProvider } = await import('./toast')
const { default: Proposal } = await import('./screens/Proposal')
const { setUnlockedShare, clearUnlockedShare } = await import('./session')

const unlockSeat1 = () => setUnlockedShare('X', { groupKey: new Uint8Array(32), address: '', roster: [], myName: 'Ana', createdAt: 0,
  sealedShare: new TextEncoder().encode(JSON.stringify({ kp: 'AA==', pubkeys: 'AA==', seat: 1, n: 2, t: 2 })) } as never)
const mount = () => render(<MemoryRouter initialEntries={[{ pathname: '/proposal', state: { id: 'p1' } }]}><I18nProvider><ToastProvider><Proposal /></ToastProvider></I18nProvider></MemoryRouter>)

beforeEach(() => { localStorage.setItem('konclave.selectedVault', 'X'); h.vote.mockClear(); h.served = ['Ana Paula', 'Bia']; h.seat1 = 'Ana Paula' })
afterEach(() => { cleanup(); clearUnlockedShare('X') })

describe('a vote after a rename on another device (#660)', () => {
  it('goes out under the seat\'s served name, not the stored old one', async () => {
    unlockSeat1()
    mount()
    const approve = await screen.findByRole('button', { name: new RegExp(en('proposal.approve'), 'i') })
    await act(async () => { fireEvent.click(approve) })
    expect(h.vote).toHaveBeenCalledTimes(1)
    expect(h.vote.mock.calls[0]![2]).toBe('Ana Paula')
  })

  it('a locked device offers no vote and says to unlock, rather than sending the stored name', async () => {
    mount()
    expect(await screen.findByText(en('payment.actingLocked'))).toBeTruthy()
    expect(screen.queryByRole('button', { name: new RegExp(en('proposal.approve'), 'i') })).toBeNull()
    expect(h.vote).not.toHaveBeenCalled()
  })

  // No rename: the stored name is still the seat's and still pending, which is the case the stored
  // name used to open a vote for on a locked device. It no longer does: the seat that signs decides.
  it('a locked device whose stored name is still current offers no vote either', async () => {
    h.served = ['Ana', 'Bia']; h.seat1 = 'Ana'
    mount()
    expect(await screen.findByText(en('payment.actingLocked'))).toBeTruthy()
    expect(screen.queryByRole('button', { name: new RegExp(en('proposal.approve'), 'i') })).toBeNull()
    expect(h.vote).not.toHaveBeenCalled()
  })
})
