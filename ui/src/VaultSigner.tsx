// In-vault signing ceremony (K11, ADR-0009): mount the tested background signer ONCE at the app
// shell so any present device is armed and contributing, and expose a right-side SigningPanel that
// runs the ceremony in place - no /net redirect. The heavy lifting is the already-validated
// BackgroundSigner stack (issue #49, /lab/background-signer); this is the product wiring.
//
// The money gate lands on the initiator's broadcast (a preview + explicit confirm in SigningPanel).
// A present signer contributing its share automatically is NOT a new money decision: it already
// happened when that member APPROVED the proposal (K4). See ADR-0009 and the ceremony design.

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { getVault, getProposalDetail, IS_NET, type Proposal, type Vault } from './api'
import { localLockNow } from './vault-readable'
import { listVaults } from './storage'
import { approvedLinesFor, paidKey, readPlan, refusePlan, gateDecision, ourReceiversFrom, paysOurselves, type ApprovedLine, type ApprovedPlan, type GateDecision, type PcztOutput } from './approved-payment'
import { ensureWasm } from './wasm-ready'
import { uaReceiver } from './wasm-pkg/konclave_wasm.js'
import { useBackgroundSigner, type BackgroundSignerState } from './useBackgroundSigner'
import { ARM_TTL_MS, makeSigningGate } from './signing-gate'
import { OwnerSigning } from './owner-signing'
import { browserRecordStore, txidIsOurs } from './signed-record'
import type { FailureCode } from './background-session'
import { deviceRefusal, unlockedHere } from './session'
import { mayContribute } from './approved-payment'
import { translateStatic } from './i18n'

interface VaultSignerCtx {
  bg: BackgroundSignerState
  vault: Vault | null
  threshold: number
  /** This device's own member name, from the on-device record (reflects a rename). The panel uses
   *  it to identify "you" in the roster - authoritative over the (possibly staler) session share. */
  myName: string | null
  /** The proposal whose ceremony the panel is showing, or null when the panel is closed. */
  active: Proposal | null
  open: (p: Proposal) => void
  close: () => void
  /** Re-run the background signer after the share is unlocked in-session (the panel unlock form). */
  reseat: () => void
  /** This device's owner explicitly signed the proposal now on screen. */
  armed: boolean
  /** Withdraw every signature for the open proposal (an attempt failed; nothing moved), telling the
   *  other devices a coarse reason so they are not left waiting on a send that will never come. */
  unarmActive: (code?: FailureCode) => Promise<void>
  /** Sign the active proposal from this device: arm the gate, then tell the room. */
  /** Sign the open payment; `again` when its owner confirmed signing a second transaction for it. */
  armActive: (opts?: { again?: boolean }) => Promise<void>
  /** A second transaction for this payment was refused: until when the first one stays valid. */
  /** The first transaction's expiry block, and when this device stops counting it (unix seconds, 0 when unknown). */
  signedBefore: { proposal: string; firstExpiry: number; firstUntil: number; untilHeight: number | null; byEpoch: boolean; lapsedAt?: number | null; lapsedTxid?: string | null; lapsedOf?: { k: number; n: number }; sameOutputs?: boolean; sameAt?: number } | null
  /** When this device's signature stops counting (epoch ms), or null when it is not armed. */
  armedUntil: number | null
  /** What the active proposal asks to pay, from the read the gate compares: undefined until read,
   *  null when its details contradict each other. */
  plan: ApprovedPlan | null | undefined
  /** The read of the active proposal failed: nothing is known yet, and closing and opening reads again. */
  planFailed: boolean
  /** Is this receiver one of the vault's own, by the same `ourReceivers` the money gate decides
   *  with? False while they are not known, so the signing screen never calls an output change on a
   *  guess (#610). */
  isOurReceiver: (recipient: string | null) => boolean
}

const Ctx = createContext<VaultSignerCtx | null>(null)

