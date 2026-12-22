// The dashboard desk: which open proposals this device should see, and in what order.
//
// The old dashboard picked ONE proposal (`awaiting[0]`, or the first ready only when nothing was
// awaiting) and called it "needs you". Three things were wrong with that: a proposal at full quorum
// disappeared the moment somebody opened a new one, the pick was array order rather than urgency,
// and "needs you" was decided by state alone, so it kept saying that to a member who had already
// voted.
//
// This module is the fix, and it is deliberately a pure function: no React, no network, no clock
// reading of its own. It answers one question - given these proposals and who I am, what is on my
// desk and what is on top - so the ordering can be tested without a browser.
import type { Proposal } from './api'
import { hasVoted, myStance, stancesKnown } from './stance'
import { deadlinePassed } from './format'

/** The five bands, most urgent first. See `bandOf` for what each one means. */
export type Band = 'sign' | 'pending' | 'vote' | 'wait' | 'voted'

const RANK: Record<Band, number> = { sign: 0, pending: 1, vote: 2, wait: 3, voted: 4 }

/**
 * A send of this payment is on record on this device and was not settled: it may already be on the
 * network. Desktop bridge only; the web path never carries the field. The ONE reader of
 * `.send_pending` (a source scan holds every other file to it): the desk, the list, the ledger's
 * state and the proposal screen all ask here, so none can call such a payment "ready to send".
 */
export function sendPendingOf(p: Proposal): { txid: string | null; unreadable: boolean; directory: boolean } | null {
  if (p.state !== 'ready') return null
  const s = p.send_pending
  if (!s) return null
  return { txid: typeof s.txid === 'string' && s.txid ? s.txid : null, unreadable: s.unreadable === true, directory: s.directory === true }
}

/**
 * How a held send's record reads, the one reading every held text hangs on: the directory of
 * records could not be listed, one record could not be read, or the record is there and plain.
 */
const heldKindOf = (p: Proposal): 'directory' | 'unreadable' | 'record' | null => {
  const s = sendPendingOf(p)
  return !s ? null : s.unreadable ? (s.directory ? 'directory' : 'unreadable') : 'record'
}

/**
 * What a held send says, in one place: the Proposal screen and the Dashboard both word it from here,
 * so a held send reads the same wherever it is shown. A record that cannot be listed is not the same
 * as one that cannot be read, and neither is the plain "may be on the network".
 */
export function heldNoticeKey(p: Proposal): string | null {
  const k = heldKindOf(p)
  return !k ? null : k === 'directory' ? 'proposal.sendPendingDirectory' : k === 'unreadable' ? 'proposal.sendPendingUnreadable' : 'proposal.sendPending'
}

/** The plain held-send line: said once, read by `heldLineKey` and by `lineKey` for the band. */
const HELD_LINE_KEY = 'desk.line.pending'

/** The one-line summary of a held send on the Dashboard's card, worded by the same reading as the note. */
export function heldLineKey(p: Proposal): string | null {
  const k = heldKindOf(p)
  return !k ? null : k === 'directory' ? 'desk.line.pendingDirectory' : k === 'unreadable' ? 'desk.line.pendingUnreadable' : HELD_LINE_KEY
}

/**
 * What "Check the network" found when it could not settle the record, as the text to show. One
 * function for every reason, so no screen words one of them its own way. With no block to name
 * (missing or zero), the text names none.
 */
export function settleRefusalOf(r: { reason?: string; untilHeight?: number }): { key: string; vars: Record<string, number> } | null {
  switch (r.reason) {
    case 'unreadable': return { key: 'proposal.settleUnreadable', vars: {} }
    case 'wallet_unread': return { key: 'proposal.settleWalletUnread', vars: {} }
    case 'archive_failed': return { key: 'proposal.settleArchiveFailed', vars: {} }
    case 'directory_unreadable': return { key: 'proposal.settleDirectory', vars: {} }
    case 'still_possible': {
      const h = r.untilHeight
      return typeof h === 'number' && h > 0 ? { key: 'proposal.settleStill', vars: { height: h } } : { key: 'proposal.settleStillNoHeight', vars: {} }
    }
    default: return null
  }
}

/**
 * What to say when a held send was found dead and its record closed. Send comes back only when the
 * payment can still be sent: past its deadline it is not offered, and after an upgrade it needs a
 * new signature first. `offersSend` is whether the screen has a Send to come back to; one that has
 * none (the plan could not be read) does not promise it. Said here once, for every screen.
 */
