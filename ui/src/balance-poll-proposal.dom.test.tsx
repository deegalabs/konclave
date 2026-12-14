// @vitest-environment jsdom
// the proposal page's balance poll and when it stops.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withStances } from './test-stances'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { RevealProvider } from './reveal'

const getProposalDetail = vi.hoisted(() => vi.fn())
const getProposals = vi.hoisted(() => vi.fn())
const getVault = vi.hoisted(() => vi.fn())
const getBalance = vi.hoisted(() => vi.fn())
const readBalance = vi.hoisted(() => vi.fn())
const readTransactions = vi.hoisted(() => vi.fn())
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), getProposalDetail, getProposals, getVault, getBalance, readBalance, readTransactions, IS_NET: false,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
vi.mock('./VaultSigner', () => ({ useVaultSigner: () => ({ open: () => {} }) }))
vi.mock('./toast', () => ({ useToast: () => ({ ok: () => {}, err: () => {}, warn: () => {}, info: () => {} }) }))
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  useFeeEstimate: () => ({ state: 'ready', estimate: () => 15000 }),
}))
const { default: Proposal } = await import('./screens/Proposal')

const ADDR = 'u1' + 'q'.repeat(76)
const mk = (state: string) => withStances({
  vault_id: 'v', proposer: 'Alice', is_public: false, approvals: ['Alice'], refusals: [], approvals_count: 1, created_at: 1759300000,
  id: 'p1', kind: 'payment', state, memo: 'Tip', to_address: ADDR, value_zat: 1234567, value_zec: '0.01234567',
  ...(state === 'sent' ? { txid: 'ab'.repeat(32) } : {}),
})
const bal = (zat: number) => ({ configured: true, spendable_zat: zat, total_zat: zat, chain_tip_height: 100 })
const mount = () => render(
  <MemoryRouter initialEntries={[{ pathname: '/proposal', state: { id: 'p1' } }]}><I18nProvider><RevealProvider initial={true}><Proposal /></RevealProvider></I18nProvider></MemoryRouter>,
)
const shortShown = () => /short/i.test(document.body.textContent ?? '')

describe('the proposal page polls the balance only while it matters', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    localStorage.setItem('konclave.locale', 'en')
    getVault.mockResolvedValue({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [{ name: 'Alice' }, { name: 'Bob' }, { name: 'Carol' }], group_pubkey: 'v', orchard_address: 'u1x' })
    readBalance.mockReset(); getBalance.mockReset()
    readBalance.mockResolvedValue(bal(1_000_000))
    getBalance.mockResolvedValue(bal(1_000_000))
    readTransactions.mockResolvedValue([])
  })
  afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers() })

  it('an open proposal: short at first, not short after funds arrive on a later poll', async () => {
    const p = mk('awaiting')
    getProposals.mockResolvedValue([p]); getProposalDetail.mockResolvedValue({ proposal: p, lines: [] })
    mount()
    await waitFor(() => expect(shortShown()).toBe(true))
    readBalance.mockResolvedValue(bal(900_000_000))
    await act(async () => { await vi.advanceTimersByTimeAsync(12_500) })
    await waitFor(() => expect(shortShown()).toBe(false))
  })

  it('reads the vault the page opened on, not a selection another tab switched to', async () => {
    const p = mk('awaiting')
    getProposals.mockResolvedValue([p]); getProposalDetail.mockResolvedValue({ proposal: p, lines: [] })
    localStorage.setItem('konclave.selectedVault', 'vPinned')
    mount()
    await waitFor(() => expect(readBalance).toHaveBeenCalled())
    localStorage.setItem('konclave.selectedVault', 'vOther')
    await act(async () => { await vi.advanceTimersByTimeAsync(12_500) })
    expect(readBalance.mock.calls.length).toBeGreaterThan(1)
    expect(readBalance.mock.calls.every(([id]) => id === 'vPinned')).toBe(true)
  })

  it('a terminal proposal reads the balance at most once and never polls it', async () => {
    const p = mk('rejected')
    getProposals.mockResolvedValue([p]); getProposalDetail.mockResolvedValue({ proposal: p, lines: [] })
    mount()
    await waitFor(() => expect(screen.getAllByText(/./).length).toBeGreaterThan(0))
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    const afterLoad = readBalance.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(afterLoad).toBeLessThanOrEqual(1)
    expect(readBalance.mock.calls.length).toBe(afterLoad)
  })

  it('a proposal that turns terminal on the screen stops the balance poll', async () => {
    const open = mk('awaiting')
    getProposals.mockResolvedValue([open]); getProposalDetail.mockResolvedValue({ proposal: open, lines: [] })
    mount()
    await waitFor(() => expect(readBalance).toHaveBeenCalled())
    getProposalDetail.mockResolvedValue({ proposal: mk('rejected'), lines: [] })
    await act(async () => { await vi.advanceTimersByTimeAsync(8_500) }) // the 8 s proposal poll sees it
    const atTerminal = readBalance.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(readBalance.mock.calls.length).toBe(atTerminal)
  })

  it('a locked vault (not readable) reads no balance at all', async () => {
    const p = mk('awaiting')
    getProposals.mockResolvedValue([p]); getProposalDetail.mockResolvedValue({ proposal: p, lines: [] })
    render(
      <MemoryRouter initialEntries={[{ pathname: '/proposal', state: { id: 'p1' } }]}><I18nProvider><RevealProvider initial={true}>
        <Routes><Route element={<Outlet context={{ locked: true, unlockNonce: 0 }} />}><Route path="/proposal" element={<Proposal />} /></Route></Routes>
      </RevealProvider></I18nProvider></MemoryRouter>,
    )
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000) })
    expect(readBalance).not.toHaveBeenCalled()
  })
})
