// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'

// #1234, one level up and with the real read underneath: the first members read never answers, the
// next one does. The vote screen has no forced refresh, so only the read's own deadline lets the poll
// and the focus handler ask again and find the name.
const VAULT = 'c'.repeat(64)
localStorage.setItem('konclave.coord.mode', 'custom')
localStorage.setItem('konclave.coord.url', 'https://coordinator.invalid')
localStorage.setItem('konclave.selectedVault', VAULT)
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))

let reads = 0
vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
  if (!String(url).includes('/api/vault/members')) return Promise.resolve(new Response('{}', { status: 404 }))
  reads++
  if (reads === 1) {
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    })
  }
  return Promise.resolve(new Response(JSON.stringify({ members: ['Ana', 'Bia'] }), { status: 200 }))
})

const { useProposer, ASK_EVERY_MS } = await import('./use-proposer')
const { setUnlockedShare, clearUnlockedShare } = await import('./session')
const { MEMBERS_READ_TIMEOUT_MS } = await import('./helper')
const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }

describe('a members read that never answers does not hold the vote screen (#1234)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    reads = 0
    const bundle = { kp: 'AA==', pubkeys: 'AA==', seat: 1, n: 2, t: 2 }
    setUnlockedShare(VAULT, {
      groupKey: new Uint8Array(32), address: '', roster: [], createdAt: 0,
      sealedShare: new TextEncoder().encode(JSON.stringify(bundle)),
    } as never)
  })
  afterEach(() => { cleanup(); clearUnlockedShare(VAULT); vi.useRealTimers() })

  it('the deadline costs at most one missed ask', () => {
    // The reason MEMBERS_READ_TIMEOUT_MS gives for its value; a longer deadline would hold the screen.
    expect(MEMBERS_READ_TIMEOUT_MS).toBeLessThan(2 * ASK_EVERY_MS)
  })

  it('asks again after the stalled read gives up, and shows the name', async () => {
    const { result } = renderHook(() => useProposer({ id: VAULT }, 'vote'))
    await tick(0)
    expect(reads).toBe(1)
    await tick(MEMBERS_READ_TIMEOUT_MS + ASK_EVERY_MS * 2)
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await tick(0)
    expect(reads).toBeGreaterThanOrEqual(2)
    expect(result.current.name).toBe('Ana')
  })
})
