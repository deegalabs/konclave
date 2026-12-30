import { useEffect, useRef, useState } from 'react'
import { SkeletonDetail } from '../skeleton'
import ReadState from '../ReadState'
import type { ReadFailureInfo } from '../read-failure'
import { usePoll } from '../usePoll'
import { useVaultBalance } from '../useVaultBalance'
import { Link, useLocation } from 'react-router-dom'
import { Secret, SentenceWithSecret, SECRET_MARK, Dialog } from '../components'
import { PageHeader } from '../page'
import { Identicon, seedForName } from '../avatar'
import { explorerTxUrl, fmtZecExact, fmtDateTime, expiryLabel } from '../format'
import CopyButton from '../CopyButton'
import { settlementOf, isConfirmed } from '../settlement'
import { estimatorOf, useFeeEstimate } from '../fee-estimate'
import { costZat } from '../proposal-cost'
import { useT, useTr, useI18n } from '../i18n'
import { useToast } from '../toast'
import {
  getProposalDetail, proposalReadFailure, getProposals, getVault, voteProposal, sendProposal, shortAddr, humanError, getBalance, vaultRefusalText, settleProposal,
  readTransactions, IS_NET, mySeat, ACTING_KEYS, SEND_UNCLEAR, type Proposal, type PayrollLine, type WalletTx, type Book,
} from '../api'
import { getSelectedVault, pinnedAnswer } from '../shown-vault'
import { useVaultReadable } from '../vault-readable'
import { readPlan } from '../approved-payment'
import { proposalName } from '../proposal-name'
import { approvalsShown, hasVoted, myUncounted, people, stancesKnown } from '../stance'
import { useVaultSigner } from '../VaultSigner'
import { useProposer } from '../use-proposer'
import { UnusualNote } from '../UnusualNote'
import { ProposalError } from '../SendError'
import type { Shortfall } from '../shortfall'
import { useUnusual } from '../useUnusual'
import { sendPendingOf, isOpen, heldNoticeKey, settleRefusalOf, settledNoteOf, stateOf, proposalStampKeyOf, PAST_DEADLINE_KEY } from '../desk'

