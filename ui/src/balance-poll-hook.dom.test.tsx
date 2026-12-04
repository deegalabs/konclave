// @vitest-environment jsdom
// useVaultBalance edge cases.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'

const st = vi.hoisted(() => ({ calls: [] as (string | undefined)[], answer: (_id?: string): unknown => null, }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  readBalance: async (id?: string) => {
    st.calls.push(id); return st.answer(id)
  },
}))
const { useVaultBalance } = await import('./useVaultBalance')
const { WALLET_BUSY } = await import('./helper')
const bal = (zat: number) => ({ configured: true, total_zat: zat, total_zec: '', spendable_zat: zat, spendable_zec: '' })

describe('useVaultBalance edges', () => {
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); st.calls = []; st.answer = () => bal(5_000) })
  afterEach(() => { cleanup(); vi.useRealTimers() })

  it('a busy read keeps the figure and says busy; a failed one keeps it and clears busy; unconfigured keeps it', async () => {
    const { result } = renderHook(() => useVaultBalance({ vaultId: 'v1' }))
    await waitFor(() => expect(result.current.bal?.spendable_zat).toBe(5_000))
    st.answer = () => WALLET_BUSY
    await act(async () => { await vi.advanceTimersByTimeAsync(12_500) })
    expect(result.current).toEqual({ bal: expect.objectContaining({ spendable_zat: 5_000 }), busy: true })
    st.answer = () => null
    await act(async () => { await vi.advanceTimersByTimeAsync(12_500) })
    expect(result.current).toEqual({ bal: expect.objectContaining({ spendable_zat: 5_000 }), busy: false })
    st.answer = () => ({ configured: false })
    await act(async () => { await vi.advanceTimersByTimeAsync(12_500) })
    expect(result.current.bal?.spendable_zat).toBe(5_000)
  })

  it('switching enabled off stops the poll', async () => {
    const { rerender } = renderHook(({ on }) => useVaultBalance({ vaultId: 'v1', enabled: on }), { initialProps: { on: true } })
    await waitFor(() => expect(st.calls.length).toBe(1))
    rerender({ on: false })
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000) })
    expect(st.calls.length).toBe(1)
  })

  it('a late answer about the vault the screen has left is dropped', async () => {
    let releaseA: (v: unknown) => void = () => {}
    st.answer = (id) => (id === 'vA' ? new Promise((r) => { releaseA = r }) : bal(1_000))
    const { result, rerender } = renderHook(({ id }) => useVaultBalance({ vaultId: id }), { initialProps: { id: 'vA' } })
    await waitFor(() => expect(st.calls).toContain('vA'))
    rerender({ id: 'vB' })
    await waitFor(() => expect(result.current.bal?.spendable_zat).toBe(1_000))
    await act(async () => { releaseA(bal(9_000)); await vi.advanceTimersByTimeAsync(10) })
    expect(result.current.bal?.spendable_zat).toBe(1_000)
  })

  it('the first render after a switch shows nothing, never the old vault\'s figure', async () => {
    const seen: Array<[string, number | undefined]> = []
    const { result, rerender } = renderHook(({ id }) => { const v = useVaultBalance({ vaultId: id }); seen.push([id, v.bal?.spendable_zat]); return v }, { initialProps: { id: 'vA' } })
    await waitFor(() => expect(result.current.bal?.spendable_zat).toBe(5_000))
    st.answer = () => new Promise(() => {})
    rerender({ id: 'vB' })
    const onB = seen.filter(([id]) => id === 'vB')
    expect(onB.length).toBeGreaterThan(0)
    expect(onB.every(([, zat]) => zat === undefined)).toBe(true)
  })

  it('a hidden tab: the poll reads nothing (the mount read is the caller\'s)', async () => {
    renderHook(() => useVaultBalance({ vaultId: 'v1' }))
    await waitFor(() => expect(st.calls.length).toBe(1))
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000) })
    expect(st.calls.length).toBe(1)
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
  })
})