export function settledNoteOf(r: { byEpoch?: boolean; heldUntil?: number }, q?: Proposal, offersSend = true): { key: string; vars: Record<string, number> } {
  if (r.byEpoch) {
    return typeof r.heldUntil === 'number' && r.heldUntil > 0
      ? { key: 'proposal.settledNeedsSignature', vars: { height: r.heldUntil } }
      : { key: 'proposal.settledNeedsSignatureNoBlock', vars: {} }
  }
  // A payment the coordinator or bridge already reads expired is past its deadline too: `expiredByClock` only sees an open one.
  if (q && (q.state === 'expired' || expiredByClock(q))) return { key: 'proposal.settledPastDeadline', vars: {} }
  return { key: offersSend ? 'proposal.settledDead' : 'proposal.settledClosed', vars: {} }
}

/** What a payment past its deadline on this device says in place of Send. */
export const PAST_DEADLINE_KEY = 'proposal.pastDeadline'

/**
 * The state a proposal is worded with, on every screen: a held send is "may be on the network", an
 * open one past its deadline on this clock is expired, anything else is its own state. The clock rule
 * lives in `expiredByClock`; this only reads it, so the list, the ledger, the movements table and the
 * proposal screen cannot give a payment two words.
 */
export const stateOf = (p: Proposal): string => (sendPendingOf(p) ? 'sendPending' : clockStateOf(p))

/** The state with the clock rule alone, for a reader that keeps a held send as `ready` (the since-last snapshot). */
export const clockStateOf = (p: Proposal): string => (expiredByClock(p) ? 'expired' : p.state)

/** The word a state is shown with in a table or a chip (see `stateOf`). */
export const stateKeyOf = (p: Proposal): string => (stateOf(p) === 'sendPending' ? 'stamp.sendPending' : 'state.' + stateOf(p))

/** The stamp on a proposal's own screen (see `stateOf`). */
export const proposalStampKeyOf = (p: Proposal): string => 'stamp.' + stateOf(p)

export type DeskItem = {
  p: Proposal
  band: Band
  /**
   * True when this device's signature is what completes the ceremony: it approved, the quorum is
   * met, and signing therefore BROADCASTS. The card says so out loud, because the product rule is
   * "whoever approved signs, and the last to sign sends" - a click that spends is never a surprise.
   */
  last: boolean
}

export type Desk = {
  /** Ordered, most urgent first. Empty when nothing is open. */
  items: DeskItem[]
  /** How many proposals are open in total (the queue may render fewer). */
  open: number
  /**
   * False when this device does not know its own member name. Every band is then a statement about
   * the VAULT, not about the person, and the UI must use neutral copy: we will not tell someone
   * their vote is missing when we cannot tell whether they voted.
   */
  personal: boolean
}

/**
 * "Can this proposal still move": awaiting or ready, and not past its deadline on this device's
 * clock. The ONE rule for the desk, the reservation (`reservedZatOf`) and the ledger's Open total,
 * filter and column; a clock-expired proposal used to leave the desk while still holding funds and
 * counting as Open in the ledger. One argument on purpose: it is passed to `.filter`, which would
 * hand it the index as a clock.
 */
export function isOpen(p: Proposal): boolean {
  return stateOpen(p) && !pastDeadline(p, Date.now())
}

// The state half alone, for `rankDesk`, which reads no clock: its callers filter `expiredByClock`.
const stateOpen = (p: Proposal) => p.state === 'awaiting' || p.state === 'ready'
// A payment whose send is on record has no clock: the send may be on the network, so the deadline of
// the APPROVAL no longer decides whether the funds are held. The one place this is said, so `isOpen`,
// `expiredByClock` and everything built on them (reservation, list, desk, ledger) agree.
// The deadline second is read by `deadlinePassed`, as the coordinator reads it.
const pastDeadline = (p: Proposal, now: number) => !sendPendingOf(p) && !!p.expiry_unix && deadlinePassed(p.expiry_unix, now)

/**
 * An open proposal whose deadline has passed on this device's clock. The coordinator expires an
 * awaiting AND a ready proposal once it recomputes them; until it does, the device treats both as
 * closed, so neither sits first on the desk as "Sign" or "Your vote" with a clock that has run out.
 * `now` is a parameter so the rule can be tested without touching the clock.
 */
export function expiredByClock(p: Proposal, now: number = Date.now()): boolean {
  return stateOpen(p) && pastDeadline(p, now)
}

/**
 * The stamp on a row. It falls back to neutral, vault-level wording when this device does not know
 * its own member name (`Desk.personal === false`): we will not say "Your vote" to someone when we
 * cannot tell whether they voted. The Dashboard carries the same rule; this is the one the list reads.
 */