export default function Proposal() {
  const t = useT()
  const toast = useToast()
  // What the vault actually holds, so the cost of this proposal can be stated against it. Approval
  // is consent, not spending, so a short balance never blocks the vote - but it must be visible:
  // the fee on a small payroll was five times the payment and appeared nowhere on this screen.
  // The chain tip and the vault's transactions, so a sent payment can say how many blocks sit on
  // top of it. Confirmation is a fact about the chain, derived in settlement.ts, never read from
  // the proposal's state.
  const [tip, setTip] = useState<number | undefined>(undefined)
  // undefined = not read yet, null = could not be read, a list = what the wallet knows.
  const [txs, setTxs] = useState<WalletTx[] | null | undefined>(undefined)
  const { locale } = useI18n()
  const tr = useTr()
  const loc = useLocation() as { state?: { id?: string } }
  const { open: openSigning } = useVaultSigner()
  const [p, setP] = useState<Proposal | null>(null)
  const [pid, setPid] = useState<string | null>(null)
  const [lines, setLines] = useState<PayrollLine[]>([])
  const [threshold, setThreshold] = useState(2)
  const feeEstimate = useFeeEstimate()
  const [rosterDiffers, setRosterDiffers] = useState(false)
  const [members, setMembers] = useState<string[]>([])
  // The vault's id and member list, for each person's face (#315).
  const [who, setWho] = useState<{ vaultId: string; list: { name: string }[] } | null>(null)
  const [loading, setLoading] = useState(true)
  // Why the proposal could not be read, or null: a read that failed is not a proposal that is not there.
  const [unread, setUnread] = useState<ReadFailureInfo | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  // The vault this screen opened on, pinned once: the selection is shared by every tab of the browser.
  const [pinned] = useState(() => getSelectedVault())
  // The vault a vote is for: the pinned one, or (no selection: the local bridge) the one it answered for.
  // A vote waits for it, so it is never cast for a vault that is not yet known.
  const voteVault = pinned ?? who?.vaultId ?? null
  // The name THIS device votes under: the seat's served name, from the one reader a proposal uses
  // (#591), never the stored `myName`, which keeps the old name after a rename on another device
  // (#660). A device may only ever cast its OWN vote (never another member's).
  const { acting, name: me } = useProposer(voteVault ? { id: voteVault } : null, 'vote')
  // `shortfall` travels beside the text, so the page can veil its figures (#1016).
  const [failed, setFailed] = useState<{ text: string; shortfall?: Shortfall } | null>(null)
  const setError = (text: string | null, shortfall?: Shortfall) => setFailed(text === null ? null : { text, shortfall })
  const [sending, setSending] = useState<null | 'dry' | 'real'>(null)
  const [dryOk, setDryOk] = useState<string | null>(null)
  const [confirmSend, setConfirmSend] = useState(false)
  // A check of the network for a held send is running (it asks the wallet and can take a while).
  const [checking, setChecking] = useState(false)
  // What the last check found, said in a status line the member lands on: the screen changes under
  // them when a send is closed or still held, and a toast alone is gone before it is read.
  // A refusal note belongs to the held send it answered and is shown only beside the held notice.
  // What a settle released is kept as what the settle said, not as text: it is worded when it is shown
  // (`settledNoteOf`), by what the screen offers at that moment, so it never promises Send beside a
  // payment that is no longer offered.
  type Note = { kind: 'refusal'; text: string } | { kind: 'released'; found: { byEpoch?: boolean; heldUntil?: number } }
  const [note, setNote] = useState<Note | null>(null)
  const noteRef = useRef<HTMLDivElement>(null)
  useEffect(() => { if (note) noteRef.current?.focus() }, [note])
  useEffect(() => {
    if (!p || !note) return
    if (note.kind === 'refusal' ? !sendPendingOf(p) : !!sendPendingOf(p)) setNote(null)
  }, [p, note])
  const releasedTextFor = (found: { byEpoch?: boolean; heldUntil?: number }, offersSend: boolean, q?: typeof p) => {
    const n = settledNoteOf(found, q ?? undefined, offersSend)
    return t(n.key, n.vars)
  }
  // The deadline note takes focus when Send leaves the screen under the member's hands: only when focus
  // was on Send or in its dialog, so a member reading elsewhere on the page is not moved.
  const sendWasShown = useRef(false)
  const focusWasOnSend = useRef(false)
  useEffect(() => {
    const track = (e: Event) => { focusWasOnSend.current = e.target instanceof Element && !!e.target.closest('[data-send-area], .modal-overlay') }
    document.addEventListener('focusin', track)
    document.addEventListener('pointerdown', track)
    return () => { document.removeEventListener('focusin', track); document.removeEventListener('pointerdown', track) }
  }, [])
  const deadlineRef = (el: HTMLDivElement | null) => {
    if (!el || !sendWasShown.current) return
    sendWasShown.current = false
    const wasOnSend = focusWasOnSend.current
    focusWasOnSend.current = false
    if (wasOnSend && (!document.activeElement || document.activeElement === document.body)) el.focus()
  }
  // Re-render when the deadline passes, so Send does not outlive it on an open screen. The deadline
  // second still belongs to the approval (`expiredByClock`), so the first moment past it is the next one.
  const [, setTick] = useState(0)
  const deadline = p?.expiry_unix
  useEffect(() => {
    const ms = deadline ? (deadline + 1) * 1000 - Date.now() : 0
    if (ms <= 0 || ms > 2 ** 31 - 100) return
    const id = setTimeout(() => setTick((n) => n + 1), ms + 50)
    return () => clearTimeout(id)
  }, [deadline])
  // What this device sent says so where the eye is: focus moves to the confirmation.
  const sentRef = useRef<HTMLDivElement>(null)
  useEffect(() => { if (wentOut.current && (p?.state === 'sent' || p?.state === 'confirmed')) sentRef.current?.focus() }, [p?.state])
  // Locked: the reads would 401 and the proposal would read as not there. Nothing is read until the
  // passphrase lands, and then the screen reads once (#439).
  const readable = useVaultReadable()
  // The book read with the proposal when it opened (the web), for the note; the poll does not replace
  // it, since the note reads once per proposal (#970).
  const [book, setBook] = useState<Book | undefined>(undefined)
  const unusual = useUnusual(readable ? p : null, lines, book)

  // Set once this screen has seen its payment leave: a read that started before the send, or a
  // record the bridge could not write, never shows it as sendable again here. Every read of the
  // proposal goes through `mayReplace`, the first load and the poll alike.
  const wentOut = useRef(false)
  const mayReplace = (q: { state: string } | null | undefined) => !wentOut.current || (!!q && ['sent', 'confirmed'].includes(q.state))
  useEffect(() => {
    if (!readable) return
    let on = true
    void (async () => {
      const v = pinnedAnswer(pinned, await getVault())
      if (on && v) {
        setThreshold(v.threshold)
        setMembers(v.member_list.map((m) => m.name))
        setWho({ vaultId: v.id, list: v.members_read === false ? [] : v.member_list })
        setRosterDiffers(!!v.roster_differs)
      }
      let id = loc.state?.id
      if (!id) {
        const list = await getProposals()
        id = (list?.find((x) => x.state === 'awaiting') ?? list?.[0])?.id
      }
      const detail = id ? await getProposalDetail(id) : null
      // Built here, in the same batch as the proposal; a book that cannot be built is left to the
      // note's own read.
      let opened: Book | undefined
      try { opened = detail?.book?.() } catch { opened = undefined }
      if (on && mayReplace(detail?.proposal)) {
        setBook(opened)
        setPid(id ?? null)
        setP(detail?.proposal ?? null)
        setLines(detail?.lines ?? [])
        setUnread(detail ? null : proposalReadFailure(id ?? null))
        setLoading(false)
      }
    })()
    return () => { on = false }
  }, [loc.state, attempt, readable])

  // Live refresh: re-fetch the proposal so approvals/refusals from other members appear on their own
  // without a manual reload. Paused while the tab is hidden; suspended for a terminal proposal and
  // while THIS device is mid-action (voting/sending). (#123)
  //
  // `sent` IS terminal here, and the comment this replaces said the opposite: "a Sent proposal
  // flips to Confirmed". It does not. `HelperProposal::recompute` early-returns on `"sent"` and
  // nothing in the coordinator ever writes `"confirmed"`, so the poll ran every 8 seconds for as
  // long as the screen stayed open, waiting for a transition that cannot happen - a request every
  // 8s per open tab, at a service with no rate limit (#558).
  //
  // Confirmation is not lost by stopping: it is a fact about the CHAIN, and `settlement.ts` derives
  // it from the transaction list. Polling the proposal for it was asking the wrong source.
  const terminal = !!p && ['sent', 'confirmed', 'rejected', 'expired', 'cancelled', 'superseded'].includes(p.state)
  usePoll(() => {
    if (busy || sending || checking) return
    void (async () => {
      const detail = pid ? await getProposalDetail(pid) : null
      if (detail?.proposal && mayReplace(detail.proposal)) { setP(detail.proposal); setLines(detail.lines ?? []) }
    })()
  }, 8000, !!pid && !terminal)

  // The spendable figure the shortfall is measured against, refreshed on the shared cadence while the
  // proposal is open: it was read once, so funds that arrived later still showed as missing (and a
  // failed first read showed no shortfall until a reload).
  const { bal } = useVaultBalance({ vaultId: pinned ?? undefined, enabled: readable && !terminal })
  const spendableZat = bal ? bal.spendable_zat ?? bal.total_zat ?? null : null
  useEffect(() => { if (typeof bal?.chain_tip_height === 'number') setTip(bal.chain_tip_height) }, [bal])

  // Only a sent payment has a block to count. The count is the tip minus that block, so the list
  // and the tip are read TOGETHER: once per sent proposal, then once a minute while the screen is
  // open. The tip used to come from the one balance read at mount, so the list moved and the
  // count did not (#760).
  const sentTxid = p?.state === 'sent' || p?.state === 'confirmed' ? p.txid : undefined
  const readChain = async (first: boolean, live: () => boolean) => {
    const [list, b] = await Promise.all([readTransactions(), getBalance()])
    if (!live()) return
    // A list that could not be read is said on the first read; on a later one the last list stays.
    if (Array.isArray(list)) setTxs(list)
    else if (first) setTxs(null)
    if (b?.configured && typeof b.chain_tip_height === 'number') setTip(b.chain_tip_height)
  }
  useEffect(() => {
    if (!sentTxid) return
    let on = true
    void readChain(true, () => on)
    return () => { on = false }
    // readChain is recreated each render; the read it runs depends on sentTxid alone.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sentTxid])
  usePoll(() => { void readChain(false, () => true) }, 60_000, !!sentTxid)

  async function vote(approve: boolean) {
    if (!p) return
    // A device casts ONLY its own vote (`me`). Never let a proposer/device vote as another member.
    // Whether it still may is the coordinator's counted stance (#575), not a name in a list.
    if (!stancesKnown(p)) return
    const who = me && members.includes(me) && !hasVoted(p, { seat: mySeat(voteVault ?? undefined), name: me }) ? me : ''
    if (!who) { setError(acting && !acting.ok ? t(ACTING_KEYS[acting.why]) : t('proposal.errNoVoter')); return }
    setError(null); setBusy(true)
    const res = await voteProposal(voteVault, p.id, approve)
    setBusy(false)
    if (res.ok) {
      setP(res.proposal)
      // The row updates in place, so the change is easy to miss; the toast says it was recorded.
      toast.ok(approve ? t('toast.approved') : t('toast.refused'))
    } else {
      const msg = vaultRefusalText(t, res.error) ?? humanError(t, res.error, res.detail)
      setError(msg)   // stays on screen: this is the money path
      toast.err(msg)  // and is announced, in case the eye is elsewhere
    }
  }

  // Check the network for a send this device holds on record. It reads the wallet and settles the
  // record; it never builds, signs or broadcasts, so it has no confirmation of its own. What it finds
  // decides what the screen shows next: sent (the record says so), ready again (the send is settled
  // as dead and Send returns, with its own preview), or still held.
  async function checkNetwork() {
    // aria-disabled, not disabled, so focus stays on the button; the guard is what stops a second ask.
    if (!p || checking) return
    setError(null); setNote(null); setChecking(true)
    const res = await settleProposal(p.id)
    setChecking(false)
    if (!res.ok) {
      // A refusal says its own reason: "check again later" is true of only one of them.
      const refusal = settleRefusalOf(res)
      if (refusal) setNote({ kind: 'refusal', text: t(refusal.key, refusal.vars) })
      else setError(humanError(t, res.error, res.detail))
      return
    }
    const q = res.proposal
    // Done, but the payment could not be read back: say so, and let a reload show where it stands.
    if (!q && !res.txid && res.unread) { setNote({ kind: 'refusal', text: t('proposal.settledUnread') }); return }
    if (q && (q.state === 'sent' || q.state === 'confirmed')) { wentOut.current = true; setP(q); toast.ok(t('toast.foundOnNetwork')); if (res.recordError) setError(t('proposal.sentNotRecorded')); return }
    if (res.txid) {
      wentOut.current = true
      setP({ ...(q ?? p), state: 'sent', txid: res.txid, send_pending: undefined })
      toast.ok(t('toast.foundOnNetwork'))
      if (res.recordError) setError(t('proposal.sentNotRecorded'))
      return
    }
    if (q) {
      // The send was found dead and its record closed: say so before Send comes back, since Send is
      // what the member looks for, and the change of state is otherwise silent. Said once, in the
      // note that takes focus; the toast would say it a second time.
      setP(q)
      if (!sendPendingOf(q)) setNote({ kind: 'released', found: { byEpoch: res.byEpoch, heldUntil: res.heldUntil } })
    }
  }

  async function send(dryRun: boolean) {
    if (!p) return
    // Send follows the deadline at the moment it is asked for, as the screen does.
    if (!isOpen(p)) { setConfirmSend(false); setError(null); setNote(null); return }
    setError(null); setNote(null); setDryOk(null); setSending(dryRun ? 'dry' : 'real')
    const res = await sendProposal(p.id, dryRun)
    setSending(null)
    if (!res.ok) {
      // #1053: a line is named only if the proposal has it.
      // The plan this page shows, read the one way (`readPlan`); no plan names no line.
      const shown = readPlan(p.id, p, { proposal: p, lines })
      const expired = res.expired && { refusal: res.expired, lines: shown?.kind === 'payroll' ? shown.lines.length : 0 }
      setError(humanError(t, res.error, res.detail, undefined, expired), res.shortfall)
      return
    }
    // What was asked decides a dry run. A real send answered as a dry run is not known to have
    // left or to have stayed, so it is said as unclear, never as a practice run.
    if (dryRun) {
      setDryOk(res.sighash ?? t('proposal.validSignature'))
      return
    }
    if (res.dryRun) { setError(humanError(t, SEND_UNCLEAR)); return }
    // The bridge answered 200: the payment went out. A proposal it could not mark sent still reads
    // as it did, so the txid alone decides that this one is sent, and the missing record is said.
    const recorded = !!res.proposal && (res.proposal.state === 'sent' || res.proposal.state === 'confirmed')
    const txid = res.txid?.trim() || (recorded ? res.proposal?.txid ?? undefined : undefined)
    if (recorded && !res.recordError) { wentOut.current = true; setP(res.proposal!); return }
    if (!txid) { setError(humanError(t, SEND_UNCLEAR)); return }
    wentOut.current = true
    setP({ ...(res.proposal ?? p), state: res.proposal?.state === 'confirmed' ? 'confirmed' : 'sent', txid })
    setError(t('proposal.sentNotRecorded'))
  }

  if (loading) {
    return (<><main className="page narrow"><PageHeader title={t('proposal.loading')} /><SkeletonDetail rows={4} amount /></main></>)
  }
  if (!p && unread) {
    return (<><main className="page narrow"><PageHeader title={t('proposal.unreadTitle')} />
        <ReadState title={t('proposal.unreadTitle')} failure={unread} attempt={attempt} onRetry={() => { setLoading(true); setAttempt((a) => a + 1) }} />
      </main></>)
  }
  if (!p) {
    return (<><main className="page narrow"><PageHeader title={t('proposal.noneTitle')} />
        <div className="hint">{t('proposal.noneBody')} <Link className="link" to="/pay">{t('proposal.proposePaymentLink')}</Link></div>
      </main></>)
  }

  const pending = sendPendingOf(p)
  const stampKeyOf = proposalStampKeyOf(p)
  const stampClass = pending ? 'st-pending' : 'st-' + stateOf(p)
  // What a held send shows: the notice, the txid if there is one, and the check. No Send here: the
  // network is checked first, and Send returns only once the record is settled.
  const heldBlock = pending && (
    <>
      <div className="confirm mt pending" role="status">
        {t(heldNoticeKey(p) ?? 'proposal.sendPending')}
      </div>
      {pending.txid && (
        <div className="p-meta mt">
          <div>{t('proposal.txid')}</div>
          <div className="mt-xs"><code>{pending.txid}</code></div>
          <div className="mt-xs"><a className="link" href={explorerTxUrl(pending.txid)} target="_blank" rel="noreferrer">{t('proposal.viewExplorer')}</a></div>
        </div>
      )}
      {note?.kind === 'refusal' && <div className="hint warn mt" role="status" tabIndex={-1} ref={noteRef}>{note.text}</div>}
      <div className="btns mt">
        <button className="btn" onClick={() => void checkNetwork()} aria-disabled={checking} aria-describedby="check-means">
          {checking ? t('proposal.checkingNetwork') : t('proposal.checkNetwork')}
        </button>
      </div>
      <p className="hint mt-sm" id="check-means">{t('proposal.checkNetworkMeans')}</p>
    </>
  )
  const plan = readPlan(p.id, p, { proposal: p, lines })
  if (!plan) {
    const done = p.state === 'sent' || p.state === 'confirmed'
    const canRefuse = p.state === 'awaiting' && isOpen(p) && stancesKnown(p) && !!me && members.includes(me) && !hasVoted(p, { seat: mySeat(voteVault ?? undefined), name: me })
    return (<><main className="page narrow">
        <PageHeader back={{ to: '/proposals', label: t('proposals.title') }} title={t('proposal.planRefusedTitle')}
          actions={<span className={'stamp ' + stampClass}>{t(stampKeyOf)}</span>} />
        <div className="hint warn" role="alert">{t(done ? 'proposal.planRefusedSent' : 'proposal.planRefusedBody')}</div>
        {/* Enough to name this proposal to the others, and no amount or destination. */}
        <dl className="p-facts">
          <div><dt>{t('proposal.factCreated')}</dt><dd className="mono">{fmtDateTime(p.created_at, locale)}</dd></div>
          <div><dt>{t('proposal.factProposer')}</dt><dd>{p.proposer}</dd></div>
          {p.txid && <div><dt>{t('proposal.factTxid')}</dt><dd className="mono addr-full"><span>{p.txid}</span></dd></div>}
        </dl>
        {heldBlock}
        {!pending && note?.kind === 'released' && <div className="hint mt" role="status" tabIndex={-1} ref={noteRef}>{releasedTextFor(note.found, false, p)}</div>}
        {canRefuse && <div className="btns mt"><button className="btn" onClick={() => vote(false)} disabled={busy || !voteVault}>{t('proposal.refuse')}</button></div>}
        {failed && <div className="hint err mt" role="alert" aria-atomic="false"><ProposalError {...failed} /></div>}
      </main></>)
  }
  // Exact, never rounded to four places: the fee and total beside it are exact, and the signing
  // panel reads the same figure (#777). The amount sent was never affected by the display.
  const val = fmtZecExact(plan.totalZat / 1e8)
  const single = plan.kind === 'payment' ? plan.lines[0] : undefined
  const dest = single ? shortAddr(single.address) : '-'
  const isPayroll = plan.kind === 'payroll'
  // The one estimate (`fee-estimate.ts`, read from the device's rule), the same figure the payment
  // and payroll screens reserved with (#692). Not shown while it is unknown, never guessed.
  const feeEstimator = estimatorOf(feeEstimate)
  const cost = (() => {
    const amountZat = plan.totalZat
    // The one addition (`costZat`). Lines not read (none) is unknown, never one destination: that
    // would show the floor as the fee of a payroll whose size is not known.
    const totalZat = costZat(amountZat, plan.lines.length, feeEstimator)
    if (totalZat === null) return null
    const feeZat = totalZat - amountZat
    const short = spendableZat === null ? 0 : Math.max(0, totalZat - spendableZat)
    return { feeZat, totalZat, short }
  })()

  const isAwaiting = p.state === 'awaiting'
  const isReady = p.state === 'ready'
  // Send is offered by the rule the list uses: a ready payment past its deadline is not offered.
  const open = isOpen(p)
  const canSend = isReady && !pending && open
  if (canSend) sendWasShown.current = true
  // The confirmation belongs to the Send it was opened from: when Send is not offered, it is closed, so it is never back without a click.
  if (confirmSend && !canSend) setConfirmSend(false)
  // What a settle released, worded for what the screen offers now.
  const releasedText = note?.kind === 'released' ? releasedTextFor(note.found, canSend, p) : null
  const isRejected = p.state === 'rejected'
  // The word is the one the stamp and the list use (`stateOf`). A ready payment past its deadline says it in its own note, so no second box.
  const isExpired = stateOf(p) === 'expired' && !isReady
  const isSent = p.state === 'sent' || p.state === 'confirmed'
  const isTerminalBad = isRejected || isExpired || p.state === 'cancelled'

  // Title carries meaning (what/referente), not just a stamp.
  const eyebrow = isPayroll ? t('kind.payroll') : t('kind.payment')
  const title = proposalName({ title: p.title, memo: plan.memo }, isPayroll ? t('kind.payroll') : t('proposal.paymentTo', { dest }))
  // The payment's destination is stated in full in the facts below, so the subtitle does not repeat it shortened.
  const subtitle = isPayroll ? t('proposal.payrollSubtitle', { n: plan.lines.length }) : ''

  // State trail: Approval → Signature → Sent (null while terminal-negative).
  const trailIdx = stateOf(p) === 'expired' ? null : isAwaiting ? 0 : isReady ? 1 : isSent ? 2 : null

  // Everyone involved, with their stance - people, not a mono string.
  // One row per seat the coordinator reports (#575): two seats under one name are two people.
  // An older coordinator sends no stances (#575): no rows, and no vote, rather than everyone pending.
  const known = stancesKnown(p)
  const everyone = known ? people(p, members) : []
  const stance = (s: (typeof everyone)[number]) => {
    const m = s.name
    if (!s.counted && s.stance !== 'none') {
      return { cls: '', label: t(s.stance === 'approved' ? 'proposal.stanceUncounted' : 'proposal.stanceUncountedRefused') }
    }
    if (s.stance === 'approved') return { cls: 'ok', label: m.trim() === p.proposer.trim() ? t('proposal.stanceProposedApproved') : t('proposal.stanceApproved') }
    if (s.stance === 'refused') return { cls: 'no', label: t('proposal.stanceRefused') }
    // Once it went out, a member who did not take part was not needed, not still awaited (SIGNER-SEAT1).
    if (p.state === 'sent' || p.state === 'confirmed') return { cls: '', label: t('proposal.stanceNotNeeded') }
    return { cls: '', label: t('proposal.stanceAwaiting') }
  }

  return (
    <>
      <main className="page narrow">
        {rosterDiffers && <p className="unlock-err" role="alert">{t('members.rosterDiffers')}</p>}
        <PageHeader
          back={{ to: '/proposals', label: t('proposals.title') }}
          eyebrow={eyebrow}
          title={title}
          subtitle={<>{subtitle}{single?.isPublic && <span className="hint warn"> {t('proposal.publicDestSuffix')}</span>}</>}
          actions={<span className={'stamp ' + stampClass}>{t(stampKeyOf)}</span>}
        />

        <div className="steps ptrail">
          {[t('proposal.trailApproval'), t('proposal.trailSignature'), t('proposal.trailSent')].map((label, i) => (
            <span className="st-wrap" key={label}>
              {i > 0 && <span className="seg" />}
              <span className={'st' + (trailIdx !== null && i <= trailIdx ? ' on' : '')}><span className="pip" />{label}</span>
            </span>
          ))}
        </div>

        <div className="p-amt mt"><Secret><span>{val}</span></Secret> <span className="dim small">ZEC</span></div>

        {/* What this actually costs the vault. The amount alone is not the cost: on a small payroll
            the network fee was five times the payment and appeared nowhere, so people approved
            something the vault could not pay and only found out after everyone had signed. */}
        {/* Only while the payment can still be acted on. Once it is sent the vault has ALREADY paid
            it, so the balance is lower by exactly that much and the shortfall arithmetic turns into
            a lie: a confirmed payment on mainnet was still being told the vault could not afford it. */}
        {cost && open && !pending && (
          /* Exact, not rounded. These figures exist to be COMPARED - with each other and with the
             balance - and four decimals prints 0.00024 and 0.0002 identically, so the box would
             have said this takes 0.0002 out of a 0.0002 balance while warning it was short. */
          <div className={'p-cost' + (cost.short > 0 ? ' short' : '')}>
            <span className="p-cost-line">
              <span className="p-cost-k">{t('proposal.costFee')}</span>
              <span className="p-cost-v num">+ <Secret sm label={t('proposal.costFee')}>{fmtZecExact(cost.feeZat / 1e8)}</Secret> ZEC</span>
            </span>
            <span className="p-cost-line">
              <span className="p-cost-k">{t('proposal.costTotal')}</span>
              <span className="p-cost-v num"><b><Secret sm label={t('proposal.costTotal')}>{fmtZecExact(cost.totalZat / 1e8)}</Secret> ZEC</b></span>
            </span>
            {cost.short > 0 && (
              <div className="hint warn mt-sm" role="status" aria-atomic="false">
                {/* aria-atomic false: the veil sits inside this live region, and revealing must
                    announce the figure that changed, not re-read the whole warning (#1079). */}
                {/* The total less the shortfall is the vault's balance: veiled like the figures above (#1079). */}
                <SentenceWithSecret sentence={t('proposal.costShort', { short: SECRET_MARK })} sm label={t('proposal.costShortLabel')}>{fmtZecExact(cost.short / 1e8)}</SentenceWithSecret>
              </div>
            )}
          </div>
        )}

        {/* The facts the proposal already carries, said once and after the money: when, until when,
            to whom, and how far it is in the chain. */}
        <dl className="p-facts">
          <div><dt>{t('proposal.factCreated')}</dt><dd className="mono">{fmtDateTime(p.created_at, locale)}</dd></div>
          {(isAwaiting || (isReady && !pending)) && (
            <div><dt>{t('proposal.factDeadline')}</dt><dd className="mono">
              {p.expiry_unix ? <>{fmtDateTime(p.expiry_unix, locale)} <span className="dim">{expiryLabel(p.expiry_unix, t)}</span></> : t('proposal.noExpiry')}
            </dd></div>
          )}
          {single && (
            <div><dt>{t('proposal.factAddress')}</dt><dd className="mono addr-full"><span>{single.address}</span><CopyButton value={single.address} label={t('proposal.copyAddress')} /></dd></div>
          )}
          {isSent && (() => {
            // Loading is not "unconfirmed": say nothing until the list has answered.
            if (txs === undefined) return <div><dt>{t('proposal.factConfirmations')}</dt><dd className="mono dim">…</dd></div>
            const s = settlementOf(p, txs)
            const text = txs === null ? t('proposal.confirmationsUnknown')
              : !isConfirmed(s) ? t('proposal.confirmationsNone')
              : tip !== undefined && tip >= s.height ? (tip === s.height ? t('proposal.confirmationsOne') : t('proposal.confirmationsN', { n: String(tip - s.height + 1) }))
              : t('proposal.confirmedBlock', { h: String(s.height) })
            return <div><dt>{t('proposal.factConfirmations')}</dt><dd className="mono">{text}</dd></div>
          })()}
        </dl>
        {isPayroll && (
          <table className="tbl folha-read mt">
            <thead><tr><th>{t('proposal.colLabel')}</th><th>{t('proposal.colDest')}</th><th>{t('proposal.colValue')}</th><th>{t('proposal.colMemo')}</th></tr></thead>
            <tbody>
              {plan.lines.map((l, i) => (
                <tr key={i}>
                  <td>{l.label || '-'}</td>
                  <td className={'mono' + (l.isPublic ? ' seal-tx' : '')}>{shortAddr(l.address)}{l.isPublic ? ` · ${t('proposal.linePublic')}` : ''}</td>
                  <td className="num"><Secret sm><span>{fmtZecExact(l.amountZat / 1e8)}</span></Secret></td>
                  <td className="mono dim">{l.memo || '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {open && !pending && <UnusualNote state={unusual} lines={lines} />}

        <div className="who-head">
          <span className="klab">{t('proposal.approvals')}</span>
          <span className="who-prog">{p.approvals_count !== null && <span className="prog">{Array.from({ length: threshold }, (_, i) => <i key={i} className={i < (p.approvals_count ?? 0) ? 'on' : ''} />)}</span>} <b>{t('proposal.ofN', { count: approvalsShown(p), total: threshold })}</b></span>
        </div>
        <div className="people">
          {everyone.map((row, i) => {
            const s = stance(row)
            const m = row.name
            return (
              <div className="who-row" key={`${row.seat}:${m}:${i}`}>
                <Identicon seed={seedForName(who?.vaultId, who?.list, m)} size={30} />
                <span className="who-name">{m}</span>
                <span className={'who-st ' + s.cls}>{s.label}</span>
              </div>
            )
          })}
        </div>

        {isTerminalBad && (
          <div className="confirm mt">
            {isRejected && tr('proposal.terminalRejected')}
            {isExpired && tr('proposal.terminalExpired')}
            {p.state === 'cancelled' && tr('proposal.terminalCancelled')}
          </div>
        )}
        {/* A check that closed a dead send on a payment now read expired says so in the deadline's words. */}
        {isExpired && releasedText && note?.kind === 'released' && !note.found.byEpoch && <div className="hint warn mt" role="status" tabIndex={-1} ref={noteRef}>{releasedText}</div>}

        {isAwaiting && open && (() => {
          // Unknown (an older coordinator): no 'remaining' sentence, rather than one the app cannot back.
          const falta = p.approvals_count === null ? null : Math.max(0, threshold - p.approvals_count)
          // Authorization: this device may vote only for its own seat, and only while that seat is
          // still pending. The proposer already counts as an approval, so they are never pending
          // here (their approve control does not render).
          // By this device's seat when known (#575): two seats under one name are two members.
          const meId = { seat: mySeat(voteVault ?? undefined), name: me }
          const iAlreadyVoted = !!me && hasVoted(p, meId)
          const iAmPending = known && !!me && members.includes(me) && !iAlreadyVoted
          const iVotedUncounted = !!me && myUncounted(p, meId) !== null
          return (
          <>
            <div className="confirm mt">
              {p.approvals_count === null ? tr('proposal.awaitingIntroUnknown', { proposer: p.proposer, total: threshold }) : tr('proposal.awaitingIntro', { proposer: p.proposer, count: approvalsShown(p), total: threshold })}{' '}
              {falta === null ? null : falta > 0 ? tr(falta > 1 ? 'proposal.remainingMany' : 'proposal.remainingOne', { falta }) : tr('proposal.quorumReachedShort')}
            </div>
            {iAmPending ? (
              <>
                {/* Approving is not paying: the sentence sits where the button is, and the button is
                    described by it, so the two moments that move money are two sentences (#309). */}
                {iVotedUncounted && <p className="hint warn mt">{t('proposal.voteAgain')}</p>}
                <p className="hint mt" id="vote-means">{t('proposal.approveMeans')}</p>
                <div className="btns mt-sm">
                  <button className="btn ok" onClick={() => vote(true)} disabled={busy || !voteVault} aria-describedby="vote-means">{busy ? '…' : t('proposal.approve')}</button>
                  <button className="btn" onClick={() => vote(false)} disabled={busy || !voteVault}>{t('proposal.refuse')}</button>
                </div>
              </>
            ) : !known ? (
              <div className="hint warn mt">{t('proposal.voteUnknown')}</div>
            ) : (
              <div className="hint mt">{iAlreadyVoted ? t('proposal.alreadyVoted') : acting && !acting.ok ? t(ACTING_KEYS[acting.why]) : t('proposal.waitingMembers')}</div>
            )}
          </>
          )
        })()}

        {isReady && heldBlock}

        {isReady && !pending && !canSend && (
          // One line: what a settle just found, when it was said in the deadline's words, else the deadline's own note.
          <div className="hint warn mt" role="status" tabIndex={-1} ref={(el) => { noteRef.current = el; deadlineRef(el) }}>
            {releasedText && note?.kind === 'released' && !note.found.byEpoch ? releasedText : t(PAST_DEADLINE_KEY)}
          </div>
        )}

        {canSend && (
          <>
            {releasedText && <div className="hint mt" role="status" tabIndex={-1} ref={noteRef}>{releasedText}</div>}
            <div className="confirm mt quorum">
              {isPayroll ? tr('proposal.readyPayroll') : tr('proposal.readyPayment')}
            </div>
            {IS_NET ? (
              <>
                <div className="btns mt">
                  <button className="btn ok" onClick={() => openSigning(p)} aria-describedby="sign-means">
                    {t('signing.title')}
                  </button>
                </div>
                <p className="hint mt-sm" id="sign-means">{t('proposal.signMeans')}</p>
                <div className="hint mt-sm">{t('proposal.ceremonyNote')}</div>
              </>
            ) : (
              <>
                <div className="btns mt" data-send-area>
                  <button className="btn ok" onClick={() => setConfirmSend(true)} disabled={sending !== null} aria-describedby="sign-means">
                    {sending === 'real' ? t('proposal.signingSending') : (isPayroll ? t('proposal.signSendPayroll') : t('proposal.signSendPayment'))}
                  </button>
                  <button className="btn" onClick={() => send(true)} disabled={sending !== null} title={t('proposal.validateTitle')}>
                    {sending === 'dry' ? t('proposal.validating') : t('proposal.validateBtn')}
                  </button>
                </div>
                {dryOk && <div className="hint mt-sm ready">{t('proposal.dryOkPre')}{t('proposal.dryOkPost')}</div>}
                {/* One operator's confirm runs the whole ceremony here: no "last signature" to see. */}
                <p className="hint mt-sm" id="sign-means">{t('proposal.signBridgeMeans')}</p>
              </>
            )}
            <div className="hint mt-sm">{t('proposal.signNeverReassembles')}</div>
          </>
        )}

        {isSent && (
          <>
            <div className="confirm mt quorum" tabIndex={-1} ref={sentRef}>{tr('proposal.sentConfirm')}</div>
            {p.txid && (
              <div className="p-meta mt">
                <div>{t('proposal.txid')}</div>
                <div className="mt-xs"><code>{p.txid}</code></div>
                <div className="mt-xs"><a className="link" href={explorerTxUrl(p.txid)} target="_blank" rel="noreferrer">{t('proposal.viewExplorer')}</a></div>
                {/* The signing evidence that produced this txid lives one screen away; point at it. */}
                <div className="mt-xs"><Link className="link" to="/activity" state={{ tab: 'evidence', txid: p.txid }}>{t('proposal.viewEvidence')}</Link></div>
              </div>
            )}
          </>
        )}

        {failed && <div className="hint err mt" role="alert" aria-atomic="false"><ProposalError {...failed} /></div>}
      </main>

      {confirmSend && canSend && (
        <Dialog className="modal-overlay" cardClassName="modal-card danger" labelledBy="send-confirm-title" onClose={() => setConfirmSend(false)}>
          <span className="klab danger-lab">{t('proposal.confirmLabel')}</span>
          <h2 id="send-confirm-title" className="modal-h">{t('proposal.confirmTitle')}</h2>
          <div className="send-confirm-what">
            <strong className="scw-amt">{val} ZEC</strong>
            {isPayroll
              ? <span className="scw-kind"> · {t('kind.payroll')}</span>
              : <> <span aria-hidden="true">→</span> <code>{dest}</code></>}
          </div>
          <p className="modal-p">{t('proposal.confirmBody')}</p>
          <div className="btns right mt">
            <button className="btn ghost" onClick={() => setConfirmSend(false)}>{t('common.cancel')}</button>
            <button className="btn ok" onClick={() => { setConfirmSend(false); void send(false) }}>
              {t('proposal.confirmSend')}
            </button>
          </div>
        </Dialog>
      )}
    </>
  )
}
