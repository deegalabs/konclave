// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import type { Proposal } from './api'
import { withStances } from './test-stances'
import { changeLabelKey, changesSince } from './since-last'
import { stateKeyOf } from './desk'

// Two readers besides the screens must also tell a held send from a ready one: the "since you were
// last here" list, which names a change by its state, and the note that offers a second look at a
// proposal a member can still act on.
const getBookWithLines = vi.hoisted(() => vi.fn())
vi.mock('./api', async (orig) => ({ ...(await orig<typeof import('./api')>()), getBookWithLines }))
const { useUnusual } = await import('./useUnusual')

const base = withStances({
  id: 'p1', vault_id: 'v', kind: 'payment', proposer: 'Alice', is_public: false, approvals: ['Alice', 'Bob'], refusals: [],
  approvals_count: 2, state: 'ready', created_at: 1759300000, memo: null, to_address: 'u1x', value_zat: 1000, value_zec: '0.00001',
} as unknown as Proposal)
const held = { ...base, send_pending: { txid: null, unreadable: false } } as Proposal

describe('a held send in the readers that are not screens', () => {
  afterEach(() => cleanup())

  it('since-last names a payment that became ready with a held send "may be on the network", and one without "ready"', () => {
    const ch = changesSince({ p1: 'awaiting' }, [held], 'Alice')!
    expect(ch).toHaveLength(1)
    expect(changeLabelKey(ch[0]!)).toBe('stamp.sendPending')
    const plain = changesSince({ p1: 'awaiting' }, [base], 'Alice')!
    expect(changeLabelKey(plain[0]!)).toBe('stamp.ready')
  })

  it('a payment past its deadline with a held send is not reported as expired', () => {
    const past = { ...held, expiry_unix: 1 } as Proposal
    expect(changesSince({ p1: 'ready' }, [past], 'Alice')).toEqual([])
    const noRecord = { ...base, expiry_unix: 1 } as Proposal
    expect(changesSince({ p1: 'ready' }, [noRecord], 'Alice')![0]!.to).toBe('expired')
  })

  it('the second-look reading is not made for a held send, and is for the same payment without a record', async () => {
    getBookWithLines.mockReset()
    getBookWithLines.mockResolvedValue({ history: [], linesById: {} })
    const a = renderHook(() => useUnusual(held, []))
    await new Promise((r) => setTimeout(r, 20))
    expect(a.result.current).toBeNull()
    expect(getBookWithLines).not.toHaveBeenCalled()
    const b = renderHook(() => useUnusual(base, []))
    await waitFor(() => expect(b.result.current).not.toBeNull())
    expect(getBookWithLines).toHaveBeenCalled()
  })

  it('the ledger word for a held send is "may be on the network", for any other state its own', () => {
    expect(stateKeyOf(held)).toBe('stamp.sendPending')
    expect(stateKeyOf(base)).toBe('state.ready')
    expect(stateKeyOf({ ...base, state: 'sent' } as Proposal)).toBe('state.sent')
  })
})
