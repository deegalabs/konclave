// The thin React layer for Stage 3 (issue #49): pipe a RelaySession on the vault's signing room
// into the tested BackgroundSession, so an unlocked vault SIGNS IN THE BACKGROUND. All the logic
// lives in the tested core (SigningMachine/BackgroundSigner/SigningSeats/BackgroundSession); this
// hook is only lifecycle glue - open the room on mount, seat, stop on unmount, and hold the
// singleton lock so two tabs never double-sign. The Dashboard will consume this; /lab validates it.

import { useCallback, useEffect, useRef, useState } from 'react'
import { ensureWasm } from './wasm-ready'
import { RelaySession, relayPost, ephemeralTag } from './net'
import { getUnlockedShare } from './session'
import { decodeBundle } from './signing'
import { BackgroundSession } from './background-session'
import { signingRoom, signingRoomFromSecret, acquireSignerAcrossTabs, type GovernanceGate, type SignerLock } from './background-signer'
import type { FailureCode } from './background-session'
import type { GateDecision, PcztOutput } from './approved-payment'
import type { SignPreview } from './signing-machine'
import { deviceCommsKey } from './device-key'
import { requestReader } from './net-sign'
import { vaultViewingKey } from './vault-receivers'

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

export interface BackgroundSignerState {
  ready: boolean // the session is seated and listening on the signing room
  /** This seat already signs in another tab or window of this browser; this one waits its turn (#285). */
  elsewhere: boolean
  room: string
  seatCount: number
  phase: 'idle' | 'signing' | 'signed'
  signature: { hex: string; ok: boolean } | null
  what: SignPreview | null
  error: string
  /** Seats that have explicitly signed the proposal now on screen. */
  armedSeats: number[]
  /** True once this device's own arming completed the quorum: it is the one that sends. */
  iSend: boolean
  /** Announce that this device's owner signed `proposal` at `at` (the caller's one clock read). */
  arm: (proposal: string, at: number) => Promise<void>
  /** Would this device's signature, made now, name it the sender? The session's own rule (#626). */
  wouldComplete: () => boolean
  /** Is a sender the room named still within its window? Only then is a full count a send (#626). */
  sendingNamed: () => boolean
  /** Whose signature completed the quorum, and when: the device that runs the send (SIGNER-SEAT1). */
  completed: () => { seat: number; at: number; own: number; seats: number[] } | null
  /** Withdraw every signature for `proposal` after a failed attempt: nothing moved, so the payment
   *  goes back to unsigned on every device instead of looking signed by devices that have gone.
   *  `code` tells the OTHER devices why, so they are not left on "sending" forever. */
  unarm: (proposal: string, code?: FailureCode) => Promise<void>
  /** An attempt failed elsewhere: the coarse reason, for a device that signed but did not send. */
  peerFailure: FailureCode | null
  /** Clear the peer failure once it has been read. */
  clearPeerFailure: () => void
  /** Clear what this device last reported, when its owner signs again. */
  clearError: () => void
  /** Says why this device will not sign, in the panel's own place for it. */
  sayError: (text: string) => void
  /** Point the signer at the payment now on screen (null when none). Changing payment starts a
   *  fresh tally AND drops any standing "this device sends" decision. */
  setProposal: (id: string | null) => void
  /** Re-drive after arming a manual-mode payment (a gate-pending request then proceeds). */
  retry: () => Promise<void>
  /** DEV/validation: publish a raw sign-request into the room (the helper does this in production). */
  inject: (requestJson: string) => Promise<void>
}

/**
 * Run a background signer for an UNLOCKED vault. `gate` is the governance policy and
 * `decideApproval` the money gate; the caller supplies both, as `SigningDeps` requires of every
 * driver. Returns null-ish state until the vault's share is unlocked in this session.
 */
