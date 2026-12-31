import { destinationRefusalKey, useDestinationReader } from '../destination'
import { expiredOnScreen } from '../destination-expired'
import { useCallback, useEffect, useRef, useState } from 'react'
import { usePoll } from '../usePoll'
import { confirmingZatOf, freeZatOf, reservedZatOf, shortfallIsConfirming } from '../balance-parts'
import { isOpen } from '../desk'
import { SkeletonForm, SkeletonRows } from '../skeleton'
import { useNavigate, useOutletContext } from 'react-router-dom'
import type { VaultLockContext } from '../Layout'
import { Secret, Soon } from '../components'
import { PageHeader } from '../page'
import { payrollName, proposalName, titleProblem, PAYROLL_TITLE_MAX } from '../proposal-name'
import { MEMO_MAX, memoBytes } from '../memo'
import { amountAmbiguous, amountTyped, fmtZec, fmtZecExact, typedAmountZat, zatToZec } from '../format'
import { estimatorOf, useFeeEstimate } from '../fee-estimate'
import { costZat } from '../proposal-cost'
import { useT, useTr } from '../i18n'
import { useToast } from '../toast'
import {
  previewPayroll, createPayroll, getSelectedVault, getBeneficiaries, getLedger, getProposals, getProposalDetail, getVault, health, classifyAddress, addressRefusal, humanError, IS_NET, ACTING_KEYS,
  type Beneficiary, type Proposal, type PayrollLine,
} from '../api'
import { useProposer } from '../use-proposer'
import { ProposerNotice } from '../ProposerNotice'
import { clearPayrollDraft, draftKeptIn, readPayrollDraft, savePayrollDraft } from '../payroll-draft'
import { RecipientCombobox } from '../RecipientCombobox'
import { nextRecipient } from '../recipient-change'
import { useOwnAddress, type IsOwnAddress } from '../own-address'
import { pinnedAnswer } from '../shown-vault'
import { usdEnabled, setUsdEnabled, cachedRate, rateIsStale, fetchRate, zecToUsd, type Rate } from '../price'
import { proposeBlock, blockMessageKey, poolsOf } from '../propose-guard'
import { useVaultBalance } from '../useVaultBalance'


/** Two marks, kept apart (#332). `copied` says the line came from a previous payroll, and stays:
 *  it is what lets the sheet compare the line with the registry for as long as the line exists.
 *  `check` says its address has not been looked at yet, and goes when it is. */
export type Row = { label: string; address: string; value: string; memo: string; copied?: boolean; check?: boolean; vouched?: boolean; k?: string }
const emptyRow = (): Row => ({ label: '', address: '', value: '', memo: '' })
/** A line on screen carries `k`, its identity for React, never its index: a field keeps text of its
 *  own (the recipient search), so with an index key the line after a deleted one showed the deleted
 *  line's text over its own address. `keyed` is the one place a line gets it, run on every write to
 *  the sheet, so a line from any source (typed, restored, imported, copied, from the registry) has
 *  one, and a line that already has one keeps it. The draft is saved without it. */
type KeyedRow = Row & { k: string }
let rowSeq = 0
function keyed(rows: readonly Row[]): KeyedRow[] {
  return rows.map((r) => (typeof r.k === 'string' ? (r as KeyedRow) : { ...r, k: `r${++rowSeq}` }))
}
const shortAddrOf = (a: string) => (a.length > 18 ? `${a.slice(0, 8)}…${a.slice(-6)}` : a)
const rowEmpty = (r: Row) => !(r.address.trim() || r.value.trim() || r.label.trim() || r.memo.trim())

/** The sheet with one line per chosen person from the registry (name, address and memo; the value
 *  is typed). A person whose address is already on the sheet is skipped; a single trailing empty
 *  line is replaced rather than left above the new ones. Pure, exported for its test. */
export function withRegistryRows(rows: Row[], benefs: readonly Beneficiary[], ids: readonly string[]): Row[] {
  const onSheet = new Set(rows.map((r) => r.address.trim()).filter(Boolean))
  const added: Row[] = []
  for (const id of ids) {
    const b = benefs.find((x) => x.id === id)
    if (!b || onSheet.has(b.address.trim())) continue
    onSheet.add(b.address.trim())
    added.push({ label: b.name, address: b.address, value: '', memo: b.memo ?? '' })
  }
  if (added.length === 0) return rows
  const last = rows[rows.length - 1]
  const base = last && rowEmpty(last) ? rows.slice(0, -1) : rows
  return [...base, ...added]
}


const ISSUE_MEMO_LONG = 'payroll.issueMemoLong'

// A blocking problem with a row (null = ok); returns an i18n key. The public-address warning is
// separate (the memo placeholder says it). Exported for its test; it is pure.
export function rowIssue(r: Row, isOwn?: IsOwnAddress): string | null {
  if (!r.address.trim()) return 'payroll.issueEmpty'
  const k = classifyAddress(r.address.trim())
  // (#294): the coordinator refuses a line it cannot pay for the whole sheet. Said on the line,
  // before the sheet is composed, by the same rule the payment screen asks.
  const refused = addressRefusal(r.address.trim(), undefined, isOwn)
  // #1187: each case its own words, from one table shared with the payment field.
  if (refused) return destinationRefusalKey(refused, 'cell')
  if (amountAmbiguous(r.value)) return 'money.blockAmountAmbiguous'
  const zat = typedAmountZat(r.value)
  if (zat === null || zat <= 0) return 'payroll.issueInvalid'
  if (k === 'transparent' && r.memo.trim()) return 'payroll.issueMemoPublic'
  // #294: counted as it is sent. A longer one was refused only when the approved payroll was built.
  if (memoBytes(r.memo) > MEMO_MAX) return ISSUE_MEMO_LONG
  return null
}
const rowTouched = (r: Row) => !!(r.address.trim() || r.value.trim() || r.label.trim() || r.memo.trim())

