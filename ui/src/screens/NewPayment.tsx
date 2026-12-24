import { destinationRefusalKey, useDestinationReader } from '../destination'
import { useEffect, useRef, useState } from 'react'
import { SkeletonForm } from '../skeleton'
import { usePoll } from '../usePoll'
import { useNavigate } from 'react-router-dom'
import { PageHeader } from '../page'
import { useT, useTr } from '../i18n'
import { useToast } from '../toast'
import { amountAmbiguous, amountTyped, fmtZecExact, typedAmountZat, zatToZec } from '../format'
import { confirmingZatOf, freeZatOf, reservedZatOf, shortfallIsConfirming } from '../balance-parts'
import { isOpen } from '../desk'
import {
  createProposal, getVault, getBeneficiaries, getProposals, health, shortAddr, classifyAddress, addressRefusal, humanError,
  type Beneficiary, type Proposal,
} from '../api'
import { getSelectedVault, pinnedAnswer } from '../shown-vault'
import { useProposer } from '../use-proposer'
import { ProposerNotice } from '../ProposerNotice'
import { RecipientCombobox } from '../RecipientCombobox'
import { nextRecipient } from '../recipient-change'
import { useOwnAddress } from '../own-address'
import { usdEnabled, setUsdEnabled, cachedRate, rateIsStale, fetchRate, zecToUsd, type Rate } from '../price'
import { proposeBlock, blockMessageKey, blockIsInAmount, poolsOf } from '../propose-guard'
import { estimatorOf, useFeeEstimate } from '../fee-estimate'
import { costZat } from '../proposal-cost'
import { useVaultBalance } from '../useVaultBalance'

const MEMO_MAX = 512

function memoBytes(s: string): number {
  return new TextEncoder().encode(s).length
}

