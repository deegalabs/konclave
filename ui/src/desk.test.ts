import { describe, expect, it } from 'vitest'
import { rankDesk, bandOf, isOpen, expiredByClock, stampKey, lineKey, sendPendingOf, personalBand } from './desk'
import type { Proposal } from './api'
import { withStances } from './test-stances'
import { reservedZatOf } from './balance-parts'
import { stateGroupOf } from './ledger-state'

// A proposal with only the fields the desk reads. Everything else is filler.
function p(o: Partial<Proposal> & { id: string }): Proposal {
  return withStances({
    vault_id: 'v',
    kind: 'payment',
    state: 'awaiting',
    proposer: 'ana',
    value_zat: 1_000_000,
    value_zec: '0.01',
    is_public: false,
    approvals: [],
    refusals: [],
    approvals_count: 0,
    ...o,
  } as Proposal)
}

const ids = (d: ReturnType<typeof rankDesk>) => d.items.map((i) => i.p.id)

describe('isOpen', () => {
  it('counts only proposals that still hold funds and can still move', () => {
    expect(isOpen(p({ id: 'a', state: 'awaiting' }))).toBe(true)
    expect(isOpen(p({ id: 'b', state: 'ready' }))).toBe(true)
    for (const s of ['sent', 'confirmed', 'expired', 'cancelled', 'rejected', 'superseded']) {
      expect(isOpen(p({ id: 'x', state: s }))).toBe(false)
    }
  })
})

describe('isOpen is "can this proposal still move"', () => {
  it('is false for an awaiting or ready proposal whose deadline passed on this clock', () => {
    const past = Math.floor(Date.now() / 1000) - 60
    expect(isOpen(p({ id: 'a', state: 'awaiting', expiry_unix: past }))).toBe(false)
    expect(isOpen(p({ id: 'b', state: 'ready', expiry_unix: past }))).toBe(false)
  })
})

describe('expiredByClock', () => {
  const past = Math.floor(Date.now() / 1000) - 60
  const future = Math.floor(Date.now() / 1000) + 3600
  it('covers a READY proposal past its deadline, not only an awaiting one: the coordinator expires both', () => {
    expect(expiredByClock(p({ id: 'a', state: 'awaiting', expiry_unix: past }))).toBe(true)
    expect(expiredByClock(p({ id: 'b', state: 'ready', expiry_unix: past }))).toBe(true)
  })
  it('leaves alone what is not past its deadline, has none, or is already closed', () => {
    expect(expiredByClock(p({ id: 'a', state: 'ready', expiry_unix: future }))).toBe(false)
    expect(expiredByClock(p({ id: 'b', state: 'awaiting' }))).toBe(false)
    expect(expiredByClock(p({ id: 'c', state: 'sent', expiry_unix: past }))).toBe(false)
    expect(expiredByClock(p({ id: 'd', state: 'rejected', expiry_unix: past }))).toBe(false)
  })
  it('reads the deadline second as the coordinator does: still open during it, expired after it', () => {
    const e = 1_800_000_000
    expect(expiredByClock(p({ id: 'a', state: 'ready', expiry_unix: e }), e * 1000 + 999)).toBe(false)
    expect(expiredByClock(p({ id: 'a', state: 'ready', expiry_unix: e }), (e + 1) * 1000)).toBe(true)
  })
})

describe('stampKey', () => {
  it('speaks of the person only when the device knows who it is', () => {
    expect(stampKey('vote', true)).toBe('desk.band.vote')
    expect(stampKey('sign', true)).toBe('desk.band.sign')
    expect(stampKey('vote', false)).toBe('stamp.awaiting')
    expect(stampKey('sign', false)).toBe('stamp.ready')
  })
})

describe('bandOf', () => {
  it('puts a ready proposal I approved above everything: my signature is what is missing', () => {
    expect(bandOf(p({ id: 'a', state: 'ready', approvals: ['dan'] }), 'dan')).toBe('sign')
  })

  it('separates a ready proposal I did not approve - the others unblock it, not me', () => {
    expect(bandOf(p({ id: 'a', state: 'ready', approvals: ['ana', 'bob'] }), 'dan')).toBe('wait')
  })

  it('asks for my vote only when I have not voted', () => {
    expect(bandOf(p({ id: 'a', approvals: [] }), 'dan')).toBe('vote')
    expect(bandOf(p({ id: 'a', approvals: ['dan'] }), 'dan')).toBe('voted')
  })

  it('treats a refusal as a vote: I already answered, it is not waiting on me', () => {
    expect(bandOf(p({ id: 'a', refusals: ['dan'] }), 'dan')).toBe('voted')
  })

  it('falls back to state alone when the identity is unknown, and never claims otherwise', () => {
    expect(bandOf(p({ id: 'a', state: 'ready' }), null)).toBe('sign')
    expect(bandOf(p({ id: 'a', state: 'awaiting' }), null)).toBe('vote')
    expect(rankDesk([p({ id: 'a' })], null, 2).personal).toBe(false)
    expect(rankDesk([p({ id: 'a' })], 'dan', 2).personal).toBe(true)
  })
})