/** The lines of a previous payroll as a fresh sheet: label, address, value and memo, each marked
 *  to be checked. Nothing else of the old document comes along. Pure, exported for its test. */
export function rowsFromPrevious(lines: readonly PayrollLine[]): Row[] {
  return lines.map((l) => ({ label: l.label ?? '', address: l.address, value: l.value_zec, memo: l.memo ?? '', copied: true, check: true }))
}

/** One line edited. The "check" mark goes only when the ADDRESS was touched: edited, or left
 *  after being looked at (an empty patch, sent on blur). Typing an amount or a memo retires
 *  nothing, since "check the address" was not done. The "copied" mark never goes here: looking at
 *  a line does not make it agree with the registry. Pure, exported for its test. */
export function patchRow(rows: readonly Row[], i: number, patch: Partial<Row>): Row[] {
  const looked = 'address' in patch || Object.keys(patch).length === 0
  return rows.map((r, idx) => {
    if (idx !== i) return r
    if (!looked) return { ...r, ...patch }
    const { check: _check, vouched, ...rest } = r
    // A new address is not the one the member vouched for: the confirm is asked again.
    return { ...rest, ...('address' in patch ? {} : { vouched }), ...patch }
  })
}

/** A copied line whose ADDRESS this device's registry does not hold, whatever its label says, and
 *  that the member has not confirmed with the line's own button (blur does not count). Copying a
 *  previous payroll is where an address nobody re-read gets paid again. Pure, exported for its test. */
export function needsVouch(r: Row, benefs: readonly Beneficiary[]): boolean {
  const a = r.address.trim()
  return !!r.copied && !r.vouched && !!a && !benefs.some((b) => b.address.trim() === a)
}
export const unvouchedCount = (rows: readonly Row[], benefs: readonly Beneficiary[]) => rows.filter((r) => needsVouch(r, benefs)).length

/** What line `i` says under itself, as an i18n key and its values, or null. In order: a problem
 *  that blocks the sheet; a copied line whose name the registry now holds with another address,
 *  which is the one that can send money to an old address, so it comes before the duplicate note;
 *  the same address as an earlier line; a copied line not yet looked at. Pure, exported for its test. */
export function rowNote(rows: readonly Row[], i: number, benefs: readonly Beneficiary[], isOwn?: IsOwnAddress): { key: string; vars?: Record<string, string | number> } | null {
  const r = rows[i]
  if (!r) return null
  const issue = rowTouched(r) ? rowIssue(r, isOwn) : null
  if (issue) return { key: issue }
  const name = r.label.trim()
  if (r.copied && name && benefs.some((b) => b.name === name && b.address.trim() !== r.address.trim())) {
    return { key: 'payroll.rowStale', vars: { name } }
  }
  if (needsVouch(r, benefs)) return { key: 'payroll.rowUnregistered' }
  const dup = duplicateOf(rows, i)
  if (dup !== null) return { key: 'payroll.rowDuplicate', vars: { n: dup + 1 } }
  if (r.check) return { key: 'payroll.rowCopied' }
  return null
}

/** The first earlier line that holds the same address as line `i`, or null. A repeated recipient
 *  is flagged, not silently paid twice (#295). */
export function duplicateOf(rows: readonly Row[], i: number): number | null {
  const a = rows[i]?.address.trim()
  if (!a) return null
  const first = rows.findIndex((r) => r.address.trim() === a)
  return first >= 0 && first < i ? first : null
}