export function useBackgroundSigner(
  // `nonce` lets the caller force a re-seat (e.g. after unlocking the share in-session) without
  // changing the vault id.
  vault: { id: string; nonce?: number } | null,
  gate: GovernanceGate,
  // #281: does a request pay EXACTLY what the quorum approved? Required, with no default, for the
  // reason `SigningDeps` requires it: a default nobody pins is one a later edit flips to `match`
  // with every test green (#610 review), so each caller says what it answers at its call site.
  decideApproval: (outputs: PcztOutput[]) => GateDecision,
  // The owner's consent claims the transaction the machine cleared. Required for the same reason.
  claim: (sighashHex: string, expiry: number) => boolean | Promise<boolean>,
  // This device's record of what it signed, written before its share leaves. Required likewise.
  record: (sighashHex: string, expiry: number, branch: number) => Promise<void>,
  // Another device withdrew its signature for the open payment: the caller ends its owner's consent.
  onPeerWithdrew: () => void,
  // The vault's own receivers as this device recorded them (null: none). The reading of a payment uses
  // them to know which zero-value output is the vault's own change. Required, like the gate above.
  ourReceivers: () => string[] | null,
): BackgroundSignerState {
  const [room, setRoom] = useState('')
  const [ready, setReady] = useState(false)
  const [elsewhere, setElsewhere] = useState(false)
  const [seatCount, setSeatCount] = useState(0)
  const [phase, setPhase] = useState<'idle' | 'signing' | 'signed'>('idle')
  const [signature, setSignature] = useState<{ hex: string; ok: boolean } | null>(null)
  const [what, setWhat] = useState<SignPreview | null>(null)
  const [error, setError] = useState('')
  const [armedSeats, setArmedSeats] = useState<number[]>([])
  const [iSend, setISend] = useState(false)
  const [peerFailure, setPeerFailure] = useState<FailureCode | null>(null)
  // The payment the signer is scoped to, so a change resets exactly once (and not on every render).
  const proposalRef = useRef<string | null>(null)
  // The last payment this hook's view was bound to. Like BackgroundSession.machineProposal it only
  // moves forward to a real payment, so closing the panel (id -> null) never wipes what is on it.
  const boundRef = useRef<string | null>(null)
  const setProposal = useCallback((id: string | null) => {
    if (proposalRef.current === id) return
    proposalRef.current = id
    // Drop the standing decision with the tally. Left set, a member who sent the LAST payment would
    // have the next one broadcast the instant it opened - no signature, no confirm.
    setISend(false)
    setArmedSeats([])
    setPeerFailure(null)
    // A DIFFERENT payment starts from nothing. The phase, the signature, the description and the
    // error all describe a ceremony that is over; carrying them across is how the panel opened on a
    // new payroll still showing the previous one as sent (#354).
    if (id !== null && id !== boundRef.current) {
      boundRef.current = id
      setPhase('idle')
      setSignature(null)
      setWhat(null)
      setError('')
    }
    sessionRef.current?.setProposal(id)
  }, [])
  const relayRef = useRef<RelaySession | null>(null)
  const sessionRef = useRef<BackgroundSession | null>(null)
  // The count and "would my signature send?" change with time alone: a signature expires, a held
  // window passes. Messages are what re-render the panel, and none may come, so re-read both every
  // 15 s while a session is open (#626 review).
  const [, setClock] = useState(0)
  useEffect(() => {
    const id = window.setInterval(() => {
      const s = sessionRef.current
      if (!s) return
      setArmedSeats(s.armedSeats())
      setClock((n) => n + 1)
    }, 15_000)
    return () => window.clearInterval(id)
  }, [])
  const roomRef = useRef('')
  const gateRef = useRef(gate)
  gateRef.current = gate
  const withdrewRef = useRef(onPeerWithdrew)
  withdrewRef.current = onPeerWithdrew
  const receiversRef = useRef(ourReceivers)
  receiversRef.current = ourReceivers

  const id = vault?.id ?? null
  const nonce = vault?.nonce
  useEffect(() => {
    if (!id) return
    const loaded = getUnlockedShare(id)
    if (!loaded) return // not unlocked in this session
    let stopped = false
    // Released by the cleanup in every case, synchronously, so a re-seat in this tab finds the seat
    // free at once (#285).
    let lock: SignerLock | null = null
    void (async () => {
      try {
        await ensureWasm()
        const b = decodeBundle(loaded)
        // This device's persistent comms identity (#63): derived from its share, used to OPEN a
        // sealed request off the relay.
        //
        // REGISTERING these keys does NOT happen here any more, and the reason is worth keeping.
        // This effect runs only while a proposal is OPEN, and registration is what lets a member
        // ACT on a proposal - so a seat that had not registered before the vault's write gate came
        // on could never register, and could never vote. That deadlock cost a live 2-of-3 vault a
        // fortnight. It now rides on unlock, in `device-registration.ts`, which is the moment the
        // claim it makes - this device holds its share - is actually true.
        const deviceKey = deviceCommsKey(b.keyPackage)
        // The one reader of a signing request, built once for this key. It says why a sealed request
        // did not open as a category, never the error: that can carry material from the wire.
        const readRequest = requestReader(deviceKey, (why) => console.warn('signer: a signing request was refused by the reader:', why))
        // The cleanup may have run while the WASM loaded: then nothing is taken, so nothing leaks.
        if (stopped) return
        lock = acquireSignerAcrossTabs(id, b.seat, { onBusy: () => { if (!stopped) setElsewhere(true) } })
        if (!lock) {
          setError('another signer is already active for this vault on this device')
          return
        }
        // Another tab of this browser signs this seat: wait for it to stop, saying so meanwhile.
        if (!(await lock.granted) || stopped) return
        setElsewhere(false)
        // #388: a migrated vault (every device holds S) meets in the S-room, so an id-only outsider
        // cannot compute or observe it. A pre-#388 vault (no S) stays on the group-key room. It is
        // all-or-nothing per vault (S is distributed to every seat at the DKG), so all signers agree.
        const r = loaded.accessSecret
          ? await signingRoomFromSecret(loaded.accessSecret)
          : await signingRoom(hex(loaded.groupKey))
        if (stopped) return
        roomRef.current = r
        setRoom(r)
        const myTag = ephemeralTag()
        // Who sends is decided by the room's ordered log, not by who clicked first: the device whose
        // arming completes the quorum is named the trigger, and every device computes the same name.
        // So two people signing at the same instant still produce exactly ONE send.
        const session = new BackgroundSession({
          decideApproval,
          claim,
          record,
          readRequest,
          ourReceivers: () => receiversRef.current(),
          // The one place a device gets the vault's key: its own sealed copy, else what the vault serves,
          // checked against this device's package. Held in memory with the session, never persisted here.
          viewingKey: () => vaultViewingKey(id, loaded),
          myTag,
          mySeat: b.seat,
          signingMaterial: () => ({ keyPackage: b.keyPackage, groupVk: b.groupVk, pubkeys: b.pubkeys }),
          threshold: () => b.t,
          send: (data) => relayRef.current?.send(data) ?? Promise.resolve(false),
          gate: (ctx) => gateRef.current(ctx), // live gate, so a policy change takes effect
          onSeatCount: setSeatCount,
          onPhase: setPhase,
          onWhat: setWhat,
          onSignature: (h, ok) => setSignature({ hex: h, ok }),
          onFailed: setPeerFailure,
          onWithdrawn: () => withdrewRef.current(),
          onArmed: (seats, triggerTag) => {
            setArmedSeats(seats)
            if (triggerTag === myTag) setISend(true)
            // A withdrawal (from any device) empties the tally: no standing decision that this device
            // sends survives it (review I4). A send already running is not touched by this.
            else if (seats.length === 0) setISend(false)
          },
          onError: setError,
        })
        sessionRef.current = session
        // The panel may have opened before this session existed; scope it now, or every signature
        // that arrives would be dropped as belonging to "no payment" and nobody could sign.
        session.setProposal(proposalRef.current)
        // History is read back (the arming tally is rebuilt from it), and each message says whether
        // it is history or live. The session decides per type: arming yes, ceremony no (#354, #356).
        // The room's messages go to the session as they came: a signing request is read by the signer,
        // with the reader above, so there is one place that opens a sealed one.
        const relay = new RelaySession(r, myTag, (m, hist) => void session.onMessage(m.from, m.data, hist))
        relayRef.current = relay
        relay.start()
        await session.start() // announce this device's seat
        if (!stopped) setReady(true)
      } catch (e) {
        setError(String(e))
      }
    })()
    return () => {
      stopped = true
      relayRef.current?.stop()
      relayRef.current = null
      sessionRef.current = null
      lock?.release()
      setElsewhere(false)
      setReady(false)
    }
  }, [id, nonce])

  return {
    ready,
    elsewhere,
    room,
    seatCount,
    armedSeats,
    iSend,
    arm: async (proposal: string, at: number) => { await sessionRef.current?.arm(proposal, at) },
    wouldComplete: () => sessionRef.current?.wouldComplete() ?? false,
    sendingNamed: () => sessionRef.current?.sendingNamed() ?? false,
    completed: () => sessionRef.current?.completed() ?? null,
    unarm: async (proposal: string, code?: FailureCode) => {
      setISend(false)
      await sessionRef.current?.unarm(proposal, code)
    },
    peerFailure,
    clearPeerFailure: () => setPeerFailure(null),
    clearError: () => setError(''),
    sayError: setError,
    setProposal,
    phase,
    signature,
    what,
    error,
    retry: async () => { await sessionRef.current?.retry() },
    inject: async (requestJson: string) => {
      if (roomRef.current) await relayPost(roomRef.current, 'lab-helper', requestJson)
    },
  }
}