export default function NewPayment() {
  const t = useT()
  const toast = useToast()
  const tr = useTr()
  const nav = useNavigate()
  const [to, setTo] = useState('')
  // The address as it is now: a save answers after the click, and its change is judged against this (#1235).
  const toNow = useRef(to)
  toNow.current = to
  const [value, setValue] = useState('') // never prefill an amount — the one field with financial consequence
  const [memo, setMemo] = useState('')
  const [threshold, setThreshold] = useState(2)
  // The balance object and the ledger, kept RAW so "available" is derived rather than stored.
  // Storing a single string was how this screen came to mean something different by "available"
  // than the Dashboard did: the Dashboard subtracts what open proposals hold, this one did not,
  // and the screen that CREATES payments held the more permissive meaning.
  // Read and refreshed in one place shared with Payroll (useVaultBalance). A busy coordinator keeps
  // the last balance and says so, instead of "balance unknown" (COORD-LOCK phase 1).
  const { bal, busy: walletBusy } = useVaultBalance()
  const [openProps, setOpenProps] = useState<Proposal[] | null>(null)
  // #427: the two shielded pools separately. `spendable` is their sum, and one payment cannot
  // always spend the sum.
  const pools = bal ? poolsOf(bal) : undefined
  const [benefs, setBenefs] = useState<Beneficiary[]>([])
  // The vault this screen opened on, pinned once: the selection is shared by every tab of the browser.
  const [shownId] = useState(() => getSelectedVault())
  // Neutral placeholder while the real vault name loads - never a fake name flashed to a real
  // user (the real name replaces this as soon as getVault resolves).
  const [vaultName, setVaultName] = useState('…')
  const [vaultRef, setVaultRef] = useState<{ id: string; roster_differs?: boolean; own_members?: string[] } | null>(null)
  const { acting, name: proposer, differs: rosterDiffers, refresh: askProposer } = useProposer(vaultRef)
  const [toName, setToName] = useState<string | null>(null)
  const [live, setLive] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const feeEstimate = useFeeEstimate()

  useEffect(() => {
    let on = true
    void (async () => {
      const ok = await health()
      if (!on) return
      setLive(ok)
      if (!ok) return
      const [got, bs] = await Promise.all([getVault(), getBeneficiaries(shownId)])
      const v = pinnedAnswer(shownId, got)
      if (!on) return
      if (v) {
        setThreshold(v.threshold)
        setVaultName(v.name)
        setVaultRef({ id: v.id, roster_differs: v.roster_differs, own_members: v.own_members })
      }
      void getProposals().then((ps) => { if (on) setOpenProps(ps) })
      if (bs) setBenefs(bs)
    })()
    return () => { on = false }
  }, [])

  // The balance refreshes on its own, on the shared cadence the other screens use.
  //
  // Without this the screen read the balance ONCE, at mount. Every block it can show - no funds,
  // not enough, balance unknown - was therefore permanent until the member thought to reload, and
  // the screen gave them no reason to think so. Someone waiting for a deposit to confirm sat in
  // front of a Propose button that would have worked minutes ago.
  //
  // A disabled money control has to watch the condition that disabled it, or it is not a block, it
  // is a dead end.
  //
  // The balance does this in useVaultBalance. The ledger too: funds are released when someone
  // else's proposal is sent or refused, and a member blocked by a reservation must see it lift
  // without reloading.
  usePoll(() => {
    // A failed read answers null; keeping the last list is what stops a dropped tick from
    // erasing the reservation and enabling the button for the double-commit this exists to stop.
    void getProposals().then((ps) => { if (ps) setOpenProps(ps) })
  }, 12_000)

  // Refresh the payee list after one is added inline from the recipient field.
  const reloadBenefs = () => { void getBeneficiaries(shownId).then((b) => { if (b) setBenefs(b) }) }

  // Live ZEC->USD estimate on the amount (opt-in + disclosed, mirrors the Dashboard). Off until the
  // user turns it on; the source is named; at most one call per TTL. Never sends the amount.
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
  const rateAgo = (r: Rate) => {
    const m = Math.max(0, Math.round((Date.now() - r.at) / 60000))
    // Plain string (t), NOT tr — this is interpolated into a template literal; a React node would
    // stringify to "[object Object]".
    return m < 1 ? t('payment.rateNow') : t('payment.rateAgo', { m })
  }
  /// Quick amounts. 100% is "everything the vault can actually send", i.e. spendable minus the
  /// fee - anything else would be rejected as an overspend. The smaller fractions are of the
  /// spendable balance (the fee still comes out of the vault on top, and the balance-after
  /// preview below shows the real remainder).
  function setFraction(pct: number) {
    if (availableZat == null || feeZat == null) return
    const target = pct >= 100 ? availableZat - feeZat : Math.floor((availableZat * pct) / 100)
    if (target > 0) setValue(zatToZec(target))
  }

  const memoLen = memoBytes(memo)
  const memoOver = memoLen > MEMO_MAX
  const kind = to.trim().length > 1 ? classifyAddress(to.trim()) : null
  const publicDest = kind === 'transparent' // still drives the memo-disable (transparent = no memo)
  // An address the vault cannot pay closes Propose and says why on the field, as the payroll line
  // does (#294). A pasted Sapling address reaches here, a transparent one on the web, and a saved
  // payee's address that is not one; the coordinator refused all three, but only after the click.
  const isOwn = useOwnAddress(shownId)
  // The verdict comes from the wasm; this re-renders the screen once it is loaded (#1187).
  useDestinationReader()
  const toRefused = to.trim() ? addressRefusal(to.trim(), undefined, isOwn) : null
  // A real available balance when we have it; a neutral dash otherwise - never a fake number.
  // What a NEW payment may draw on, from the ONE function the Dashboard also uses. Not
  // `spendable`: that is the number this screen used to show while the Dashboard was telling the
  // member the vault could not pay.
  const feeEstimator = estimatorOf(feeEstimate)
  const reservedZat = reservedZatOf(openProps, feeEstimator)
  // Named, not counted: "0.0004 held by Zka's proposal" tells the member who to go and ask. A bare
  // number tells them only that they are stuck.
  const openHolding = [...new Set((openProps ?? []).filter(isOpen).map((x) => x.proposer))].join(', ')
  const freeZat = freeZatOf(bal, openProps, feeEstimator)
  const shownAvailable = freeZat == null ? '-' : fmtZecExact(freeZat / 1e8)
  // Preview the balance after this payment (like the payroll screen). Display only - the backend
  // stays authoritative on the real fee; the estimate below is the one every screen shows.
  const amountZat = typedAmountZat(value)
  const availableZat = freeZat
  // The one estimate (`fee-estimate.ts`, read from the device's rule): one destination. `null` until
  // it is known, and the gate blocks with `fee-unknown` rather than guessing.
  const feeZat = feeEstimator ? feeEstimator(1) : null
  const costNowZat = amountZat == null ? null : costZat(amountZat, 1, feeEstimator)
  const afterZat = availableZat == null || costNowZat == null ? null : availableZat - costNowZat
  // A fraction of the balance is only a real offer when a fraction of it can actually be sent:
  // known, above zero, and with room for the fee that 100% has to leave behind.
  const canTakeFraction = availableZat != null && feeZat != null && availableZat > feeZat
  // The submit gate is a pure rule (`propose-guard.ts`) shared with the payroll screen, because it
  // used to live inline in both and FAIL OPEN in both: any figure that would not parse made the
  // over-balance test false, which the screen read as "all clear". A balance we cannot read and an
  // amount we cannot parse now block instead of waving the payment through.
  const block = proposeBlock({ amountZat, amountAmbiguous: amountAmbiguous(value), availableZat, feeZat, memoOver, pools, reservedZat })
  // When the whole shortfall is confirmations, say that, not "more than the vault can spend" (#352).
  // Derived from total minus spendable: `pending_zat` is never filled on the web path.
  const confirmingZat = confirmingZatOf(bal)
  const onlyConfirming = (block === 'over-balance' || block === 'no-funds') && feeZat != null && shortfallIsConfirming(bal, reservedZat ?? 0, amountZat, feeZat)
  // The balance-after figure subtracts from FREE funds; while a reservation or confirmations are
  // the block, a negative "after" beside "the vault has the funds" would contradict it: a dash.
  const hideAfter = block === 'reserved' || onlyConfirming
  // One sentence for the block, composed once, in one live region the button points at. The
  // reserved clause stays when both a reservation and confirmations stand, since the holder's name
  // is the one thing the member can act on (#293).
  const moneyVars = { free: fmtZecExact((freeZat ?? 0) / 1e8), reserved: fmtZecExact((reservedZat ?? 0) / 1e8), held: String(openHolding) }
  const blockMsg = (() => {
    if (value.trim() === '' || block === null) return null
    if (walletBusy && block === 'balance-unknown') return null
    // Still loading is not "could not be worked out": the button stays closed, without a message
    // telling the member to reload or check the clock.
    if (feeEstimate.state === 'loading' && block === 'fee-unknown') return null
    if (onlyConfirming) return [(reservedZat ?? 0) > 0 ? t('money.blockReserved', moneyVars) : null, t('money.blockConfirming', { confirming: fmtZecExact((confirmingZat ?? 0) / 1e8) })].filter(Boolean).join(' ')
    if (block === 'over-balance') return t('payment.warnOverBalance')
    const k = blockMessageKey(block)
    return k ? t(k, moneyVars) : null
  })()

  async function submit() {
    setError(null)
    if (!to.trim()) { setError(t('payment.errNoAddress')); return }
    setBusy(true)
    const res = await createProposal(vaultRef?.id ?? '', {
      proposer: proposer ?? '', // what the screen showed; the name sent is the seat's, read at send time
      to_address: to.trim(),
      value_zec: amountTyped(value),
      memo: memo.trim() || undefined,
    })
    setBusy(false)
    if (res.ok) {
      // We navigate away, so the confirmation has to travel with the reader.
      toast.ok(t('toast.paymentSent'))
      nav('/proposal', { state: { id: res.proposal.id } })
    } else {
      // #1053: a payment has no lines, so a line in the refusal is not named.
      const msg = humanError(t, res.error, res.detail, res.tooLarge, res.expired && { refusal: res.expired, lines: 0 }, res.shortfall)
      setError(msg)
      // The toast outlives this screen, so it never carries the vault's figure (#1016).
      toast.err(res.shortfall ? t('toast.proposeShort') : msg)
    }
  }

  // `block === null` covers memo, amount and balance. The amount check used to be a looser
  // `parseFloat(value.replace(',', '.')) > 0`, which accepted a comma decimal that `parseZecToZat`
  // rejects - so the button enabled for an amount the rest of the code could not read.
  const canSubmit = !busy && !!proposer && block === null && !!to.trim() && toRefused === null

  return (
    <main className="page pay">
      <PageHeader title={t('payment.title')} subtitle={t('payment.cap')} />

      {live === null ? <SkeletonForm fields={3} /> : (<>
      <div className="ctx">
        <span>{tr('payment.fromVault', { name: vaultName })}</span>
        <span className="ctx-sep">·</span>
        {/* Was veiled here and printed in the clear 40px lower, beside the 25/50/75/Max controls -
            which cost the friction of a toggle and protected nothing, since the same figure was
            readable further down the page. You cannot responsibly choose an amount without seeing
            what there is, so on a compose screen it reads. The veil governs the surfaces that
            merely DISPLAY the vault (Dashboard, Ledger, proposals). */}
        <span>{t('payment.available')} <b className="num">{shownAvailable} ZEC</b></span>
        {proposer && (
          <span className="ctx-as">{t('payment.proposingAs')} <b>{proposer}</b></span>
        )}
      </div>
      <ProposerNotice acting={acting} differs={rosterDiffers} vaultId={vaultRef?.id ?? null} onUnlocked={askProposer} />

      <div className="pay-cols">
        {/* LEFT: the form you fill in. */}
        <div className="pay-form">
          {/* One "To" field: search saved payees, paste an address, add a new one inline. */}
          <label className="field mt0"><span>{t('payment.to')}</span>
            <RecipientCombobox
              vaultId={shownId ?? vaultRef?.id ?? null}
              isOwn={isOwn}
              benefs={benefs}
              address={to}
              name={toName}
              onChange={(r) => { const was = toNow.current; setTo(r.address); setToName(r.name); setMemo((m) => nextRecipient({ address: was, memo: m }, r).memo) }}
              onReloadBenefs={reloadBenefs}
              invalid={!!toRefused}
              describedBy={toRefused ? 'pay-to-refused' : undefined}
            />
          </label>
          {toRefused && <div className="hint warn mt-sm" id="pay-to-refused">{t(destinationRefusalKey(toRefused, 'field'))}</div>}

          <label className="field"><span>{t('payment.value')}</span>
            <div className="payamt">
              <input className="payamt-in mono" inputMode="decimal" value={value} placeholder="0.00" onChange={(e) => setValue(e.target.value)}
                aria-invalid={blockMsg && blockIsInAmount(block) ? true : undefined} aria-describedby={blockMsg ? 'pay-block' : undefined} />
              <span className="payamt-unit">ZEC</span>
            </div>
            <div className="payamt-meta">
              {usdOn ? (
                <>
                  <span className="payamt-echo">{amountZat != null && zecToUsd(amountZat / 1e8, rate) ? `≈ ${zecToUsd(amountZat / 1e8, rate)}` : '≈ $-'}</span>
                  <span className="payamt-rate">
                    <span className="payamt-live" aria-hidden="true" />
                    {rate ? `${rate.source} · ${rateAgo(rate)}${rateIsStale(rate) ? ` · ${t('dashboard.rateStale')}` : ''}` : t('dashboard.rateNone')}
                    {' · '}<button type="button" className="linkbtn" onClick={() => void refreshRate()} disabled={rateBusy}>{rateBusy ? t('dashboard.updating') : t('dashboard.refresh')}</button>
                  </span>
                </>
              ) : (
                <button type="button" className="linkbtn" onClick={enableUsd} title={t('dashboard.usdDisclosure')}>{t('dashboard.showUsd')} ≈</button>
              )}
              <span className="payamt-avail">
                {t('payment.available')} <b className="num">{shownAvailable}</b> ZEC
              </span>
              <span className="payamt-quick">
                {/* Disabled when there is NOTHING to take a fraction of, not merely when the
                    balance is unknown. At zero spendable these four stayed live and did nothing:
                    `setFraction` computed a target of zero (or minus the fee) and set no amount.
                    Four controls that respond to a click by doing nothing, on a money screen, is
                    worse than four that are visibly unavailable. */}
                {[25, 50, 75].map((p) => (
                  <button key={p} type="button" className="payamt-max" disabled={!canTakeFraction}
                    onClick={() => setFraction(p)}>{p}%</button>
                ))}
                <button type="button" className="payamt-max" disabled={!canTakeFraction}
                  onClick={() => setFraction(100)}>{t('payment.max')}</button>
              </span>
            </div>
          </label>
          {live === false && <div className="hint" aria-live="polite">{t('common.vaultUnreachable')}</div>}

          <label className="field mt"><span>
            {t('payment.memoLabel')}{' '}
            <span className={'dim ns num' + (memoOver ? ' over' : '')}>({memoLen}/{MEMO_MAX})</span>
          </span>
            <input className="input" value={memo} onChange={(e) => setMemo(e.target.value)} aria-describedby="pay-memo-help"
              disabled={publicDest} placeholder={publicDest ? t('payment.memoDisabledPlaceholder') : ''} />
            {/* Who can read the memo, under the field: on the label it made a line that wrapped on a phone. */}
            <small className="field-help" id="pay-memo-help">{t('payment.memoHelp')}</small>
          </label>
        </div>

        {/* RIGHT: the review/orientation card — what your co-signers will see, plus fee + guidance. */}
        <aside className="pay-review">
          <div className="preview">
            <div className="pv-tag">◆ {t('payment.reviewTag')}</div>
            {proposer && <div className="pv-row"><span className="pv-k">{t('payment.pvProposes')}</span><span className="pv-v"><b>{proposer}</b></span></div>}
            <div className="pv-row"><span className="pv-k">{t('payment.pvPays')}</span><span className="pv-v"><b>{amountZat != null ? fmtZecExact(amountZat / 1e8) : (value || '-')} ZEC</b>{usdOn && amountZat != null && zecToUsd(amountZat / 1e8, rate) ? <span className="pv-usd"> ≈ {zecToUsd(amountZat / 1e8, rate)}</span> : null}</span></div>
            <div className="pv-row"><span className="pv-k">{t('payment.pvTo')}</span><span className="pv-v">{toName ? <><b>{toName}</b> · {to ? shortAddr(to) : '…'}</> : (to ? shortAddr(to) : '…')}</span></div>
            {memo.trim() && !publicDest && <div className="pv-row"><span className="pv-k">{t('payment.pvMemo')}</span><span className="pv-v">“{memo.trim()}”</span></div>}
            <div className="pv-row"><span className="pv-k">{t('payment.pvApprovals')}</span><span className="pv-v"><b>{threshold}</b> {t('payment.includingYours')}</span></div>
            <div className="pv-row"><span className="pv-k">{t('payroll.pvAfter')}</span><span className="pv-v">{afterZat === null || hideAfter ? <b className="dim">-</b> : <b className="num">{fmtZecExact(afterZat / 1e8)}</b>}</span></div>
            <div className="pv-fee mono dim">{feeZat == null ? t('payment.feeEstimateUnknown') : tr('payment.feeEstimate', { fee: fmtZecExact(feeZat / 1e8) })}</div>
          </div>

          {/* The gate fails closed now, so a member can meet a disabled button for reasons the
              screen used to stay silent about. Say which one - but never on an untouched form:
              an empty amount also parses to null, and a warning on a blank field is noise. */}
          <div role="status" id="pay-busy">{walletBusy && <div className="hint mt-sm">{t(bal ? 'wallet.busyKept' : 'wallet.busyBlocked')}</div>}</div>
          {/* The region stays mounted and the sentence swaps inside it, so a screen reader hears the
              block appear, change (reserved to confirming between two polls) and clear. */}
          <div role="status" id="pay-block">{blockMsg && <div className="hint warn mt-sm">{blockMsg}</div>}</div>
          {proposer && <div className="hint mt-sm">{tr('payment.approvalHint', { proposer, threshold, rest: threshold > 1 ? t('payment.approvalHintMore', { n: threshold - 1 }) : t('payment.approvalHintReady'), aval: threshold === 1 ? t('payment.avalSingular') : t('payment.avalPlural') })}</div>}
          {error && <div className="hint err mt-sm" role="alert">{error}</div>}

          <button className="btn ok pay-submit mt" onClick={submit} disabled={!canSubmit} aria-describedby={[walletBusy && block === 'balance-unknown' ? 'pay-busy' : null, blockMsg ? 'pay-block' : null, toRefused ? 'pay-to-refused' : null].filter(Boolean).join(' ') || undefined}>
            {busy ? t('payment.proposing') : t('payment.proposeBtn')}
          </button>
        </aside>
      </div>
      </>)}
    </main>
  )
}
