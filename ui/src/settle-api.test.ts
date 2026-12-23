import { afterEach, describe, expect, it, vi } from 'vitest'
import { settleProposal } from './api'
import { heldLineKey, heldNoticeKey, settleRefusalOf, settledNoteOf } from './desk'
import { en } from './i18n/en'

// What the bridge answers to "check the network", read at the boundary: the reason and the block
// reach the screen exactly as sent, and nothing the bridge did not say is invented.
const answer = (status: number, body: unknown) =>
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })))

describe('settleProposal reads the bridge answer', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('passes on that the proposal could not be read back, and only then', async () => {
    answer(200, { txid: null, record_error: null, by_epoch: false, held_until: null, reload: true })
    expect(await settleProposal('p1')).toMatchObject({ ok: true, unread: true })
    answer(200, { txid: null, record_error: null })
    expect(await settleProposal('p1')).not.toHaveProperty('unread')
  })

  for (const reason of ['still_possible', 'unreadable', 'wallet_unread', 'archive_failed', 'directory_unreadable']) {
    it(`keeps the reason ${reason}`, async () => {
      answer(409, { error: 'e', detail: 'd', state: 'ready', reason, until_height: 77 })
      const r = await settleProposal('p1')
      expect(r.ok).toBe(false)
      if (r.ok) return
      expect(r.reason).toBe(reason)
      expect(r.stillHeld).toBe(true)
      expect(r.untilHeight).toBe(reason === 'still_possible' ? 77 : undefined)
    })
  }

  it('an unknown reason, or a 409 that is not ready, or a 500, carries no reason', async () => {
    answer(409, { error: 'e', state: 'ready', reason: 'bogus' })
    const a = await settleProposal('p1'); expect(a.ok === false && a.reason).toBeFalsy()
    answer(409, { error: 'e', state: 'superseded', reason: 'unreadable' })
    const b = await settleProposal('p1'); expect(b.ok === false && b.reason).toBeFalsy()
    answer(500, { error: 'store', reason: 'unreadable', state: 'ready' })
    const c = await settleProposal('p1'); expect(c.ok === false && c.reason).toBeFalsy()
  })

  it('a 200 carries the upgrade fields and the record error as sent, and no more', async () => {
    answer(200, { txid: null, record_error: null, by_epoch: true, held_until: 3500999, proposal: { id: 'p1', state: 'ready' } })
    const r = await settleProposal('p1')
    expect(r).toMatchObject({ ok: true, byEpoch: true, heldUntil: 3500999 })
    expect(r.ok && 'recordError' in r).toBe(false)
    answer(200, { txid: 'ab', record_error: 'x', by_epoch: false, held_until: null })
    const q = await settleProposal('p1')
    expect(q).toMatchObject({ ok: true, txid: 'ab', recordError: 'x' })
    expect(q.ok && ('byEpoch' in q || 'heldUntil' in q)).toBe(false)
  })
})

describe('one place words what a check found', () => {
  it('names no block when there is none to name', () => {
    expect(settleRefusalOf({ reason: 'still_possible', untilHeight: 12 })).toEqual({ key: 'proposal.settleStill', vars: { height: 12 } })
    for (const untilHeight of [undefined, 0]) expect(settleRefusalOf({ reason: 'still_possible', untilHeight })?.key).toBe('proposal.settleStillNoHeight')
    expect(settleRefusalOf({ reason: 'directory_unreadable' })?.key).toBe('proposal.settleDirectory')
    expect(settleRefusalOf({ reason: 'nothing' })).toBeNull()
  })
  it('says a new signature is needed when the upgrade ended the send, with the block when one is known', () => {
    expect(settledNoteOf({ byEpoch: true, heldUntil: 9 })).toEqual({ key: 'proposal.settledNeedsSignature', vars: { height: 9 } })
    expect(settledNoteOf({ byEpoch: true })).toEqual({ key: 'proposal.settledNeedsSignatureNoBlock', vars: {} })
    expect(settledNoteOf({}).key).toBe('proposal.settledDead')
  })
  it('a screen with no Send never says it can send again, and a past-deadline payment never does either', () => {
    expect(settledNoteOf({}, undefined, false).key).toBe('proposal.settledClosed')
    const past = { state: 'ready', expiry_unix: 1 } as never
    expect(settledNoteOf({}, past).key).toBe('proposal.settledPastDeadline')
    expect(settledNoteOf({}, past, false).key).toBe('proposal.settledPastDeadline')
    const expired = { state: 'expired', expiry_unix: 1 } as never
    expect(settledNoteOf({}, expired).key).toBe('proposal.settledPastDeadline')
    expect(settledNoteOf({}, expired, false).key).toBe('proposal.settledPastDeadline')
    for (const k of ['proposal.settledClosed', 'proposal.settledPastDeadline', 'proposal.checkNetworkMeans']) {
      expect(en[k], k).not.toMatch(/send it again/i)
    }
    expect(en['proposal.checkNetworkMeans']).toMatch(/deadline/)
  })
  it('words the card line of a held send by the same reading as its note', () => {
    const p = (s: unknown) => ({ state: 'ready', send_pending: s }) as never
    expect(heldLineKey(p({ txid: null, unreadable: true, directory: true }))).toBe('desk.line.pendingDirectory')
    expect(heldLineKey(p({ txid: null, unreadable: true }))).toBe('desk.line.pendingUnreadable')
    expect(heldLineKey(p({ txid: 'a', unreadable: false }))).toBe('desk.line.pending')
    expect(heldLineKey({ state: 'ready' } as never)).toBeNull()
  })
  it('words a held send by what is wrong with its record', () => {
    const p = (s: unknown) => ({ state: 'ready', send_pending: s }) as never
    expect(heldNoticeKey(p({ txid: null, unreadable: true, directory: true }))).toBe('proposal.sendPendingDirectory')
    expect(heldNoticeKey(p({ txid: null, unreadable: true }))).toBe('proposal.sendPendingUnreadable')
    expect(heldNoticeKey(p({ txid: 'a', unreadable: false }))).toBe('proposal.sendPending')
    expect(heldNoticeKey({ state: 'ready' } as never)).toBeNull()
  })
})