export default function NewPayroll() {
  const t = useT()
  const toast = useToast()
  const tr = useTr()
  const nav = useNavigate()
  const [competencia, setCompetencia] = useState('')
  const [description, setDescription] = useState('')
  const [rows, setKeyedRows] = useState<KeyedRow[]>(() => keyed([emptyRow()]))
  const setRows = useCallback((next: Row[] | ((prev: KeyedRow[]) => Row[])) =>
    setKeyedRows((prev) => keyed(typeof next === 'function' ? next(prev) : next)), [])
  const [showImport, setShowImport] = useState(false)
  const [showRegistry, setShowRegistry] = useState(false)
  const [picked, setPicked] = useState<Set<string>>(() => new Set())
  const registryBtn = useRef<HTMLButtonElement>(null)
  const registryBox = useRef<HTMLDivElement>(null)
  const [addedNote, setAddedNote] = useState('')
  // Opening the picker moves focus into it; closing it (add or cancel) returns focus to its
  // button, since the panel that held the focus is gone.
  function closeRegistry() { setShowRegistry(false); setPicked(new Set()); registryBtn.current?.focus() }
  useEffect(() => {
    if (showRegistry) registryBox.current?.querySelector<HTMLElement>('input:not([disabled]), button')?.focus()
  }, [showRegistry])
  const [csv, setCsv] = useState('')
  // The same balance the payment screen reads, refreshed on the same cadence (useVaultBalance): this
  // screen used to read it once, so a payroll opened while the wallet was busy stayed blocked.
  const { bal, busy: walletBusy } = useVaultBalance()
  // What this payroll may draw on, from the ONE function Pay and the Dashboard use (#293): spendable
  // minus what open proposals already hold. This screen read `spendable_zat` on its own, so two
  // payrolls against the same funds both validated and the second died at build.
  const [openProps, setOpenProps] = useState<Proposal[] | null>(null)
  const feeEstimate = useFeeEstimate()
  const feeEstimator = estimatorOf(feeEstimate)
  const reservedZat = reservedZatOf(openProps, feeEstimator)
  const openHolding = [...new Set((openProps ?? []).filter(isOpen).map((x) => x.proposer))].join(', ')
  const balanceZat = freeZatOf(bal, openProps, feeEstimator)
  // Funds that are merely confirming, derived (total minus spendable): never `pending_zat`, which
  // the web path does not fill (#352).
  const confirmingZat = confirmingZatOf(bal)
  // #427: the two shielded pools separately. `spendable` is their sum, and one payment cannot
  // always spend the sum.
  const pools = bal ? poolsOf(bal) : undefined
  const [benefs, setBenefs] = useState<Beneficiary[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  // A protected vault's draft is in memory only: the mark says it is kept for this session, not "on this device".
  const [kept, setKept] = useState(false)
  const [pastFolhas, setPastFolhas] = useState<Proposal[]>([])
  // A ledger read that failed (#1215): said where the previous payrolls would be, with a retry, so a
  // vault with past payrolls does not look like one with none.
  const [pastFailed, setPastFailed] = useState(false)
  const [pastRetrying, setPastRetrying] = useState(false)
  const takeLedger = (led: Proposal[] | null) => {
    if (led) setPastFolhas(led.filter((x) => x.kind === 'payroll'))
    setPastFailed(!led)
  }
  const retryPast = () => {
    setPastRetrying(true)
    void getLedger().catch(() => null).then((led) => { takeLedger(led); setPastRetrying(false) })
  }
  const [copiedFrom, setCopiedFrom] = useState<string | null>(null)
  const [pendingFrom, setPendingFrom] = useState<Proposal | null>(null)
  const competenceRef = useRef<HTMLInputElement>(null)
  const docName = (f: Proposal) => proposalName(f, t('kind.payroll'))
  // Start a new payroll from a previous one: its lines, each marked to be checked, and nothing
  // else. The period is never copied ("April" carried into May is a document that lies about
  // itself): it keeps whatever the member typed for this payroll, empty if nothing. Approvals,
  // txid and the funding check belong to the old one (#332).
  const [startingFrom, setStartingFrom] = useState<string | null>(null)
  const pendingBtn = useRef<HTMLButtonElement | null>(null)
  const confirmBox = useRef<HTMLDivElement>(null)
  async function startFromPrevious(f: Proposal) {
    setError(null)
    setStartingFrom(f.id)
    const d = await getProposalDetail(f.id)
    setStartingFrom(null)
    if (!d) { setError(t('payroll.errPrevious')); return }
    if (d.lines.length === 0) { setError(t('payroll.errPreviousEmpty')); return }
    // Only the lines come. The period and the description are this payroll's own: whatever the
    // member typed there stays, and nothing of the old document reaches them.
    setRows(rowsFromPrevious(d.lines))
    setCopiedFrom(docName(f))
    setAddedNote('')
    setTimeout(() => setAddedNote(t('payroll.copiedFrom', { doc: docName(f) })), 0)
    setPendingFrom(null)
    setShowImport(false); setShowRegistry(false)
    competenceRef.current?.focus()
    window.scrollTo({ top: 0 })
  }
  // Typed lines are never replaced without a yes; the question takes focus, and a no returns it.
  function askStartFrom(f: Proposal, btn: HTMLButtonElement) {
    pendingBtn.current = btn
    if (rows.some(rowTouched)) setPendingFrom(f)
    else void startFromPrevious(f)
  }
  function cancelStartFrom() { setPendingFrom(null); pendingBtn.current?.focus() }
  useEffect(() => { if (pendingFrom) confirmBox.current?.focus() }, [pendingFrom])
  const uncheckedCount = rows.filter((r) => r.check).length
  // Neutral placeholder while the real vault name loads (never a fake name).
  const [vaultName, setVaultName] = useState('…')
  const [vaultRef, setVaultRef] = useState<{ id: string; roster_differs?: boolean; own_members?: string[] } | null>(null)
  const { acting, name: proposer, differs: rosterDiffers, refresh: askProposer } = useProposer(vaultRef)
  const [loaded, setLoaded] = useState(false)

  // The draft belongs to the vault this screen opened in; with none selected nothing is kept.
  const [draftVault] = useState(() => getSelectedVault())
  // #691: the vault's own address, refused on the line by the gate's own receivers.
  const isOwn = useOwnAddress(draftVault)
  // The verdict comes from the wasm; this re-renders the sheet once it is loaded (#1187).
  useDestinationReader()
  // The restore is an asynchronous read now: nothing is written back until it has finished (and had its say).
  const [restored, setRestored] = useState(false)
  // Locked behind the overlay: `Layout` decides the lock after this screen mounted and clears the
  // vault's draft then, so the screen must neither hold what it restored nor write it back. Outside
  // `Layout` there is no overlay, and nothing is locked.
  const locked = !!useOutletContext<VaultLockContext | undefined>()?.locked
  useEffect(() => {
    if (!locked) return
    setRows([emptyRow()]); setCompetencia(''); setDescription(''); setCopiedFrom(null); setPendingFrom(null)
  }, [locked, setRows])
  // The form as it is right now, for the one question the late restore asks: has the member done anything?
  const formNow = useRef({ competencia, description, rows, copiedFrom })
  formNow.current = { competencia, description, rows, copiedFrom }
  // Restore the local draft. The read is asynchronous, so the member may have acted before it lands (typed,
  // added a line, imported, started from a payroll): the restore then applies to NOTHING, because it would
  // replace their work with an older draft, and what they did is what the autosave keeps from here. A form
  // still untouched gets the draft, as before. (Waiting for the restore instead would put a pause in front
  // of every first keystroke for the sake of a draft the member may not even have.)
  useEffect(() => {
    if (locked) { setRestored(false); return }
    let on = true
    void (async () => {
      const d = draftVault ? ((await readPayrollDraft(draftVault)) as Record<string, unknown> | null) : null
      if (!on) return
      const f = formNow.current
      const untouched = f.competencia === '' && f.description === '' && f.copiedFrom === null
        && JSON.stringify(f.rows.map(({ k: _k, ...r }) => r)) === JSON.stringify([emptyRow()])
      if (d && typeof d === 'object' && untouched) {
        try {
          setCompetencia(typeof d.competencia === 'string' ? d.competencia : '')
          setDescription(typeof d.description === 'string' ? d.description : '')
          if (Array.isArray(d.rows) && d.rows.length) setRows((d.rows as Row[]).map(({ k: _k, ...r }) => r)) // a stored identity is never trusted
          if (typeof d.copiedFrom === 'string') setCopiedFrom(d.copiedFrom)
        } catch { /* ignore corrupt draft */ }
      }
      setRestored(true)
    })()
    return () => { on = false }
  }, [draftVault, locked, setRows])

  // Auto-save the local draft (local-first: stays on this device).
  useEffect(() => {
    if (!draftVault || locked || !restored) return
    void savePayrollDraft(draftVault, { competencia, description, rows: rows.map(({ k: _k, ...r }) => r), copiedFrom }).then((w) => { setSaved(w === 'written'); setKept(draftKeptIn(draftVault) === 'memory') })
  }, [competencia, description, rows, copiedFrom, draftVault, locked, restored])

  useEffect(() => {
    let on = true
    void (async () => {
      if (await health()) {
        // The ledger may fail on its own; the registry and the vault still load (#1215).
        const [bs, led, got] = await Promise.all([getBeneficiaries(draftVault), getLedger().catch(() => null), getVault()])
        const v = pinnedAnswer(draftVault, got)
        if (!on) return
        void getProposals().then((ps) => { if (on) setOpenProps(ps) })
        if (bs) setBenefs(bs)
        takeLedger(led)
        if (v) {
          setVaultName(v.name)
          setVaultRef({ id: v.id, roster_differs: v.roster_differs, own_members: v.own_members })
        }
      }
      if (on) setLoaded(true)
    })()
    return () => { on = false }
  }, [])

  // Live ZEC->USD estimate on the total (opt-in + disclosed, mirrors /pay and the Dashboard). Off
  // until the user turns it on; the source is named; at most one call per TTL. Never sends amounts.
  const [usdOn, setUsdOn] = useState<boolean>(usdEnabled())
  const [rate, setRate] = useState<Rate | null>(cachedRate())
  const [rateBusy, setRateBusy] = useState(false)
  async function refreshRate() {
    setRateBusy(true)
    const r = await fetchRate()
    setRateBusy(false)
    if (r) setRate(r)
  }
  function enableUsd() { setUsdEnabled(true); setUsdOn(true); void refreshRate() }
  useEffect(() => { if (usdOn && rateIsStale(cachedRate())) void refreshRate() }, [usdOn])

  // A line is addressed by its identity, found in the sheet as it is when the write lands: a write
  // that arrives late (the recipient field saves after an await) must not land on whichever line
  // took the old position after a delete.
  function updateRow(k: string, patch: Partial<Row> | ((row: Row) => Partial<Row>)) {
    setRows((prev) => { const i = prev.findIndex((r) => r.k === k); return i < 0 ? prev : patchRow(prev, i, typeof patch === 'function' ? patch(prev[i]!) : patch) })
  }
  const addRow = () => setRows((prev) => [...prev, emptyRow()])
  const removeRow = (k: string) => setRows((prev) => { const rest = prev.filter((r) => r.k !== k); return rest.length ? rest : [emptyRow()] })
  // Funds are released when someone else's proposal is sent or refused, and a payroll blocked by a
  // reservation must see it lift without a reload: the same cadence as the balance and as Pay.
  usePoll(() => {
    // A failed read answers null; the last list is kept, or a dropped tick would erase the
    // reservation and enable the button for the double-commit this exists to stop.
    void getProposals().then((ps) => { if (ps) setOpenProps(ps) })
  }, 12_000)

  const reloadBenefs = () => { void getBeneficiaries(draftVault).then((b) => { if (b) setBenefs(b) }) }

  async function importCsv() {
    setError(null)
    const p = await previewPayroll(csv)
    if (!p) { setError(t('payroll.errCsvRead')); return }
    const imported: Row[] = p.lines.map((l) => ({
      label: l.label ?? '', address: l.address, value: l.value_zec, memo: l.memo,
    }))
    setRows(imported.length ? imported : [emptyRow()])
    setShowImport(false)
    const e0 = p.errors[0]
    if (e0) {
      // Rejected rows stay inline: they name a row number the reader has to go and fix.
      setError(t('payroll.errCsvRows', { count: p.errors.length, row: e0.row, reason: e0.reason }))
      toast.warn(t('toast.csvPartial', { ok: imported.length, bad: p.errors.length }))
    } else if (imported.length) {
      toast.ok(t('toast.csvImported', { n: imported.length }))
    }
  }

  // Live aggregates over the valid rows.
  const validRows = rows.filter((r) => rowTouched(r) && rowIssue(r, isOwn) === null)
  const count = validRows.length
  const totalZat = validRows.reduce((acc, r) => acc + (typedAmountZat(r.value) ?? 0), 0)
  // The one estimate (`fee-estimate.ts`, read from the device's rule in konclave_seal): one spend, N
  // lines and change, never fewer than two actions. The outlier that once suggested spends+outputs
  // (a 2-line payroll refused at 24000, then sent at 15000) is recorded in #206.
  //
  // This is an ESTIMATE and always will be: only the wallet knows its note selection. The gate that
  // can actually be right is the helper's, using build_unproven before anyone signs (#293). `null`
  // while the estimate is unknown: the gate blocks with `fee-unknown`.
  const feeZat = count === 0 ? 0 : feeEstimator ? feeEstimator(count) : null
  // What batching is worth, in the vault's own money. Paying these N people one at a time is N
  // single payments, each estimated by the same rule; one payroll is a single spend, N outputs and
  // change. It is the whole reason this screen exists - so it is stated rather than left for the
  // reader to work out from a fee they cannot see the shape of.
  const soloFeeZat = count > 0 && feeEstimator ? count * (feeEstimator(1) ?? 0) : 0
  const savedZat = feeZat == null ? 0 : Math.max(0, soloFeeZat - feeZat)

  const costNowZat = count === 0 ? totalZat : costZat(totalZat, count, feeEstimator)
  const afterZat = balanceZat === null || costNowZat == null ? null : balanceZat - costNowZat
  // Same pure gate as the payment screen (`propose-guard.ts`). This screen had the identical
  // fail-open: a balance we could not read left `overBalance` false, and the payroll submitted
  // against an unknown balance.
  const block = proposeBlock({ amountZat: totalZat, availableZat: balanceZat, feeZat, pools, reservedZat })
  // When the whole shortfall is confirmations, say that, not "exceeds the balance" (#352).
  const onlyConfirming = (block === 'over-balance' || block === 'no-funds') && feeZat != null && shortfallIsConfirming(bal, reservedZat ?? 0, totalZat, feeZat)
  const overBalance = block === 'over-balance' && !onlyConfirming
  // The "after" figure subtracts from FREE funds; while a reservation or confirmations are the
  // block, a negative figure beside "the vault has the funds" would contradict it: a dash.
  const hideAfter = block === 'reserved' || onlyConfirming
  // One sentence for the block, composed once, in one live region the button points at (same
  // shape as Pay). The reserved clause stays when both a reservation and confirmations stand.
  const moneyVars = { free: fmtZecExact((balanceZat ?? 0) / 1e8), reserved: fmtZecExact((reservedZat ?? 0) / 1e8), held: String(openHolding) }
  const anyBadTouched = rows.some((r) => rowTouched(r) && rowIssue(r, isOwn) !== null)
  const unvouched = unvouchedCount(rows, benefs)
  // The payroll's name (#296, #1212): one string for the card and the save, checked as it is typed.
  const name = payrollName(t('payroll.docPrefix'), competencia, description)
  const nameIssue = name ? titleProblem(name) : null
  const nameMsg = nameIssue === 'long' ? t('payroll.errTitleTooLong', { max: PAYROLL_TITLE_MAX }) : nameIssue === 'chars' ? t('payroll.errTitleChars') : null
  const blockMsg = (() => {
    // No proposer closes Send whatever the sheet says (#1214): the same sentence as the notice at
    // the top of the page, which on a long sheet is out of view. While it is still asked, nothing.
    if (acting && !acting.ok) return t(ACTING_KEYS[acting.why])
    if (nameMsg) return nameMsg
    // A flagged line disables the button too; say so here, where the button points, instead of
    // leaving a greyed button and a red line to find above it.
    if (anyBadTouched) return t('payroll.errFixRows')
    if (unvouched > 0) return t('payroll.blockUnvouched', { n: unvouched })
    // An empty draft closes Send too; say why, rather than leave a greyed button (#1214).
    if (count === 0) return t('payroll.blockEmpty')
    if (block === null) return null
    if (walletBusy && block === 'balance-unknown') return null
    // Still loading is not "could not be worked out" (see NewPayment).
    if (feeEstimate.state === 'loading' && block === 'fee-unknown') return null
    if (onlyConfirming) return [(reservedZat ?? 0) > 0 ? t('money.blockReserved', moneyVars) : null, t('money.blockConfirming', { confirming: fmtZecExact((confirmingZat ?? 0) / 1e8) })].filter(Boolean).join(' ')
    if (block === 'over-balance') return t('payroll.warnExceeds')
    const k = blockMessageKey(block)
    return k ? t(k, moneyVars) : null
  })()
  // The reason row is empty exactly when none of its regions has a sentence (#1214).
  const hasWhy = walletBusy || blockMsg || error
  const canSubmit = !!proposer && count > 0 && !anyBadTouched && unvouched === 0 && !busy && block === null && !nameIssue

  async function submit() {
    setError(null)
    if (count === 0) { setError(t('payroll.errNoRows')); return }
    if (anyBadTouched) { setError(t('payroll.errFixRows')); return }
    if (unvouched > 0) { setError(t('payroll.blockUnvouched', { n: unvouched })); return }
    // The payroll's name (#296): on the web it travels as its own `title`, bounded by the coordinator.
    const desc = name
    const titleIssue = desc ? titleProblem(desc) : null
    if (titleIssue === 'long') { setError(t('payroll.errTitleTooLong', { max: PAYROLL_TITLE_MAX })); return }
    if (titleIssue === 'chars') { setError(t('payroll.errTitleChars')); return }
    setBusy(true)
    const sent = validRows
    const res = await createPayroll(
      vaultRef?.id ?? '',
      proposer ?? '', // what the screen showed; the name sent is the seat's, read at send time
      sent.map((r) => ({ label: r.label || undefined, address: r.address.trim(), value_zec: amountTyped(r.value), memo: r.memo || undefined })),
      desc,
    )
    setBusy(false)
    if (res.ok) {
      if (draftVault) clearPayrollDraft(draftVault)
      // We navigate away, so the confirmation has to travel with the reader.
      toast.ok(t('toast.payrollSent'))
      nav('/proposal', { state: { id: res.proposal.id } })
    } else {
      // #1053: an expired address is named by the row the member sees, and by its label.
      const expired = res.expired && expiredOnScreen(res.expired, sent, rows)
      const msg = humanError(t, res.error, res.detail, res.tooLarge, expired && { refusal: expired, lines: rows.length, labelOf: (n) => rows[n - 1]?.label })
      setError(msg)
      toast.err(msg)
    }
  }

  return (
    <>
      <main className="page pay">
        <PageHeader
          title={t('payroll.title')}
          subtitle={<>{t('payroll.cap')} {saved && <span className="draft-note" title={t(kept ? 'payroll.draftKeptTitle' : 'payroll.draftSavedTitle')} aria-live="polite">{t('payroll.draftSaved')}</span>}</>}
        />

        {!loaded ? <><SkeletonForm fields={2} inline /><SkeletonRows n={2} compact status={false} /></> : (<>
        <div className="ctx">
          <span>{tr('payment.fromVault', { name: vaultName })}</span>
          {proposer && (
            <span className="ctx-as">{t('payment.proposingAs')} <b>{proposer}</b></span>
          )}
        </div>
        <ProposerNotice acting={acting} differs={rosterDiffers} vaultId={vaultRef?.id ?? null} onUnlocked={askProposer} />

        {/* A payroll is a DOCUMENT, so it is laid out as one: full width for the lines, and the
            totals at the foot where a document's totals belong. The side rail this replaces was
            taking 40% of the page from the one thing that needs room - the table - leaving the
            recipient chip wrapping onto three lines beside a 96px value box. */}
        <div className="payroll-doc">
          <div className="doc-head">
            <label className="field inline"><span>{t('payroll.competence')}</span>
              <input ref={competenceRef} className="input mono" placeholder={t('payroll.competencePlaceholder')} value={competencia} onChange={(e) => setCompetencia(e.target.value)} />
            </label>
            <label className="field inline wide"><span>{t('payroll.description')}</span>
              <input className="input" placeholder={t('payroll.descriptionPlaceholder')} maxLength={PAYROLL_TITLE_MAX} value={description} onChange={(e) => setDescription(e.target.value)} />
            </label>
          </div>

          {/* The actions sit above the table, in the order they are used: the registry first (a
              line per person, in batch), then one more line, then a CSV. */}
          <div className="folha-actions mt-sm">
            <button ref={registryBtn} className="btn ghost sm-btn" aria-expanded={showRegistry} aria-controls="plr-registry" onClick={() => { if (showRegistry) closeRegistry(); else { setShowRegistry(true); setShowImport(false) } }}>{t('payroll.fromRegistry')}</button>
            <button className="btn ghost sm-btn" onClick={addRow}>{t('payroll.addRow')}</button>
            {/* CSV import runs through `previewPayroll`, which posts to the local bridge and has no
                web path. Shown rather than hidden: the reader can see the product intends to do
                this, and is told it is not ready instead of meeting a control that fails. */}
            {IS_NET ? (
              <Soon reason={t('payroll.importSoonWhy')}>
                <button className="btn ghost sm-btn" disabled>{t('payroll.importCsv')}</button>
              </Soon>
            ) : (
              <button className="btn ghost sm-btn" aria-expanded={showImport} aria-controls="plr-import" onClick={() => { setShowImport((v) => !v); setShowRegistry(false) }}>{t('payroll.importCsv')}</button>
            )}
          </div>

          {showRegistry && (
            <div className="plr-registry" id="plr-registry" ref={registryBox} role="group" aria-labelledby="plr-registry-title">
              <span className="klab" id="plr-registry-title">{t('payroll.registryTitle')}</span>
              {benefs.length === 0 ? (
                <p className="hint">{t('payroll.registryEmpty')}</p>
              ) : (
                <div className="plr-registry-list" tabIndex={0} aria-labelledby="plr-registry-title">
                  {benefs.map((b) => {
                    const onSheet = rows.some((r) => r.address.trim() === b.address.trim())
                    // Someone already on the sheet gets no box: a disabled, pre-checked box would read as
                    // "selected" and count against "Add {n} lines" while being excluded from the count.
                    return onSheet ? (
                      <div key={b.id} className="plr-registry-row on">
                        <span className="plr-registry-name">{b.name}</span>
                        <span className="plr-registry-addr mono" aria-hidden="true">{shortAddrOf(b.address)}</span>
                        <span className="plr-registry-tag">{t('payroll.registryOnSheet')}</span>
                      </div>
                    ) : (
                      <label key={b.id} className="plr-registry-row">
                        <input type="checkbox" checked={picked.has(b.id)}
                          onChange={(e) => setPicked((p) => { const n = new Set(p); if (e.target.checked) n.add(b.id); else n.delete(b.id); return n })} />
                        <span className="plr-registry-name">{b.name}</span>
                        <span className="plr-registry-addr mono" aria-hidden="true">{shortAddrOf(b.address)}</span>
                      </label>
                    )
                  })}
                </div>
              )}
              <div className="folha-actions">
                <button className="btn ok sm-btn" disabled={picked.size === 0}
                  onClick={() => { const n = picked.size; setRows((prev) => withRegistryRows(prev, benefs, [...picked])); setAddedNote(n === 1 ? t('payroll.registryAddedOne') : t('payroll.registryAdded', { n })); closeRegistry() }}>
                  {picked.size === 1 ? t('payroll.registryAddOne') : t('payroll.registryAdd', { n: picked.size })}
                </button>
                <button className="btn ghost sm-btn" onClick={closeRegistry}>{t('common.cancel')}</button>
              </div>
            </div>
          )}

          {copiedFrom && uncheckedCount > 0 && (
            <div className="hint mt-sm">{t('payroll.copiedFrom', { doc: copiedFrom })}</div>
          )}

          {/* What a screen reader hears after "Add n lines": the picker is gone and the rows are below. */}
          <div className="visually-hidden" role="status">{addedNote}</div>

          {showImport && (
            <div className="mt-sm" id="plr-import">
              <textarea className="input mono csv-area" rows={4} placeholder={t('payroll.csvPlaceholder')} value={csv} onChange={(e) => setCsv(e.target.value)} spellCheck={false} />
              <div className="mt-sm"><button className="btn ghost sm-btn" onClick={importCsv}>{t('payroll.csvRead')}</button></div>
            </div>
          )}

          {/* Each line uses the same recipient combobox as /pay (search a payee, paste, add inline).
              A div-grid (not a table) so the combobox dropdown can overflow the row freely. */}
          <div className="plr-head"><span>#</span><span>{t('payroll.colRecipient')}</span><span>{t('payroll.colValue')}</span><span>{t('payroll.colMemo')}</span><span aria-hidden="true"></span></div>
          <div className="plr-list">
            {rows.map((r, i) => {
              const k = r.address.trim().length > 1 ? classifyAddress(r.address.trim()) : null
              const said = rowNote(rows, i, benefs, isOwn)
              const issue = rowTouched(r) ? rowIssue(r, isOwn) : null
              const note = said ? t(said.key, said.vars) : null
              // The problem is on one field: a long memo does not mark the recipient or the amount.
              const memoLong = issue === ISSUE_MEMO_LONG
              const lineIssue = issue && !memoLong
              const memoLen = memoBytes(r.memo)
              // Marked even while the line's message is about another field; never on a blank line, which is not sent.
              const memoOver = memoLen > MEMO_MAX && k !== 'transparent' && rowTouched(r)
              const lineNote = note && !memoLong ? `plr-issue-${i}` : undefined
              return (
                <div key={r.k} className={'plr-line' + (lineIssue ? ' bad' : said && !issue ? ' copied' : '')}>
                  <span className="plr-n mono">{i + 1}</span>
                  {/* Leaving the address field after looking at it retires the "check" mark (blur bubbles). */}
                  <div className="plr-to" onBlur={() => { if (r.check) updateRow(r.k, {}) }}>
                    <RecipientCombobox
                      compact
                      vaultId={draftVault ?? vaultRef?.id ?? null}
                      isOwn={isOwn}
                      invalid={!!lineIssue}
                      describedBy={lineNote}
                      benefs={benefs}
                      address={r.address}
                      name={r.label || null}
                      placeholder={t('payroll.recipientPlaceholder')}
                      onReloadBenefs={reloadBenefs}
                      onChange={(rc) => updateRow(r.k, (row) => { const n = nextRecipient(row, rc); return { address: n.address, label: n.name ?? '', memo: n.memo } })}
                    />
                  </div>
                  {/* The unit lives in the field, so the column reads as money and the number has
                      room to be a number. */}
                  <span className="plr-valwrap">
                    <input className="plr-val num" inputMode="decimal" placeholder="0.0000" value={r.value} onChange={(e) => updateRow(r.k, { value: e.target.value })} aria-label={t('payroll.colValue')} aria-invalid={lineIssue ? true : undefined} aria-describedby={lineNote} />
                    <span className="plr-unit" aria-hidden="true">ZEC</span>
                  </span>
                  <span className="plr-memowrap">
                    <input className="plr-memo" aria-label={t('payroll.memoLine', { n: i + 1 })} placeholder={k === 'transparent' ? t('payroll.memoPublicPlaceholder') : t('payroll.memoPlaceholder')} value={r.memo} onChange={(e) => updateRow(r.k, { memo: e.target.value })} disabled={k === 'transparent'} aria-invalid={memoOver ? true : undefined} aria-describedby={[memoLen > 0 ? `plr-memocount-${i}` : null, memoLong ? `plr-issue-${i}` : null].filter(Boolean).join(' ') || undefined} />
                    {memoLen > 0 && <span className={'plr-memocount ns num' + (memoOver ? ' over' : '')} id={`plr-memocount-${i}`}>{t('payroll.memoCount', { n: memoLen, max: MEMO_MAX })}</span>}
                  </span>
                  <button className="row-del plr-del" title={t('common.remove')} aria-label={t('payroll.removeLine', { n: i + 1 })} onClick={() => removeRow(r.k)}>×</button>
                  {/* Named so the row's inputs can point at it, and live so a newly flagged line is heard once. */}
                  {note && <div className={'cell-warn plr-issue' + (issue ? ' err' : ' warn')} id={`plr-issue-${i}`} role={issue ? 'status' : undefined}>{note}</div>}
                  {needsVouch(r, benefs) && <button className="btn ghost sm-btn" aria-describedby={`plr-issue-${i}`} onClick={() => updateRow(r.k, { vouched: true })}>{t('payroll.vouchBtn', { n: i + 1 })}</button>}
                </div>
              )
            })}
          </div>

          {count === 0 && !showImport && !showRegistry && (
            <div className="hint mt-sm">{tr(IS_NET ? 'payroll.startHintWeb' : 'payroll.startHint')}</div>
          )}
        </div>

        {/* The foot of the document: what the co-signers will approve, the three figures that decide
            it, and the action. The fee is given the same weight as the total - on a small balance it
            is most of what leaves the vault, and it used to be dim 10px text in a corner. */}
        <div className={'payroll-foot' + (overBalance ? ' over' : '')}>
          <div className="plf-doc">
            <span className="pv-tag">◆ {t('payroll.reviewTag')}</span>
            <span className="plf-title"><b>{proposalName({ title: name }, t('kind.payroll'))}</b></span>
            <span className="plf-sub">{count === 1 ? tr('payroll.pvPaymentsOne') : tr('payroll.pvPaymentsMany', { n: count })}</span>
          </div>

          <div className="plf-figs">
            {/* In the clear. See the note on the veil at the foot of this file: this is the draft you
                are typing, and every line of it is already legible in the fields above. */}
            <span className="plf-fig">
              <span className="plf-k">{t('payroll.pvTotal')}</span>
              <span className="plf-v num">
                <b className={count > 0 ? undefined : 'dim'}>{fmtZecExact(totalZat / 1e8)} ZEC</b>
              </span>
              {usdOn && count > 0 && zecToUsd(zatToZec(totalZat), rate) && (
                <span className="plf-usd">≈ {zecToUsd(zatToZec(totalZat), rate)}</span>
              )}
            </span>

            <span className="plf-fig">
              <span className="plf-k">{t('payroll.pvFeeK')}</span>
              {feeZat == null
                ? <span className="plf-v num dim"><span aria-hidden="true">-</span><span className="visually-hidden">{t('money.feeNotKnown')}</span></span>
                : <span className="plf-v num dim">+ {fmtZecExact(feeZat / 1e8)} ZEC</span>}
              {savedZat > 0 && (
                <span className="plf-saved">{t('payroll.feeSaved', { n: count, saved: fmtZecExact(savedZat / 1e8) })}</span>
              )}
            </span>

            <span className={'plf-fig' + (overBalance ? ' bad' : '')}>
              <span className="plf-k">{t('payroll.pvAfter')}</span>
              <span className="plf-v num">
                {afterZat === null || hideAfter ? <b className="dim">-</b>
                  : <b className={count > 0 ? undefined : 'dim'}>{fmtZecExact(afterZat / 1e8)} ZEC</b>}
              </span>
            </span>
          </div>

          <div className="plf-act">
            <button className="btn ok" onClick={submit} disabled={!canSubmit} aria-describedby={[walletBusy && block === 'balance-unknown' ? 'payroll-busy' : null, blockMsg ? 'payroll-block' : null].filter(Boolean).join(' ') || undefined}>{busy ? t('payroll.sending') : t('payroll.submitBtn')}</button>
            {proposer && <span className="plf-note">{tr('payroll.pvApprovalValue', { proposer })}</span>}
          </div>

          {/* The reason Send is closed, inside the sticky card, on its own row under the button
              (#1214): after the card it fell below the fold on a long sheet, and beside the button
              it widened that column and squeezed the document's. The two status regions stay mounted
              and the sentence swaps inside them, so a screen reader hears the block appear, change
              and clear. The error mounts when it appears, because role="alert" announces on
              insertion. The busy one names the wallet's gate, which fails closed like the payment
              screen's. */}
          <div className={'plf-whys' + (hasWhy ? '' : ' empty')}>
            <div role="status" id="payroll-busy">{walletBusy && <div className="hint plf-why">{t(bal ? 'wallet.busyKept' : 'wallet.busyBlocked')}</div>}</div>
            <div role="status" id="payroll-block">{blockMsg && <div className="hint warn plf-why">{blockMsg}</div>}</div>
            {error && <div className="hint err plf-why" role="alert">{error}</div>}
          </div>

          <div className="plf-rate">
            {usdOn ? (
              <span className="payamt-rate">
                <span className="payamt-live" aria-hidden="true" />
                {rate ? `${rate.source} · ${rateIsStale(rate) ? t('dashboard.rateStale') : t('dashboard.rateLive')}` : t('dashboard.rateNone')}
                {' · '}<button type="button" className="linkbtn" onClick={() => void refreshRate()} disabled={rateBusy}>{rateBusy ? t('dashboard.updating') : t('dashboard.refresh')}</button>
              </span>
            ) : (
              <button type="button" className="linkbtn" onClick={enableUsd} title={t('dashboard.usdDisclosure')}>{t('dashboard.showUsd')} ≈</button>
            )}
          </div>
        </div>

        {uncheckedCount > 0 && <div className="hint mt-sm">{uncheckedCount === 1 ? t('payroll.copiedUncheckedOne') : t('payroll.copiedUnchecked', { n: uncheckedCount })}</div>}

        {/* THE VEIL (tarja). It hides the VAULT's own figures - its balance, its history, its pending
            payments - so a glance at the screen does not read the treasury. It does not hide the
            draft you are composing: you typed it, and it is legible in the fields either way, so a
            bar over the total bought no privacy and cost you the ability to check your own
            arithmetic. The list below is the vault's history, not your draft, so it stays veiled -
            the rule is about what the figure IS, not which screen it happens to be on. */}
        {pastFailed && pastFolhas.length === 0 && (
          <div className="hint mt" role="status">
            {t('payroll.pastFailed')}{' '}
            <button type="button" className="linkbtn" onClick={retryPast} disabled={pastRetrying}>{pastRetrying ? t('read.retrying') : t('read.retry')}</button>
          </div>
        )}
        {pastFolhas.length > 0 && (
          <div className="past-folhas mt">
            <span className="klab">{t('payroll.pastPayrolls')}</span>
            {pastFolhas.slice(0, 4).map((f) => (
              <div className="pf-row" key={f.id}>
                <button type="button" className="pf-open" onClick={() => nav('/proposal', { state: { id: f.id } })}>
                  <span className="pf-name">{docName(f)}</span>
                  <span className="pf-go" aria-hidden="true">→</span>
                </button>
                <span className="pf-meta">
                  <span className="pf-val"><Secret sm><span>{fmtZec(f.value_zec)} ZEC</span></Secret></span>
                  <span className={'pf-st ' + f.state}>{t('state.' + f.state)}</span>
                </span>
                <button type="button" className="btn ghost sm-btn pf-start" disabled={startingFrom !== null} aria-busy={startingFrom === f.id}
                  onClick={(e) => askStartFrom(f, e.currentTarget)} aria-label={`${t('payroll.startFromThis')}: ${docName(f)}`}>
                  {t('payroll.startFromThis')}
                </button>
              </div>
            ))}
            {pendingFrom && (
              <div className="pf-confirm" role="group" aria-labelledby="pf-confirm-q" ref={confirmBox} tabIndex={-1}
                onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); cancelStartFrom() } }}>
                <p id="pf-confirm-q" className="hint">{t('payroll.replaceLinesQ', { doc: docName(pendingFrom) })}</p>
                <div className="folha-actions">
                  <button type="button" className="btn ok sm-btn" onClick={() => void startFromPrevious(pendingFrom)}>{t('payroll.replaceLines')}</button>
                  <button type="button" className="btn ghost sm-btn" onClick={cancelStartFrom}>{t('common.cancel')}</button>
                </div>
              </div>
            )}
          </div>
        )}
        </>)}
      </main>
    </>
  )
}