export function stampKey(band: Band, personal: boolean): string {
  if (band === 'pending') return 'stamp.sendPending'
  if (!personal) return band === 'sign' ? 'stamp.ready' : 'stamp.awaiting'
  return `desk.band.${band}`
}

/**
 * The one-line summary on the Dashboard's main card. Like the stamp (`stampKey`), it falls back to
 * neutral, vault-level wording when the desk is impersonal (`Desk.personal === false`: this device
 * does not know its member, or the coordinator did not say who voted, #575): we will not tell
 * someone their vote is missing when we cannot tell whether they voted.
 */
export function lineKey(band: Band, personal: boolean): string {
  if (band === 'pending') return HELD_LINE_KEY
  if (!personal) return band === 'sign' ? 'dashboard.readyToSign' : 'proposals.awaitingApproval'
  return `desk.line.${band}`
}

function voted(p: Proposal, me: string, seat?: number): boolean {
  return hasVoted(p, { seat, name: me })
}

/**
 * Which band a proposal falls in for this device.
 *
 * - `sign`  ready AND I approved. The money is already committed and I am one of the hands holding
 *           it up. Nothing outranks this.
 * - `vote`  awaiting AND I have not voted. The vault is stopped waiting on me.
 * - `pending` ready, with a send of it on record that was not settled: it may already be on the
 *           network, so nobody signs or sends it until it is checked. Still open, still reserving.
 * - `wait`  ready, I did not approve. Committed funds, but the others unblock it, not me.
 * - `voted` awaiting, I already voted. Visible, but there is nothing for me to do.
 *
 * With no known identity we cannot make a personal claim, so ready lands in `sign` and awaiting in
 * `vote` purely for ordering, and `Desk.personal` tells the UI to drop the personal wording.
 */
export function bandOf(p: Proposal, me: string | null, seat?: number): Band {
  // A held send is a statement about the payment, not about who is looking: nobody signs it again.
  if (sendPendingOf(p)) return 'pending'
  const ready = p.state === 'ready'
  // A coordinator that did not say who voted (#575) leaves us as impersonal as an unknown member.
  if (me === null || !stancesKnown(p)) return ready ? 'sign' : 'vote'
  if (ready) return myStance(p, { seat, name: me }) === 'approved' ? 'sign' : 'wait'
  return voted(p, me, seat) ? 'voted' : 'vote'
}

/** The band this device may claim for ITS member: null when it does not know who it is, or when the
 *  proposal's answer did not say who voted (an older coordinator, #575). */
export function personalBand(p: Proposal, me: string | null, seat?: number): Band | null {
  if (sendPendingOf(p)) return 'pending'
  return me === null || !stancesKnown(p) ? null : bandOf(p, me, seat)
}

/**
 * Sort key inside a band: soonest expiry first, then oldest first, then id. A proposal with no
 * expiry sorts after every proposal that has one - an open-ended item is never more urgent than a
 * deadline. The id tiebreak keeps the order stable across polls, so rows do not swap under a cursor.
 */
function within(a: Proposal, b: Proposal): number {
  const ax = a.expiry_unix ?? Number.POSITIVE_INFINITY
  const bx = b.expiry_unix ?? Number.POSITIVE_INFINITY
  if (ax !== bx) return ax - bx
  const ac = a.created_at ?? 0
  const bc = b.created_at ?? 0
  if (ac !== bc) return ac - bc
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * Rank the open proposals for this device.
 *
 * `me` is this device's member name (the identity the vault votes by) or null when unknown.
 * `threshold` is the vault quorum; it is only used to decide whether signing would SEND.
 */
export function rankDesk(proposals: Proposal[], meName: string | null, threshold: number, seat?: number): Desk {
  const open = proposals.filter(stateOpen)
  // Personal wording only where every open proposal says who voted: one that does not makes the desk's
  // 'Your vote' a claim the coordinator never made.
  const known = open.every(stancesKnown)
  const me = known ? meName : null
  const items: DeskItem[] = open
    .map((p) => {
      const band = bandOf(p, me, seat)
      const last =
        // Signing would send when the coordinator says the quorum is in: `ready`, with its own count
        // of approving seats at the threshold. The app does not count approvals itself (#575).
        band === 'sign' && me !== null && threshold > 0 && p.state === 'ready' && (p.approvals_count ?? 0) >= threshold
      return { p, band, last }
    })
    .sort((x, y) => (RANK[x.band] !== RANK[y.band] ? RANK[x.band] - RANK[y.band] : within(x.p, y.p)))
  return { items, open: open.length, personal: me !== null }
}
