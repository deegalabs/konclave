// @vitest-environment jsdom
// the signing panel's Sign follows the polled balance.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const PAY = 'u1wzd0dt6javuc5cm874tu8p9udwfhz9a6kxfhm25lwypzkx0mt34s4e58a7vepe2m2yhm7ve7z3mqhpmuv4d92hrwrmzp5pjpygh7jnl7'
const st = vi.hoisted(() => ({
  active: true,
  phase: 'idle',
  restored: null as unknown,
  vaultId: 'vSigner1',
  reads: [] as (string | undefined)[],
  answer: (_id?: string): unknown => null,
  vaults: {} as Record<string, unknown>,
}))
// A stable vault object per id, as the real signer keeps it in state (a fresh literal per render
// re-runs every effect keyed on it and fakes a poll).
const ACTIVE = { id: 'p1', kind: 'payment', to_address: 'u1wzd0dt6javuc5cm874tu8p9udwfhz9a6kxfhm25lwypzkx0mt34s4e58a7vepe2m2yhm7ve7z3mqhpmuv4d92hrwrmzp5pjpygh7jnl7', value_zec: '1', state: 'ready' }
const vaultOf = (id: string) => (st.vaults[id] ??= { id, group_pubkey: 'gp', member_list: [{ name: 'Ana' }, { name: 'Bia' }] })
vi.mock('./VaultSigner', () => ({
  useVaultSigner: () => ({
    bg: { ready: true, phase: st.phase, error: '', what: null, seatCount: 2, armedSeats: [], iSend: false, peerFailure: null, clearPeerFailure: () => {}, signature: null, wouldComplete: () => false, sendingNamed: () => false, completed: () => null },
    vault: vaultOf(st.vaultId),
    threshold: 2, myName: 'Ana',
    active: st.active ? ACTIVE : null,
    open: () => {}, close: () => {}, reseat: () => {}, armed: false,
    unarmActive: async () => {}, armActive: async () => {}, armedUntil: null,
    isOurReceiver: () => false, signedBefore: null,
    plan: { kind: 'payment', totalZat: 100_000_000, lines: [{ address: PAY, amountZat: 100_000_000, memo: '', isPublic: false }] }, planFailed: false,
  }),
}))
vi.mock('./send-outcome', async (orig) => {
  const m = await orig<typeof import('./send-outcome')>()
  return { ...m, OutcomeBook: class extends m.OutcomeBook { restore(id: string) { return (st.restored ?? super.restore(id)) as ReturnType<InstanceType<typeof m.OutcomeBook>['restore']> } } }
})
vi.mock('./fee-estimate', async (orig) => ({ ...(await orig<typeof import('./fee-estimate')>()), useFeeEstimate: () => ({ state: 'ready', estimate: () => 10_000 }) }))
vi.mock('./session', async (orig) => ({ ...(await orig<typeof import('./session')>()), getUnlockedShare: () => ({ myName: 'Ana' }), unlockedHere: () => true }))
vi.mock('./toast', () => ({ useToast: () => ({ show: () => {}, ok: () => {}, err: () => {}, warn: () => {} }) }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  readBalance: async (id?: string) => { st.reads.push(id); return st.answer(id) },
  getBalance: async (id?: string) => { st.reads.push(id); const a = st.answer(id); return a === 'busy' ? null : a },
  getProposalDetail: async () => null, listProposals: async () => [],
}))

const { I18nProvider } = await import('./i18n')
const { default: SigningPanel } = await import('./screens/SigningPanel')
const tree = () => <MemoryRouter><I18nProvider><SigningPanel /></I18nProvider></MemoryRouter>
const bal = (zat: number) => ({ configured: true, total_zat: zat, total_zec: '', spendable_zat: zat, spendable_zec: '' })
const signBtn = () => screen.getByRole('button', { name: /Sign with my share|Sign and send/ }) as HTMLButtonElement

describe('Sign follows the polled balance', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    localStorage.setItem('konclave.locale', 'en')
    st.active = true; st.phase = 'idle'; st.restored = null; st.vaultId = 'vSigner1'; st.reads = []; st.answer = () => bal(1_000)
  })
  afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers() })

  it('Sign is disabled while short and enabled after funds arrive on a later poll', async () => {
    render(tree())
    await waitFor(() => expect(screen.getByText(/ZEC short of paying this/)).toBeTruthy())
    expect(signBtn().disabled).toBe(true)
    st.answer = () => bal(200_000_000)
    await act(async () => { await vi.advanceTimersByTimeAsync(12_500) })
    await waitFor(() => expect(signBtn().disabled).toBe(false))
    expect(st.reads.every((id) => id === 'vSigner1')).toBe(true)
  })

  it('a closed panel reads nothing, and closing stops the poll', async () => {
    st.active = false
    const { rerender } = render(tree())
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(st.reads).toEqual([])
    st.active = true
    rerender(tree())
    await waitFor(() => expect(st.reads.length).toBe(1))
    st.active = false
    rerender(tree())
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000) })
    expect(st.reads.length).toBe(1)
  })

  it('once signing starts the figure decides nothing, so the poll stops', async () => {
    const { rerender } = render(tree())
    await waitFor(() => expect(st.reads.length).toBe(1))
    st.phase = 'round1'
    rerender(tree())
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000) })
    expect(st.reads.length).toBe(1)
  })

  it('a payment whose send already came to an outcome polls nothing more', async () => {
    st.restored = { txid: 'ab'.repeat(32) }
    render(tree())
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000) })
    expect(st.reads.length).toBeLessThanOrEqual(1)
  })

  it('a hidden tab polls nothing', async () => {
    render(tree())
    await waitFor(() => expect(st.reads.length).toBe(1))
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000) })
    expect(st.reads.length).toBe(1)
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
  })

  it('a failed or unconfigured read keeps the last figure (Sign stays disabled while short)', async () => {
    render(tree())
    await waitFor(() => expect(signBtn().disabled).toBe(true))
    st.answer = () => null
    await act(async () => { await vi.advanceTimersByTimeAsync(12_500) })
    expect(screen.getByText(/ZEC short of paying this/)).toBeTruthy()
    st.answer = () => ({ configured: false })
    await act(async () => { await vi.advanceTimersByTimeAsync(12_500) })
    expect(screen.getByText(/ZEC short of paying this/)).toBeTruthy()
    expect(signBtn().disabled).toBe(true)
  })

  it('a vault switch never shows the other vault\'s figure, even from a late answer', async () => {
    // vault A answers late with plenty; vault B is short. After the switch, B's shortfall must hold.
    let releaseA: (v: unknown) => void = () => {}
    st.answer = (id) => id === 'vA' ? new Promise((r) => { releaseA = r }) : bal(1_000)
    st.vaultId = 'vA'
    const { rerender } = render(tree())
    await waitFor(() => expect(st.reads).toContain('vA'))
    st.vaultId = 'vB'
    rerender(tree())
    await waitFor(() => expect(screen.getByText(/ZEC short of paying this/)).toBeTruthy())
    await act(async () => { releaseA(bal(900_000_000)); await Promise.resolve() })
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(screen.getByText(/ZEC short of paying this/)).toBeTruthy()
    expect(signBtn().disabled).toBe(true)
  })
})
