// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'

// The signing panel and the proposal page read the spendable balance once. On the panel a short
// reading disables Sign, so funds that arrived later left it disabled until the panel was reopened;
// on the proposal page they kept showing as missing. Both now read through the one hook that polls.
const reads = vi.hoisted(() => ({ by: [] as (string | undefined)[], seq: [] as unknown[] }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  readBalance: async (id?: string) => {
    reads.by.push(id)
    return reads.seq[Math.min(reads.by.length - 1, reads.seq.length - 1)]
  },
}))
const { useVaultBalance } = await import('./useVaultBalance')
const { codeOf } = await import('./source-scan')
const bal = (zat: number) => ({ configured: true, total_zat: zat, total_zec: '', spendable_zat: zat, spendable_zec: '' })

describe('the balance hook names the vault, can be switched off, and keeps reading', () => {
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); reads.by = []; reads.seq = [] })
  afterEach(() => { cleanup(); vi.useRealTimers() })

  it('a short first reading is replaced by the next one, 12 s later, for the vault it was given', async () => {
    reads.seq = [bal(1_000), bal(500_000)]
    const { result } = renderHook(() => useVaultBalance({ vaultId: 'vSigner' }))
    await waitFor(() => expect(result.current.bal?.spendable_zat).toBe(1_000))
    await act(async () => { await vi.advanceTimersByTimeAsync(12_500) })
    await waitFor(() => expect(result.current.bal?.spendable_zat).toBe(500_000))
    expect(reads.by.every((id) => id === 'vSigner')).toBe(true)
  })

  it('reads nothing while switched off', async () => {
    reads.seq = [bal(1_000)]
    renderHook(() => useVaultBalance({ vaultId: 'vSigner', enabled: false }))
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(reads.by).toEqual([])
  })

  it('another vault starts from nothing, never from the last vault\'s figure', async () => {
    reads.seq = [bal(7_000), null]
    const { result, rerender } = renderHook(({ id }) => useVaultBalance({ vaultId: id }), { initialProps: { id: 'vA' } })
    await waitFor(() => expect(result.current.bal?.spendable_zat).toBe(7_000))
    rerender({ id: 'vB' })
    await waitFor(() => expect(reads.by).toContain('vB'))
    expect(result.current.bal).toBeNull()
  })

  it('switched off while a read is in flight, its late answer is not shown', async () => {
    let release: (v: unknown) => void = () => {}
    reads.seq = [new Promise((r) => { release = r })]
    const { result, rerender } = renderHook(({ on }) => useVaultBalance({ vaultId: 'vA', enabled: on }), { initialProps: { on: true } })
    rerender({ on: false })
    await act(async () => { release(bal(3_000)) })
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    expect(result.current.bal).toBeNull()
  })

  it('a late answer for the vault left does not replace the new vault\'s figure', async () => {
    let releaseA: (v: unknown) => void = () => {}
    let releaseB: (v: unknown) => void = () => {}
    reads.seq = [new Promise((r) => { releaseA = r }), new Promise((r) => { releaseB = r })]
    const { result, rerender } = renderHook(({ id }) => useVaultBalance({ vaultId: id }), { initialProps: { id: 'vA' } })
    rerender({ id: 'vB' })
    expect(reads.by).toEqual(['vA', 'vB'])
    await act(async () => { releaseB(bal(5_000)) })
    await waitFor(() => expect(result.current.bal?.spendable_zat).toBe(5_000))
    await act(async () => { releaseA(bal(9_000)) })
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    expect(result.current.bal?.spendable_zat).toBe(5_000)
  })

  it('switched off and on while a read is in flight, it joins that read and starts no second one', async () => {
    let release: (v: unknown) => void = () => {}
    reads.seq = [new Promise((r) => { release = r })]
    const { result, rerender } = renderHook(({ on }) => useVaultBalance({ vaultId: 'vA', enabled: on }), { initialProps: { on: true } })
    expect(reads.by).toEqual(['vA'])
    rerender({ on: false })
    rerender({ on: true })
    expect(reads.by).toEqual(['vA'])
    await act(async () => { release(bal(3_000)) })
    await waitFor(() => expect(result.current.bal?.spendable_zat).toBe(3_000))
  })

  it('the signing panel and the proposal page read the spendable figure through it', () => {
    const panel = codeOf('./screens/SigningPanel.tsx')
    expect(panel).toContain('useVaultBalance({ vaultId: vault?.id, enabled: !!active && !!vault && !started && !result })')
    expect(panel).not.toContain('getBalance(')
    const page = codeOf('./screens/Proposal.tsx')
    expect(page).toContain('useVaultBalance({ vaultId: pinned ?? undefined, enabled: readable && !terminal })')
    expect(page).not.toContain('setSpendableZat')
  })
})
