// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'

// The Dashboard turns its history reader off and on as its question changes (a pending balance, a
// payment waiting for its block). Each turn-on makes a new reader, and the reader's one-at-a-time
// rule lives inside it, so a restart with a read in flight used to open a second read: the stacking
// the 2026-08-27 incident was made of. The new reader now joins the read in flight.
const st = vi.hoisted(() => ({ calls: 0, pending: [] as { res: (v: unknown) => void; rej: (e: unknown) => void }[] }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  readTransactions: () => { st.calls++; return new Promise((res, rej) => st.pending.push({ res, rej })) },
}))
const { useVaultHistory } = await import('./useVaultHistory')
const A = [{ txid: 'a'.repeat(64), mined_height: 10 }]

describe('useVaultHistory joins a read in flight, and lets it go when it settles', () => {
  beforeEach(() => { vi.useFakeTimers(); st.calls = 0; st.pending = [] })
  afterEach(() => { cleanup(); vi.useRealTimers() })

  it('makes one read, and the new reader gets its answer', async () => {
    const onResult = vi.fn()
    const h = renderHook(({ on }) => useVaultHistory({ enabled: () => on, intervalMs: 15_000, onResult }),
      { initialProps: { on: true } })
    expect(st.calls).toBe(1)
    h.rerender({ on: false })
    h.rerender({ on: true })
    expect(st.calls).toBe(1)
    await act(async () => { st.pending[0]!.res(A); await Promise.resolve(); await Promise.resolve() })
    expect(h.result.current).toEqual(A)
    expect(onResult).toHaveBeenCalledTimes(1)
    expect(onResult).toHaveBeenCalledWith(A)
  })

  // The join is released when the read settles, answered or not; held, every tick got the old answer
  // and a payment stayed on "awaiting a block" until a reload, the defect this branch fixes.
  const settleThenTick = async (settle: (p: (typeof st.pending)[number]) => void) => {
    renderHook(() => useVaultHistory({ enabled: () => true, intervalMs: 15_000 }))
    await act(async () => { settle(st.pending[0]!); await Promise.resolve(); await Promise.resolve() })
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(st.calls).toBe(2)
  }
  it('reads again on the next tick after an answer', () => settleThenTick((p) => p.res(A)))
  it('reads again on the next tick after a rejection', () => settleThenTick((p) => p.rej(new Error('down'))))
})
