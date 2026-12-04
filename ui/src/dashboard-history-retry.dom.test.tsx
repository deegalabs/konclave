// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom'
import { en as dict } from './i18n/en'
import type { Proposal } from './api'

// The Dashboard read the vault's transactions once per change of the pending balance or of "any
// payment went out", and never again: a read that came back busy (a send holds the wallet), failed,
// or listed the payment before its block left the row on "sent · awaiting a block" until a reload.
// It now reads the history through the shared reader, on its own poll, while a shown payment is
// waiting for its block.
localStorage.setItem('konclave.locale', 'en')
const T = 'f'.repeat(64)
const H = 3_500_100
const reads = vi.hoisted(() => ({ txs: [] as unknown[], calls: 0 }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  getVault: async () => ({ id: 'v', name: 'Vault', threshold: 2, total: 2, member_list: [], locked: false }),
  getProposals: async () => [],
  getLedger: async () => [sent],
  readBalance: async () => ({ configured: true, total_zat: 1_000_000, total_zec: '0.01', spendable_zat: 1_000_000, spendable_zec: '0.01' }),
  // Each read answers the next scripted value; the last one repeats.
  readTransactions: async () => reads.txs[Math.min(reads.calls++, reads.txs.length - 1)],
  getSelectedVault: () => 'v',
  isVaultUnlocked: () => true,
}))
vi.mock('./VaultSigner', () => ({ useVaultSigner: () => ({ open: vi.fn() }) }))
vi.mock('./seat-registration', async (orig) => ({
  ...(await orig<typeof import('./seat-registration')>()),
  useSeatRefusal: () => null,
  useSeatRefusalCode: () => undefined,
}))
const { default: Dashboard } = await import('./screens/Dashboard')
const { I18nProvider } = await import('./i18n')
const { RevealProvider } = await import('./reveal')
const { WALLET_BUSY } = await import('./helper')

const now = Math.floor(Date.now() / 1000)
const sent: Proposal = {
  id: 'p1', vault_id: 'v', kind: 'payment', state: 'sent', proposer: 'Ana', value_zat: 10_000, value_zec: '0.0001',
  is_public: false, approvals: [], refusals: [], approvals_count: 0, stances: [], created_at: now,
  expiry_unix: now + 3600, destinations: 1, txid: T,
} as Proposal

const OutletWith = () => <Outlet context={{ locked: false, unlockNonce: 0, live: true }} />
function show() {
  return render(
    <MemoryRouter>
      <I18nProvider><RevealProvider initial>
        <Routes>
          <Route element={<OutletWith />}><Route index element={<Dashboard />} /></Route>
        </Routes>
      </RevealProvider></I18nProvider>
    </MemoryRouter>,
  )
}
const mined = [{ txid: T, mined_height: H }]
const confirmedChip = dict['dashboard.confirmedAt']!.replace('{height}', String(H))
const waitingChip = dict['dashboard.broadcast']!

describe('the Dashboard reads the history again until a sent payment has its block', () => {
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); reads.calls = 0 })
  afterEach(() => { cleanup(); vi.useRealTimers() })

  it('a busy first read (a send holds the wallet) is read again on the poll', async () => {
    reads.txs = [WALLET_BUSY, mined]
    show()
    await waitFor(() => expect(document.body.textContent).toContain(waitingChip))
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000) })
    await waitFor(() => expect(document.body.textContent).toContain(confirmedChip))
    expect(reads.calls).toBeGreaterThanOrEqual(2)
  })

  it('a first read that lists the payment before its block is read again on the poll', async () => {
    reads.txs = [[{ txid: T, mined_height: null }], mined]
    show()
    await waitFor(() => expect(reads.calls).toBe(1))
    expect(document.body.textContent).toContain(waitingChip)
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000) })
    await waitFor(() => expect(document.body.textContent).toContain(confirmedChip))
  })

  it('a failed first read is retried after 3 s, before the poll', async () => {
    reads.txs = [null, mined]
    show()
    await waitFor(() => expect(reads.calls).toBe(1))
    await act(async () => { await vi.advanceTimersByTimeAsync(3_500) })
    await waitFor(() => expect(document.body.textContent).toContain(confirmedChip))
  })

  it('stops asking once every shown payment has its block', async () => {
    reads.txs = [mined]
    show()
    await waitFor(() => expect(document.body.textContent).toContain(confirmedChip))
    const after = reads.calls
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000) })
    expect(reads.calls).toBe(after)
  })
})