/** Access the in-vault signer + panel controls. Safe to call from any in-vault screen. */
/** Which vault the background signer runs for: the selected browser-native vault, while a payment is
 *  open in the panel, and only if its share is unlocked on this device (`unlockedHere`, the question
 *  the panel asks too). Null otherwise. Exported for its test. */
export function signerVault(panelOpen: boolean, isNet: boolean, vault: { id: string } | null, nonce: number): { id: string; nonce: number } | null {
  return panelOpen && isNet && vault && unlockedHere(vault.id) ? { id: vault.id, nonce } : null
}

export function useVaultSigner(): VaultSignerCtx {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error('useVaultSigner must be used within a VaultSignerProvider')
  return ctx
}

export function VaultSignerProvider({ children, unlockNonce = 0, vaultId = null }: { children: ReactNode; unlockNonce?: number; vaultId?: string | null }) {
  const [vault, setVault] = useState<Vault | null>(null)
  const [myName, setMyName] = useState<string | null>(null)
  const [active, setActive] = useState<Proposal | null>(null)
  const [planRead, setPlanRead] = useState<{ id: string; plan: ApprovedPlan | null } | null>(null)
  const [planFailedId, setPlanFailedId] = useState<string | null>(null)
  // The proposal THIS device's owner explicitly signed. Nothing signs without this: a present device
  // is no longer enough (it used to sign on its own the moment a request appeared). Every member
  // performs the act, and the one who completes the quorum is the one who sends.
  const [armedProposal, setArmedProposal] = useState<string | null>(null)
  const [armedAt, setArmedAt] = useState<number | null>(null)
  // Bumped after the panel unlocks the share in-session, so useBackgroundSigner re-runs and seats.
  const [nonce, setNonce] = useState(0)

  // Re-load on `nonce` too (a reseat), so a same-session rename+unlock refreshes both the roster and
  // this device's own name before the panel resolves presence.
  useEffect(() => {
    let on = true
    void (async () => {
      // A protected vault this device holds a record of and has not unlocked is not asked for: the
      // shell's overlay unlock moves `unlockNonce` and this reads then (#1108).
      if (IS_NET && vaultId && (await localLockNow(vaultId))?.locked) return
      const v = await getVault(vaultId ?? undefined)
      if (on) setVault(v)
      if (v) {
        try {
          const rec = (await listVaults()).find((s) => s.id === v.id)
          if (on) setMyName(rec?.myName ?? null)
        } catch { /* no on-device record (local-bridge) - panel falls back to the session share */ }
      }
    })()
    return () => { on = false }
  }, [nonce, unlockNonce, vaultId])

  // The signer runs only while the ceremony panel is OPEN (active != null), not always-on on every
  // screen: an app-wide relay session on every navigation was churny and destabilized the vault
  // session. Scoped to the panel, both members open "Sign this payment" to seat + sign together.
  // Requires a browser-native (/net) vault, unlocked in this session; otherwise inert.
  // The share in this session is what the signer needs, so that is what it asks (`unlockedHere`), the
  // same question the panel asks; a creation puts the share there without the unlock screen.
  const unlocked = signerVault(!!active, IS_NET, vault, nonce)

  // MANUAL: this device contributes its share only for a payment its owner explicitly signed on
  // this screen. Approval (K4) is consent to the payment; signing is the act that spends, and it is
  // now a deliberate, per-payment click on every device - not something a present tab does silently.
  //
  // The owner signs a PROPOSAL, because that is what they see and click; the consent it gives covers
  // the first transaction this device clears for it (`consent` below).
  const activeIdRef = useRef<string | null>(null)
  // The open proposal's txid as the coordinator answers it: shown after a lapse only if this device signed it.
  const activeTxidRef = useRef<string | null>(null)
  activeTxidRef.current = active?.txid ?? null
  activeIdRef.current = active?.id ?? null
  // #281: what did the quorum actually approve, in the bytes the note is bound to?
  //
  // The device holds this locally and compares against the PCZT it is asked to sign, because the
  // party that assembles the PCZT is the party the check exists to distrust. Two halves:
  //
  //  - `approved`: the proposal's destinations, each unified address decoded to its raw Orchard
  //    receiver so it is comparable to an output's `recipient`.
  //  - `ourReceivers`: this vault's own receivers - the external receive address and the pinned
  //    internal change receiver. Change is the reason this is needed at all: every honest send
  //    returns the leftover to an address the device cannot derive, and without recognising it the
  //    gate reads the change of every legitimate payment as money going to a stranger.
  //
  // Null means "I could not work out what was approved", and the gate REFUSES on null. That is
  // deliberate: a device that does not know what was approved cannot confirm the request matches
  // it, and signing anyway is exactly the state #281 exists to end. The visible cost is that a
  // vault whose address or change receiver this device never recorded will not sign until it has -
  // which is why `getVault` records both on the first screen that reads the vault.
  const approvalRef = useRef<{ approved: ApprovedLine[]; ourReceivers: string[] } | null>(null)
  // The vault's own receivers on their own, as soon as the record gives them: the screen names the
  // vault's change from these, and it must not depend on the proposal fetch that can fail (#610).
  const ourReceiversRef = useRef<string[] | null>(null)
  useEffect(() => {
    let live = true
    approvalRef.current = null // a proposal change invalidates the old context immediately
    ourReceiversRef.current = null
    if (!active || !vault) return
    void (async () => {
      try {
        await ensureWasm() // the decode below is a WASM call (#483)
        // Both of the vault's own receivers from this device's record, never from the address the
        // coordinator serves now (#610 review): either one missing -> stay refusing, never guess.
        const ourReceivers = ourReceiversFrom((await listVaults()).find((v) => v.id === vault.id), uaReceiver)
        if (live) ourReceiversRef.current = ourReceivers
        const detail = await getProposalDetail(active.id, vault.id) // this signer's vault, never the shared selection
        if (!detail) { if (live) setPlanFailedId(active.id); return }
        // What the panel shows is what is compared below.
        let plan = readPlan(active.id, active, detail)
        let approved: ApprovedLine[] | null = null
        try { approved = plan && approvedLinesFor(plan, uaReceiver) } catch { plan = refusePlan(active.id) }
        if (live) { setPlanFailedId(null); setPlanRead({ id: active.id, plan }) }
        if (!approved || !ourReceivers) return // nothing to compare against -> keep refusing
        if (live) approvalRef.current = { approved, ourReceivers }
      } catch {
        if (live) setPlanFailedId(active.id)
        // A decode or fetch failure leaves the context null, and null refuses. Failing closed on a
        // money path is the whole point; a caught error must never widen what this device will sign.
      }
    })()
    return () => { live = false }
  }, [active, vault])

  /** Does this request pay exactly what the quorum approved? `unknown` until the context is known,
   *  and the machine refuses on anything but `match`, wording each refusal itself. */
  const decideApproval = useMemo(
    () => (outputs: PcztOutput[]): GateDecision => gateDecision(approvalRef.current, outputs),
    [],
  )

  // The owner's side of signing (owner-signing.ts, where it is tested): the consent a click gives
  // and this device's record of what it signed. One plain object held in a ref, never React state
  // copied into one, so the gate, the machine's claim and every render read the same thing.
  const owner = useRef(new OwnerSigning(browserRecordStore()))
  const vaultIdRef = useRef<string | null>(null)
  vaultIdRef.current = vault?.id ?? null
  // A second transaction for an approval this device already signed, refused: what the panel tells
  // its owner (until when the first stays valid) before they may sign again knowing it.
  const [signedBefore, setSignedBefore] = useState<{ proposal: string; firstExpiry: number; firstUntil: number; untilHeight: number | null; byEpoch: boolean; lapsedAt?: number | null; lapsedTxid?: string | null; lapsedOf?: { k: number; n: number }; sameOutputs?: boolean; sameAt?: number } | null>(null)
  const gate = useMemo(
    () => makeSigningGate({
      mode: () => 'manual',
      isApproved: () => true,
      // The owner's own signature, within the owner's own window. Which transaction it covers is the
      // machine's claim, after its own checks: the wire's sighash is not checked yet here, and a
      // transaction refused there must be said, not left waiting.
      isArmed: () => owner.current.allows(activeIdRef.current) && !deviceRefusal(vaultIdRef.current),
    }),
    [],
  )
  // The machine claims the transaction it cleared. A refused claim spends the click: this device
  // stops reading as signed, so its owner can sign again after checking the book (the panel says so).
  const claim = useMemo(
    () => async (sighashHex: string, expiry: number) => {
      // Which vault and proposal this is, read now: the member may move to another one while the key
      // below is computed, and its consent must not be bound to this transaction.
      const vaultId = vaultIdRef.current ?? ''
      const proposalId = activeIdRef.current
      // What the transaction pays, as the gate just matched it: recognises the same payment under a new
      // proposal id until approvals are bound to content (#567).
      const approved = approvalRef.current?.approved
      const paid = approved && approved.length ? await paidKey(approved) : undefined
      const r = await owner.current.claim(vaultId, proposalId, sighashHex, expiry, paid)
      if (r !== 'ok') { setArmedProposal(null); setArmedAt(null) }
      const last = owner.current.lastSecond
      // The machine read this transaction, so the WASM is ready. The time was computed by WASM, by the
      // same rule that made the decision (with the earlier transaction's branch, so an upgrade that ends
      // it is counted), so the screen says exactly when this warning stops.
      // The machine words this one itself: a record it could not read is not a second transaction.
      if (r === 'unreadable') throw new Error('[unreadable] this device could not read what it signed')
      if (r === 'second' && last) setSignedBefore({ proposal: last.proposal, firstExpiry: last.firstExpiry, firstUntil: last.firstUntil, untilHeight: last.untilHeight, byEpoch: last.byEpoch, lapsedAt: null, sameOutputs: !!last.sameOutputs, sameAt: last.sameAt })
      // Every earlier attempt lapsed: asked the same way, worded for what this device cannot know (A1).
      const lapsed = owner.current.lastLapsed
      if (r === 'lapsed' && lapsed) {
        const at = lapsed.earlier.length ? Math.max(...lapsed.earlier) : 0
        // A txid handed to the device is shown only when it is one this device signed (R5): the
        // coordinator cannot make the screen point at another transaction.
        const cand = activeTxidRef.current
        const ours = cand ? await txidIsOurs(cand, lapsed.hashes ?? []) : false
        setSignedBefore({ proposal: lapsed.proposal, firstExpiry: at, firstUntil: 0, untilHeight: null, byEpoch: false, lapsedAt: at, lapsedTxid: ours ? cand : null, lapsedOf: { k: ours ? 1 : 0, n: lapsed.earlier.length }, sameOutputs: !!lapsed.sameOutputs, sameAt: lapsed.sameAt })
      }
      return r === 'ok'
    },
    [],
  )
  // Before this device's share leaves: written down, or no share. A failure that spent the click
  // (owner-signing.ts) ends the arming too, as a refused claim does: the screen stops reading as
  // signed, and this device stops counting itself for a send it would not sign (the room still
  // counts it until its window ends). The refusal asks for a reload; the owner signs again after it.
  const record = useMemo(
    () => async (sighashHex: string, expiry: number, branch: number) => {
      try {
        await owner.current.record(sighashHex, expiry, branch)
      } catch (e) {
        if (!owner.current.allows(activeIdRef.current)) { setArmedProposal(null); setArmedAt(null) }
        throw e
      }
    },
    [],
  )
  // Another device's live withdrawal says the send went nowhere: this device's click ends with it,
  // and the next transaction needs its owner's new signature. The record stays.
  const endConsent = useMemo(
    () => () => { owner.current.withdraw(); setArmedProposal(null); setArmedAt(null) },
    [],
  )
  // Let the arming expire on its own, so the screen and the gate agree: the button comes back and
  // the share stops counting at the same moment, with no stale "you signed" left on screen.
  useEffect(() => {
    if (armedAt === null) return
    const left = ARM_TTL_MS - (Date.now() - armedAt)
    const clear = () => { owner.current.withdraw(); setArmedProposal(null); setArmedAt(null) }
    if (left <= 0) { clear(); return }
    const id = window.setTimeout(clear, left)
    return () => window.clearTimeout(id)
  }, [armedAt])

  // The vault's own receivers, from this device's record (the same list the gate decides change by).
  const ourReceivers = useMemo(() => () => ourReceiversRef.current, [])
  const bg = useBackgroundSigner(unlocked, gate, decideApproval, claim, record, endConsent, ourReceivers)

  // A later reading refused what this device signed for: it stops counting itself as signed, once.
  // The room hears this only from the seat named to send; the others count it until the window closes.
  const activeId = active?.id
  const unarm = bg.unarm
  useEffect(() => {
    if (!activeId || armedProposal !== activeId || planRead?.id !== activeId || planRead.plan !== null) return
    owner.current.withdraw()
    setArmedProposal(null)
    setArmedAt(null)
    void unarm(activeId)
  }, [activeId, armedProposal, planRead, unarm])

  // Scope the signer to the payment on screen. Without this the room's whole history counts: it is
  // permanent, so the previous payment's signatures replayed as a full quorum for the new one.
  const setProposal = bg.setProposal
  useEffect(() => {
    setProposal(active?.id ?? null)
  }, [active?.id, bg.ready, setProposal])

  const value: VaultSignerCtx = {
    bg,
    vault,
    threshold: vault?.threshold ?? 0,
    myName,
    active,
    // Closing and reopening the SAME payment must not un-sign you: only a different payment
    // starts over. (A full reload does clear it - the share is session-scoped too, so that path
    // goes back through the passphrase and the signature is offered again.)
    open: (p: Proposal) => {
      owner.current.open(p.id)
      // The same payment reopened (after "Open the book") keeps what the confirm will say.
      setSignedBefore((cur) => (cur && cur.proposal === p.id ? cur : null))
      setArmedProposal((cur) => {
        if (cur === p.id) return cur
        setArmedAt(null)
        return null
      })
      setActive(p)
    },
    close: () => setActive(null),
    reseat: () => setNonce((n) => n + 1),
    armed: !!active && armedProposal === active.id && !(planRead?.id === active.id && planRead.plan === null),
    unarmActive: async (code?: FailureCode) => {
      if (!active) return
      owner.current.withdraw()
      setArmedProposal(null)
      setArmedAt(null)
      await bg.unarm(active.id, code)
    },
    armedUntil: armedAt === null ? null : armedAt + ARM_TTL_MS,
    plan: active && planRead?.id === active.id ? planRead.plan : undefined,
    planFailed: !!active && planFailedId === active.id,
    isOurReceiver: (recipient) => paysOurselves(recipient, ourReceiversRef.current),
    signedBefore: signedBefore && active && signedBefore.proposal === active.id ? signedBefore : null,
    armActive: async (opts?: { again?: boolean }) => {
      if (!active) return
      // A device the coordinator refused, or whose vault's receivers it has not verified, cannot sign
      // what it would be counted for, so it does not say it will.
      if (!mayContribute((await listVaults()).find((v) => v.id === vaultIdRef.current), deviceRefusal(vaultIdRef.current))) {
        bg.sayError(translateStatic('signing.notRegistered'))
        return
      }
      // Arm BEFORE announcing, so a request that lands the instant the room hears us is already
      // allowed through the gate. Then re-drive the signer in case the request arrived first.
      const now = Date.now()
      owner.current.give(active.id, now, { again: !!opts?.again })
      setSignedBefore(null)
      bg.clearError()
      setArmedProposal(active.id)
      setArmedAt(now)
      // The same instant goes into the room, so this device's window and the room's count start from
      // one clock read; with clocks that agree they also close together (#626 review).
      await bg.arm(active.id, now)
      await bg.retry()
    },
  }
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