describe('rankDesk - the bugs the old dashboard had', () => {
  it('BUG: a ready proposal used to vanish the moment someone opened a new one', () => {
    // Old code: `const firstReady = !pending ? (ready[0] ?? null) : null` - one awaiting proposal
    // hid every ready one, so the member holding up a signature never saw it.
    const d = rankDesk(
      [
        p({ id: 'new', state: 'awaiting' }),
        p({ id: 'ready', state: 'ready', approvals: ['dan', 'ana'] }),
      ],
      'dan',
      2,
    )
    expect(ids(d)).toEqual(['ready', 'new'])
    expect(d.items[0]!.band).toBe('sign')
  })

  it('BUG: the pick was array order, so a proposal expiring in 2h sat behind one expiring in 60h', () => {
    const d = rankDesk(
      [
        p({ id: 'far', expiry_unix: 1_000_000 }),
        p({ id: 'soon', expiry_unix: 10_000 }),
        p({ id: 'mid', expiry_unix: 500_000 }),
      ],
      'dan',
      2,
    )
    expect(ids(d)).toEqual(['soon', 'mid', 'far'])
  })

  it('BUG: "needs you" was said to a member who had already voted', () => {
    const d = rankDesk(
      [
        p({ id: 'mine', approvals: ['dan'], expiry_unix: 10 }),
        p({ id: 'theirs', approvals: ['ana'], expiry_unix: 999 }),
      ],
      'dan',
      2,
    )
    // Even though `mine` expires far sooner, the one that actually needs a vote comes first.
    expect(ids(d)).toEqual(['theirs', 'mine'])
    expect(d.items[0]!.band).toBe('vote')
    expect(d.items[1]!.band).toBe('voted')
  })
})

describe('rankDesk - ordering', () => {
  it('orders the four bands: sign, vote, wait, voted', () => {
    const d = rankDesk(
      [
        p({ id: 'voted', state: 'awaiting', approvals: ['dan'] }),
        p({ id: 'wait', state: 'ready', approvals: ['ana', 'bob'] }),
        p({ id: 'vote', state: 'awaiting', approvals: ['ana'] }),
        p({ id: 'sign', state: 'ready', approvals: ['dan', 'ana'] }),
      ],
      'dan',
      2,
    )
    expect(ids(d)).toEqual(['sign', 'vote', 'wait', 'voted'])
  })

  it('breaks an expiry tie by age, oldest first', () => {
    const d = rankDesk(
      [
        p({ id: 'younger', expiry_unix: 100, created_at: 50 }),
        p({ id: 'older', expiry_unix: 100, created_at: 10 }),
      ],
      'dan',
      2,
    )
    expect(ids(d)).toEqual(['older', 'younger'])
  })

  it('sorts a proposal with no expiry after every proposal that has one', () => {
    const d = rankDesk(
      [p({ id: 'forever' }), p({ id: 'dated', expiry_unix: 9_999_999 })],
      'dan',
      2,
    )
    expect(ids(d)).toEqual(['dated', 'forever'])
  })

  it('is stable across polls when everything else ties', () => {
    const a = p({ id: 'aaa' })
    const b = p({ id: 'bbb' })
    expect(ids(rankDesk([a, b], 'dan', 2))).toEqual(['aaa', 'bbb'])
    expect(ids(rankDesk([b, a], 'dan', 2))).toEqual(['aaa', 'bbb'])
  })
})

describe('rankDesk - "you are the last"', () => {
  it('flags the case where signing SENDS, so the click is never a surprise', () => {
    const d = rankDesk([p({ id: 'a', state: 'ready', approvals: ['dan', 'ana'] })], 'dan', 2)
    expect(d.items[0]!.last).toBe(true)
  })

  it('does not flag it when the quorum is not met yet', () => {
    const d = rankDesk([p({ id: 'a', state: 'ready', approvals: ['dan'] })], 'dan', 3)
    expect(d.items[0]!.last).toBe(false)
  })

  it('never flags it for a member who did not approve, or with no known identity', () => {
    expect(rankDesk([p({ id: 'a', state: 'ready', approvals: ['ana', 'bob'] })], 'dan', 2).items[0]!.last).toBe(false)
    expect(rankDesk([p({ id: 'a', state: 'ready', approvals: ['ana', 'bob'] })], null, 2).items[0]!.last).toBe(false)
  })

  it('does not flag an unknown quorum as complete', () => {
    const d = rankDesk([p({ id: 'a', state: 'ready', approvals: ['dan'] })], 'dan', 0)
    expect(d.items[0]!.last).toBe(false)
  })
})

describe('rankDesk - counting', () => {
  it('counts every open proposal, not just the ones the queue renders', () => {
    const many = Array.from({ length: 7 }, (_, i) => p({ id: `p${i}`, expiry_unix: i }))
    const d = rankDesk([...many, p({ id: 'sent', state: 'sent' })], 'dan', 2)
    expect(d.open).toBe(7)
    expect(d.items).toHaveLength(7)
  })

  it('returns an empty desk rather than a fabricated one', () => {
    const d = rankDesk([p({ id: 'a', state: 'confirmed' })], 'dan', 2)
    expect(d.items).toEqual([])
    expect(d.open).toBe(0)
  })
})

describe('a held send (send_pending) on a ready proposal', () => {
  const held = { txid: null, unreadable: false }
  it('is read through sendPendingOf, only for a ready proposal, and never invented', () => {
    expect(sendPendingOf(p({ id: 'a', state: 'ready', send_pending: { txid: 'ab', unreadable: false } }))).toEqual({ txid: 'ab', unreadable: false, directory: false })
    expect(sendPendingOf(p({ id: 'a', state: 'ready', send_pending: { txid: null, unreadable: true } }))).toEqual({ txid: null, unreadable: true, directory: false })
    expect(sendPendingOf(p({ id: 'a', state: 'ready' }))).toBeNull()
    expect(sendPendingOf(p({ id: 'a', state: 'sent', send_pending: held }))).toBeNull()
  })
  it('is its own band, whoever looks: never sign, never wait, for a known or an unknown member', () => {
    const q = p({ id: 'a', state: 'ready', approvals: ['Bob'], send_pending: held })
    expect(bandOf(q, 'Bob')).toBe('pending')
    expect(bandOf(q, 'Carol')).toBe('pending')
    expect(bandOf(q, null)).toBe('pending')
    expect(rankDesk([q], 'Bob', 2).items[0]!.last).toBe(false)
  })
  it('stays open, so it keeps reserving funds', () => {
    expect(isOpen(p({ id: 'a', state: 'ready', send_pending: held }))).toBe(true)
    expect(rankDesk([p({ id: 'a', state: 'ready', send_pending: held })], 'Bob', 2).open).toBe(1)
  })
  describe('past its deadline on this clock: a held send is never clock-expired', () => {
    const past = Math.floor(Date.now() / 1000) - 3600
    const q = () => p({ id: 'a', state: 'ready', expiry_unix: past, destinations: 1, send_pending: held })
    const plain = () => p({ id: 'a', state: 'ready', expiry_unix: past, destinations: 1 })
    it('keeps its band, stays open and is not expired by the clock', () => {
      expect(bandOf(q(), 'Bob')).toBe('pending')
      expect(isOpen(q())).toBe(true)
      expect(expiredByClock(q())).toBe(false)
    })
    it('still reserves its funds, and the ledger does not close it', () => {
      const est = () => 0
      expect(reservedZatOf([q()], est)).toBe(1_000_000)
      expect(stateGroupOf(q())).toBe('need')
    })
    it('pair: the same ready payment with no record IS expired by the clock', () => {
      expect(isOpen(plain())).toBe(false)
      expect(expiredByClock(plain())).toBe(true)
      expect(reservedZatOf([plain()], () => 0)).toBe(0)
      expect(stateGroupOf(plain())).toBe('closed')
    })
  })
  it('ranks after a payment to sign and before a vote, and its stamp is the pending one, personal or not', () => {
    const sign = p({ id: 's', state: 'ready', approvals: ['Bob'] })
    const vote = p({ id: 'v', state: 'awaiting' })
    const pend = p({ id: 'p', state: 'ready', send_pending: held })
    expect(ids(rankDesk([vote, pend, sign], 'Bob', 2))).toEqual(['s', 'p', 'v'])
    expect(stampKey('pending', true)).toBe('stamp.sendPending')
    expect(stampKey('pending', false)).toBe('stamp.sendPending')
    expect(lineKey('pending', false)).toBe('desk.line.pending')
  })
})

describe('a held send is a statement about the payment, whoever asks', () => {
  const held = p({ id: 'h', state: 'ready', send_pending: { txid: null, unreadable: false } })
  it('personalBand says pending, even for a device that knows no member', () => {
    expect(personalBand(held, null)).toBe('pending')
    expect(personalBand(held, 'Alice')).toBe('pending')
    expect(personalBand(p({ id: 'h', state: 'ready' }), null)).toBeNull()
  })
})
