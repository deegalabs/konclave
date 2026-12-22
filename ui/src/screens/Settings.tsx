import { useEffect, useRef, useState } from 'react'
import { GOV_LABEL_KEY } from '../governance-words'
import { useToast } from '../toast'
import { copyText } from '../clipboard'
import { Skeleton, SkeletonDetail } from '../skeleton'
import Hint from '../Hint'
import { Dialog, PassphraseField, Secret, VaultPassForm } from '../components'
import CopyButton from '../CopyButton'
import { changePassphrase } from '../storage'
import { newPassphraseProblem } from '../passphrase'
import { StorageError, storageErrorKey } from '../storage-errors'
import { failureOf, isWrongPassphrase, unlockFailKey } from '../unlock'
import { useNavigate, Link } from 'react-router-dom'
import { Seal } from '../components'
import { PageHeader, PageFooter } from '../page'
import { useT, useTr } from '../i18n'
import { loadPrfWrap, savePrfWrap, clearPrfWrap } from '../prf-store'
import { enrolPrf } from '../prf-wrap'
import { DENIAL_COPY } from '../prf-denial-copy'
import { readSecretFor } from '../session'
import { buildVaultBackup, incompleteNotices } from '../build-backup'
import { ReleaseCheck } from '../release-check'
import { sealAgain, stillInClear, whileKept } from '../vault-local'
import { getVault, health, shortAddr, deleteVault, IS_NET, type Vault } from '../api'
import { vaultNetwork } from '../TestAmounts'
import { getSelectedVault, pinnedAnswer, refusalKey, shownVault } from '../shown-vault'
import { listVaults, type Governance, type VaultPublic } from '../storage'
import { removeVaultFromDevice, clearVaultTraces } from '../remove-vault'
import { RemoveVaultDialog, type RemoveResult } from '../remove-vault-dialog'
import { trustRows, type Cell } from '../trust-facts'
import { downloadText } from '../download'
import { vaultFingerprint } from '../format'
import { ReceiversRepair } from './ReceiversRepair'
import { SeatRecord } from './SeatRecord'
import { BackupCheckDialog } from './BackupCheck'
import { getCoordMode, setCoordMode, getCustomHelper, localCoordAvailable, HELPER_BASE, type CoordMode } from '../helper'
import { parseServiceUrl, readServiceUrl } from '../service-url'
import { isDesktop } from '../platform'

/**
 * Per-vault settings (redesign Fase 0). Shows the vault's public identity (quorum, group,
 * address, members) and the local-device controls: the unlock method and "remove from this
 * device". Network is shown only once the vault carries it (Fase 2 wires per-vault network);
 * until then we do not invent one.
 */
export default function Settings() {
  const t = useT()
  const toast = useToast()
  const tr = useTr()
  const nav = useNavigate()
  // Coordination mode (desktop): our helper / your own / local. Persist + reload so netMode
  // recomputes app-wide. The helper stays blind in every mode.
  const [coord, setCoord] = useState<CoordMode>(getCoordMode())
  const [helperUrl, setHelperUrl] = useState(getCustomHelper())
  // One rule for the address (#1067): the field says why it is refused, and a refused one is not
  // stored and does not reload. A stored address the rule refuses is not used and not shown back
  // (it may carry a password); the member is told it was set aside.
  const applyCoord = (mode: CoordMode, url?: string) => { if (setCoordMode(mode, url) === null) location.reload() }
  const helperCheck = parseServiceUrl(helperUrl)
  const stored = readServiceUrl('coordinator')
  const storedRefusal = stored && !stored.ok ? stored.reason : null
  const [vault, setVault] = useState<Vault | null>(null)
  const [gov, setGov] = useState<Governance | null>(null)
  // Private (the vault holds S) or open; undefined until the record was read, never asserted.
  const [secured, setSecured] = useState<boolean | undefined>(undefined)
  const [live, setLive] = useState<boolean | null>(null)
  const [confirming, setConfirming] = useState(false)
  // The vault fingerprint: a PUBLIC anti-impostor code members compare out of band. It lives here in
  // Settings (with the other vault-identity facts), not on the Signers roster (#160).
  const [fp, setFp] = useState<string | null>(null)
  const [localRec, setLocalRec] = useState<VaultPublic | null>(null)
  // #469: everything below the vault card is gated on an async chain (health -> getVault ->
  // listVaults -> fingerprint), and until it lands the sections are simply ABSENT - they pop in one
  // by one. Worse, the danger zone renders `removeNoLocal` meanwhile, which asserts this device
  // holds nothing of the vault. That is not slowness, it is a wrong answer shown confidently, so
  // the fix is to say "loading" rather than to say the wrong thing faster.
  // The vault this screen opened on, pinned once. The selection is shared by every tab of the browser
  // and changes under us; what this screen shows and acts on is this one, and every action asks
  // `shownVault` whether it is still the selected one before it does anything.
  const [pinned] = useState(() => getSelectedVault())
  // What this device could not seal for the vault this screen opened on. Decided from the device's own
  // record and storage, never from the coordinator's answer: an unreachable coordinator must not hide it.
  const [clearLeft, setClearLeft] = useState(false)
  const [sealingAgain, setSealingAgain] = useState(false)
  // What the polite region says (a dictionary key): the warning when it appears, and a retry that
  // still could not encrypt or found the vault locked. A retry that did is said by the line that takes
  // the focus instead.
  const [clearSaid, setClearSaid] = useState<string | null>(null)
  // What the last retry left to say inside the card: still in the clear, or the vault locked meanwhile.
  const [retrySaid, setRetrySaid] = useState<'set.stillInClearStill' | 'set.stillInClearLocked' | null>(null)
  const [sealedNow, setSealedNow] = useState(false)
  const sealedRef = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (sealedNow) sealedRef.current?.focus() }, [sealedNow])
  useEffect(() => {
    if (!pinned) return
    let on = true
    void (async () => {
      try {
        // Only a protected vault has a session key here, so an open one answers no list.
        const left = await stillInClear(pinned)
        if (on && left.length > 0) { setClearLeft(true); setClearSaid('set.stillInClearTitle') }
      } catch { /* a failed read leaves the notice as it was */ }
    })()
    return () => { on = false }
  }, [pinned])
  const retrySeal = async () => {
    if (!pinned || sealingAgain) return
    setSealingAgain(true)
    setRetrySaid(null)
    setClearSaid(null)
    let left: unknown[] | null = null
    let threw = false
    try { left = await sealAgain(pinned) } catch { threw = true /* said below, the warning stays */ }
    setSealingAgain(false)
    if (left !== null && left.length === 0) { setClearLeft(false); setSealedNow(true); return }
    // Not tried (the vault locked meanwhile, null), or tried and still in the clear: the focus stays on
    // the button, the warning stays, and the region says which. A throw is counted as still in the clear.
    const said = left === null && !threw ? 'set.stillInClearLocked' : 'set.stillInClearStill'
    setRetrySaid(said)
    setClearSaid(said)
  }
  // The first answer was about another vault and was dropped: nothing is known of THIS one.
  const [foreign, setForeign] = useState(false)
  const [settled, setSettled] = useState(false)
  // Export this vault (#214): only for vaults with a local encrypted record on this device (the
  // browser-native/relay path). The export is the sealed share + public record; never plaintext.
  const [hasLocal, setHasLocal] = useState(false)
  const [xpOpen, setXpOpen] = useState(false)
  const [xpPass, setXpPass] = useState('')
  const [xpBusy, setXpBusy] = useState(false)
  const [xpErr, setXpErr] = useState<string | null>(null)

  useEffect(() => {
    let on = true
    void (async () => {
      const ok = await health()
      if (!on) return
      setLive(ok)
      // The identity we fingerprint: a real vault's group key when we have one, else the vault id.
      // Never a stand-in: a fabricated fingerprint would be compared out of band as if it were real.
      let identity: string | null = null
      if (ok) {
        // An answer about another vault than the pinned one is no answer: the selection moved while
        // we waited, and this screen must not turn into the other vault.
        const got = await getVault()
        const v = pinnedAnswer(pinned, got)
        if (on && got && !v) setForeign(true)
        if (on && v) setVault(v)
        // Governance is public vault metadata kept on-device (browser-native). Match by id; older
        // vaults without the field read as 'open' (the historical behavior).
        if (v) {
          identity = v.id
          try {
            const saved = await listVaults()
            const found = saved.find((s) => s.id === v.id)
            if (on) {
              setGov(found?.governance ?? 'open'); setHasLocal(!!found); setLocalRec(found ?? null); setSecured(found?.secured)
            }
            if (found?.groupKey) identity = found.groupKey
          } catch { /* no local record (local-bridge mode) - leave governance unshown */ }
        }
      }
      if (identity) {
        try {
          const code = await vaultFingerprint(identity)
          if (on) setFp(code)
        } catch { /* WebCrypto unavailable - skip the fingerprint callout */ }
      }
    })()
      .finally(() => { if (on) setSettled(true) })
    return () => { on = false }
  }, [pinned])

  // #468: the passkey shortcut, enrolled from here. `S` only - signing still asks for the
  // passphrase, which is the separation the whole thing exists for.
  // `pinned` is the vault; without one (the local bridge picks its own) it is the one the bridge answered for.
  const shownId = pinned ?? vault?.id ?? null
  // The record's RAW name, not the card's display fallback (vault-username.ts).
  const passVault = localRec ? { name: localRec.name, id: localRec.id } : null
  const [hasPasskey, setHasPasskey] = useState(false)
  const [bcOpen, setBcOpen] = useState(false)
  const [pkBusy, setPkBusy] = useState(false)
  const [pkErr, setPkErr] = useState<string | null>(null)
  // Decided by the maintainer on 2026-11-06: the passkey just created may sync (BE read from its authenticator data). Shown once, after
  // enrolment, and never blocking it: the shortcut is per device by design, so a synced passkey is
  // the case it does not rely on, and the member is owed that sentence before they do.
  const [pkSynced, setPkSynced] = useState(false)
  useEffect(() => { setHasPasskey(!!(shownId && loadPrfWrap(shownId))) }, [shownId])
  // Offered only when this device can actually do it: a vault selected, `S` in the session, and a
  // browser with WebAuthn. Advertising a control that cannot work is worse than not offering it.
  const canEnrol = !!shownId && !!readSecretFor(shownId) && typeof navigator !== 'undefined' && !!navigator.credentials

  async function addPasskey() {
    if (!shownId) return
    const shown = shownVault(shownId)
    if (!shown.ok) { setPkErr(t(refusalKey(shown, 'settings'))); return }
    const id = shown.id // the only id used below
    const s = readSecretFor(id)
    if (!s) { setPkErr(t('settings.passkeyNeedUnlock')); return }
    setPkBusy(true); setPkErr(null); setPkSynced(false)
    try {
      const label = vault?.name || t('settings.vault')
      const kept = whileKept(id) // taken before the prompt: a vault removed while it is open is not written back
      const r = await enrolPrf(navigator.credentials, id, s, location.hostname, label)
      // `enrolPrf` returns a denial rather than a wrap on ANY failure, cancellation included.
      // Nothing is stored, and the passphrase is untouched - a shortcut that fails must cost
      // nothing. What it must NOT do is fail namelessly: #538 was two days of guessing because
      // this screen said the same sentence whichever of them had happened.
      if (typeof r === 'string') { setPkErr(t(DENIAL_COPY[r])); return }
      // A removal while the prompt was open stopped the save: said, like every other way this fails.
      // The save's own answer is read, not the check again, so the screen says what was done.
      if (!savePrfWrap(id, r, kept)) { setPkErr(t('error.storageRemoved')); return }
      setHasPasskey(true)
      // Only a BE we read as SET earns the notice. Null (nothing readable) is unknown, not a reason
      // to alarm anyone, and the always-shown access note below already says the rule.
      setPkSynced(r.backupEligible === true)
    } finally {
      setPkBusy(false)
    }
  }

  /** Forget the wrap on THIS device. The vault is untouched: the passphrase still opens it. */
  function dropPasskey() {
    if (!shownId) return
    const shown = shownVault(shownId)
    if (!shown.ok) { setPkErr(t(refusalKey(shown, 'settings'))); return }
    clearPrfWrap(shown.id)
    setHasPasskey(false)
    setPkErr(null)
    setPkSynced(false)
  }

  // #470: rotating the passphrase that seals this device's share. Local and per DEVICE - the
  // member's other machines keep theirs, which the copy says because the mechanics cannot.
  const [rotOpen, setRotOpen] = useState(false)
  const [rotOld, setRotOld] = useState('')
  const [rotNew, setRotNew] = useState('')
  const [rotNew2, setRotNew2] = useState('')
  const [rotBusy, setRotBusy] = useState(false)
  const [rotErr, setRotErr] = useState<string | null>(null)
  const [rotDone, setRotDone] = useState(false)
  // Which field the error is about (aria-invalid belongs on that one only), and whether this screen
  // is still mounted when the rotation ends: it finishes either way, and the member must hear how.
  const [rotAt, setRotAt] = useState<'old' | 'new' | 'new2' | null>(null)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  // A failed rotation re-enables the form: put focus back on the button that was pressed, which
  // was disabled and lost it (the error line is role="alert"). Same as the /net protect form (#928).
  const rotBtnRef = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (rotErr && !rotBusy) rotBtnRef.current?.focus() }, [rotErr, rotBusy])

  function resetRotate() {
    // One guard for Cancel, Esc and the backdrop: the rotation finishes either way, and would then
    // report on a dialog the member believes they cancelled. "Export first" is disabled while busy
    // as well, because it opens the export AFTER this returns.
    if (rotBusy) return
    setRotOpen(false); setRotOld(''); setRotNew(''); setRotNew2(''); setRotErr(null); setRotDone(false)
  }

  async function doRotate() {
    if (!shownId) return
    const shown = shownVault(shownId)
    if (!shown.ok) { setRotErr(t(refusalKey(shown, 'settings'))); return }
    const id = shown.id // the only id used below
    if (rotNew !== rotNew2) { setRotErr(t('rotate.errMismatch')); setRotAt('new2'); return }
    setRotBusy(true); setRotErr(null)
    try {
      await changePassphrase(id, rotOld, rotNew)
      if (!mounted.current) { toast.ok(t('rotate.done')); return }
      setRotDone(true)
      setRotOld(''); setRotNew(''); setRotNew2('')
    } catch (e) {
      // `changePassphrase` proves the new seal opens before it writes, so a failure here means the
      // record was NOT touched - which is what the message promises.
      const msg = e instanceof StorageError && e.code === 'same-passphrase' ? t('rotate.errSame')
        : e instanceof StorageError && e.code === 'sealed-field-unreadable' ? t('storage.err.sealedFieldUnreadable')
        : e instanceof StorageError && e.code === 'weak-passphrase' ? t('storage.err.weakPassphrase')
        : t(isWrongPassphrase(e) ? 'rotate.errWrong' : unlockFailKey(failureOf(e)))
      if (!mounted.current) { toast.err(msg); return }
      setRotErr(msg)
      setRotAt(e instanceof StorageError && (e.code === 'same-passphrase' || e.code === 'weak-passphrase') ? 'new'
        : isWrongPassphrase(e) ? 'old' : null)
    } finally {
      setRotBusy(false)
    }
  }

  async function runExport(): Promise<{ json: string; name: string; complete: boolean } | null> {
    setXpErr(null)
    if (!shownId) { setXpErr(t('export.errNoVault')); return null }
    const shown = shownVault(shownId)
    if (!shown.ok) { setXpErr(t(refusalKey(shown, 'settings'))); return null }
    const id = shown.id // the only id used below
    if (xpPass.length < 1) { setXpErr(t('export.errPass')); return null }
    try {
      // The viewing key and the scan floor ride in the export so it can REBUILD the vault, not just
      // restore the seat (#214/#434/#480); the share in session opens the coordinator's sealed
      // answer (#481). All of it lives in the one builder, shared with the creation and the vault card.
      const b = await buildVaultBackup(id, xpPass, vault?.name)
      // A file that restores the seat and not the vault is still worth having, and has to say so.
      const said = incompleteNotices(b).map((k) => t(k))
      if (said.length) setXpErr(said.join(' '))
      return { json: b.json, name: b.name, complete: b.complete }
    } catch (e) {
      // A damaged record or another seat's share is said as the unlock says it, not as a bad backup file.
      const f = failureOf(e)
      setXpErr(f.damaged || f.notThisSeat ? t(unlockFailKey(f)) : t(storageErrorKey(e, 'export.errGeneric')))
      return null
    }
  }
  // Success closes the dialog, which also clears the typed passphrase from state, and lets the
  // toast be the one notice on a page with no modal over it. An INCOMPLETE file is not that success:
  // closing would clear the warning that says what the file lacks, and "Download started" would be
  // the only thing left on the page. So the dialog stays open, with the warning, and no toast.
  function closeExport() { setXpOpen(false); setXpPass(''); setXpErr(null) }
  async function exportDownload() {
    setXpBusy(true)
    const out = await runExport()
    setXpBusy(false)
    if (!out) return
    // A download the browser refused is said in the dialog, which stays open with "Copy" beside it:
    // closing it on "Download started" left the member believing a backup existed that never did.
    if (!downloadText(out.name, out.json)) { setXpErr(t('export.errDownload')); return }
    if (!out.complete) return
    closeExport(); toast.ok(t('toast.backupSaved'))
  }
  async function exportCopy() {
    setXpBusy(true)
    const out = await runExport()
    setXpBusy(false)
    if (out) {
      if (!(await copyText(out.json))) { setXpErr(t('export.errClipboard')); return }
      if (!out.complete) return
      closeExport(); toast.ok(t('toast.backupCopied'))
    }
  }

  // The quorum as `getVault` gives it: the device's own record first, the server's answer only without one.
  const thr = vault?.threshold ?? 2
  const n = vault?.total ?? 3
  const network = vaultNetwork(vault)

  // Two worlds, one control (#426). On the web the vault lives in THIS browser, so removing it is a
  // local delete - the record carries the sealed share, so dropping it gives up this device's ability
  // to sign. On the local bridge the orchestrator owns the record and deletes it, and checks the name.
  async function removeFromDevice(typed: string): Promise<RemoveResult> {
    if (!vault) return 'fail'
    const shown = shownVault(shownId)
    if (!shown.ok) return shown.gone ? 'gone' : 'changed'
    const id = shown.id // the only id used below
    if (IS_NET) return (await removeVaultFromDevice(id)) ? 'ok' : 'fail'
    const res = await deleteVault(id, undefined, typed.trim())
    if (res.ok) { clearVaultTraces(id); return 'ok' }
    return res.wrong ? 'wrong' : 'fail'
  }

  return (
    <main className="page">
      {/* No invented quorum. `thr`/`n` fall back to 2 and 3, so until `getVault` answered, every
          vault in the world was announced as 2/3 - in the subtitle AND stamped into the 90px seal.
          That is the exact defect the sections below were fixed for. The quorum is also stated once
          now, in the vault table, instead of three times in three renderings. */}
      <PageHeader
        eyebrow={t('settings.eyebrow')}
        title={t('settings.title')}
        subtitle={vault?.name ?? t('settings.vault')}
        actions={vault ? <Seal t={vault.threshold} n={vault.total} /> : undefined}
      />


      {/* Coordination - WHERE the blind ceremony helper lives (desktop). Our hosted helper, your
          own, or fully local (no helper). The helper never sees a share in any mode. */}
      {isDesktop && (
        <>
          <section className="set-list mt">
            <div className="set-row">
              <span className="set-k">{t('settings.coordination')}<Hint>{t('settings.coordHint')}</Hint></span>
              <span className="set-v" style={{ display: 'inline-flex', gap: 8, flexWrap: 'wrap' }}>
                {HELPER_BASE && (
                  <button type="button" className={'btn' + (coord === 'ours' ? ' ok' : ' ghost')} onClick={() => applyCoord('ours')}>{t('settings.coordHosted')}</button>
                )}
                <button type="button" className={'btn' + (coord === 'custom' ? ' ok' : ' ghost')} onClick={() => setCoord('custom')}>{t('settings.coordCustom')}</button>
                {/* Hidden on desktop until #212: the shell embeds no local bridge, so "local" would
                    route the whole vault to nothing (#664). */}
                {localCoordAvailable() && (
                  <button type="button" className={'btn' + (coord === 'local' ? ' ok' : ' ghost')} onClick={() => applyCoord('local')}>{t('settings.coordLocal')}</button>
                )}
              </span>
            </div>
            {coord === 'custom' && (
              <div className="set-row" style={{ gap: 8 }}>
                <input className="unlock-input mono" style={{ flex: 1 }} inputMode="url" placeholder={t('settings.coordUrlPlaceholder')} value={helperUrl} onChange={(e) => setHelperUrl(e.target.value)} />
                <button type="button" className="btn ok" disabled={!helperCheck.ok} onClick={() => applyCoord('custom', helperUrl)}>{t('settings.coordSave')}</button>
              </div>
            )}
            {coord === 'custom' && helperUrl.trim() !== '' && !helperCheck.ok && (
              <div className="unlock-err" role="alert">{t(`serviceUrl.${helperCheck.reason}`)}</div>
            )}
            {coord === 'custom' && helperUrl.trim() === '' && storedRefusal && (
              <div className="unlock-err" role="alert">{t('serviceUrl.storedRefused', { reason: t(`serviceUrl.${storedRefusal}`) })}</div>
            )}
          </section>
        </>
      )}

      {/* Relay selection (#213) is PARKED (single relay via VITE_RELAY_BASE for now); the picker lives
          on the feat/relay-in-invite branch until a real relay network exists. */}

      {/* What this device could not encrypt, outside the wait for the coordinator: a coordinator that
          never answers keeps the skeleton below, never this. The region is there from the first render
          and carries only the words to announce; the card beside it is a note. */}
      <p role="status" className="visually-hidden">{clearSaid ? t(clearSaid) : ''}</p>
      {clearLeft && (
        <div className="plain-key still-in-clear" role="note" aria-labelledby="still-in-clear-title">
          <strong id="still-in-clear-title">{t('set.stillInClearTitle')}</strong>
          <p className="dim">{t('set.stillInClearLead')}</p>
          {retrySaid && <p>{t(retrySaid)}</p>}
          {/* aria-disabled, not disabled: a disabled button drops the focus to the page. */}
          <button type="button" className="btn sm-btn" aria-disabled={sealingAgain || undefined} onClick={() => void retrySeal()}>
            {t(sealingAgain ? 'set.stillInClearBusy' : 'set.stillInClearRetry')}
          </button>
        </div>
      )}
      {sealedNow && <p className="dim still-in-clear" ref={sealedRef} tabIndex={-1}>{t('set.stillInClearDone')}</p>}

      {live === null && <SkeletonDetail rows={4} />}

      {live !== null && <>
      <div className="set-body">
      <h2 className="set-sec" id="s-vault">{t('set.secVault')}</h2>
      <div className="set-list">
        {network && (
          <div className="set-row">
            <span className="set-k">{t('settings.network')}</span>
            <span className="set-v"><span className="set-badge">{network === 'test' ? 'testnet' : 'mainnet'}</span></span>
          </div>
        )}
        <div className="set-row">
          <span className="set-k">{t('settings.quorum')}</span>
          {/* Figures are mono. The contract has no exception for small ones. */}
          <span className="set-v mono">{thr} / {n}</span>
        </div>
        {localRec?.viewingFingerprint && (
          <div className="set-row">
            <span className="set-k">{t('set.viewingCode')}</span>
            <span className="set-v mono">{localRec.viewingFingerprint}</span>
            <span className="set-hint">{t('set.viewingCodeHintFull')}</span>
          </div>
        )}
        <div className="set-row">
          <span className="set-k">{t('settings.members')}</span>
          {/* `?? n` reported the CONFIGURED total as the seated count when the list was missing -
              a number standing in for a different number. It says nothing until it knows. */}
          <span className="set-v mono">{vault?.member_list?.length ?? '-'}</span>
        </div>
        <div className="set-row">
          <span className="set-k">{t('settings.address')}</span>
          {/* The tarja. This is the value that ties the vault to the chain, and Settings may be on
              screen while someone is looking over a shoulder. The app already veils it elsewhere
              through the same global reveal, so showing it in clear HERE was the inconsistency. */}
          <span className="set-v mono">
            {vault?.orchard_address ? <Secret sm>{shortAddr(vault.orchard_address)}</Secret> : '-'}
          </span>
        </div>
        {/* The "Chave do grupo" row is GONE. It printed a truncated public key in hex on a screen
            whose rule is that the member sees vault, members, approval, payment - and the
            fingerprint below is derived from that same material, which is the speakable form of
            the identical fact. One of the two was redundant, and it was this one. */}
        {settled && fp && (
          <div className="set-row">
            <span className="set-k">{t('set.fingerprint')}</span>
            <span className="set-v">
              <span className="set-val-txt mono">{fp}</span>
              <CopyButton value={fp} />
            </span>
          </div>
        )}
        {!settled && (
          <div className="set-row">
            <Skeleton width={90} height={12} />
            <Skeleton width={150} height={12} />
          </div>
        )}
      </div>
      <p className="set-hint">{tr('members.fpHelp')}</p>

      <h2 className="set-sec" id="s-access">{t('set.secAccess')}</h2>
      <div className="set-list">
        {/* #468: this row used to render a FIXED string - "passphrase on this device" - regardless
            of what the device actually held, so it was a label pretending to be state. It is also
            the only sensible home for turning the passkey shortcut ON: enrolment needs `S`, which
            exists only once the vault is unlocked, so it cannot be offered at the lock screen
            before the first passphrase. Turn it on here once; the lock screen offers it from then
            on. Per device, because the spec guarantees nothing about PRF output surviving a
            passkey sync. */}
        <div className="set-row">
          <span className="set-k">{t('set.readRow')}</span>
          <span className="set-v">
            <span className="set-val-txt">{hasPasskey ? t('set.passkeyValue') : t('set.readValuePass')}</span>
            {(hasPasskey || canEnrol) && (
              <span className="set-actions">
                {hasPasskey ? (
                  <button type="button" className="btn ghost sm-btn" onClick={dropPasskey}>{t('set.passkeyOff')}</button>
                ) : (
                  <button type="button" className="btn ghost sm-btn" disabled={pkBusy} onClick={() => void addPasskey()}>
                    {pkBusy ? t('settings.passkeyBusy') : t('set.passkeyOn')}
                  </button>
                )}
              </span>
            )}
          </span>
        </div>
        {/* Two rows, not one with a "+". "passphrase + this device" reads as a requirement for
            both; the truth is the opposite - the shortcut opens the BOOKS, and spending still
            demands the passphrase. A row that cannot be acted on is the honest way to say a rule
            that has no setting. */}
        <div className="set-row">
          <span className="set-k">{t('set.spendRow')}</span>
          <span className="set-v"><span className="set-val-txt">{t('set.spendValue')}</span></span>
        </div>
        {pkErr && <div className="unlock-err" role="alert">{pkErr}</div>}
      </div>
      {hasPasskey && pkSynced && <p className="set-hint" role="status">{t('settings.passkeySynced')}</p>}
      {/* On every device, whether or not it can use a passkey (a device that cannot must still learn
          the rule it is subject to), except under the synced-passkey notice, which already says it. */}
      {!(hasPasskey && pkSynced) && <p className="set-hint">{t('set.accessNote')}</p>}

      {gov && (
        <>
          <h2 className="set-sec" id="s-gov">{t('set.secGov')}</h2>
          <div className="set-list">
            <div className="set-row">
              <span className="set-k">{t('settings.governance')}<Hint>{t('settings.govNote')}</Hint></span>
              {/* The mode's name from the one map the creation form and the code check use (#1286):
                  never "Open", which is the badge of an unprotected vault, and never "No quorum",
                  since moving funds needs the quorum in both modes. */}
              <span className="set-v">{t(GOV_LABEL_KEY[gov === 'quorum' ? 'quorum' : 'open'])}</span>
            </div>
          </div>
        </>
      )}

      {hasLocal && secured !== undefined && (
        <>
          {/* The trust panel: who sees what and who can do what, for THIS vault, from the one fact
              the device holds (private or open). What it cannot see (the write gate, every seat's
              registration) is said as such. The cells are short words; the clauses are the limits. */}
          <h2 className="set-sec" id="s-trust">{t('set.secTrust')}</h2>
          <p className="set-hint trust-intro">
            {secured
              ? <span className="set-badge trust-badge" title={t('vaults.securedHint')}>{t('vaults.securedBadge')}</span>
              : <span className="set-badge trust-badge open" title={t('vaults.openHint')}>⚠ {t('vaults.openBadge')}</span>}
            {' '}{t('trust.summary')}
          </p>
          {/* The table and its limits, closed until the member opens them: native, so the keyboard and
              a screen reader get it with no script. On a phone the table scrolls sideways inside. */}
          <details className="trust-details">
            <summary>{t('trust.disclosure')}</summary>
            <p className="set-hint">{t('trust.intro')}</p>
            {/* A five-column table scrolls sideways on a phone: the region is named and reachable. */}
            <div className="trust-wrap" role="region" aria-labelledby="s-trust" tabIndex={0}>
              <table className="tbl trust-grid" aria-labelledby="s-trust">
                <thead>
                  <tr>
                    <th scope="col">{t('trust.what')}</th>
                    {(['members', 'server', 'relay', 'link'] as const).map((p) => <th scope="col" key={p}>{t('trust.party.' + p)}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {trustRows({ secured, threshold: thr, total: n }).map((r) => (
                    <tr key={r.what}>
                      <th scope="row">{t('trust.row.' + r.what)}</th>
                      {(['members', 'server', 'relay', 'link'] as const).map((p) => {
                        const c: Cell = r.cells[p]
                        return <td key={p} className={'trust-cell ' + c}>{c === 'quorum' ? t('trust.cell.quorum', { t: thr, n }) : t('trust.cell.' + c)}</td>
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="set-hint">{t('trust.limits')}</p>
            <ul className="trust-limits">
              <li>{t('trust.limit.builds')}</li>
              <li>{t('trust.limit.viewingKey')}</li>
              <li>{t('trust.limit.relay')}</li>
              <li>{t('trust.limit.gate')}</li>
              <li>{t('trust.limit.metadata')}</li>
              {secured && <li>{t('trust.limit.private')}</li>}
              <li>{t('trust.limit.product')}</li>
              <li>{t('trust.limit.audit')}</li>
            </ul>
            <p className="set-hint">{t('trust.limitsNotAll')}</p>
          </details>
          <p className="set-hint"><Link to="/docs/security">{t('trust.more')}</Link></p>
        </>
      )}

      <h2 className="set-sec" id="s-keys">{t('set.secKeys')}</h2>
      {!settled ? (
        <div className="set-list">
          <div className="set-row"><Skeleton width={130} height={12} /><Skeleton width={96} height={34} radius={10} /></div>
          <div className="set-row"><Skeleton width={150} height={12} /><Skeleton width={96} height={34} radius={10} /></div>
        </div>
      ) : hasLocal ? (
        <div className="set-list">
          {/* Export comes FIRST because rotating depends on it: the rotation dialog tells the
              member to make one, and it used to live in a different section with no link between
              them. Both are `…` because both now open a dialog - the ellipsis was already there,
              describing a pattern the code did not have. */}
          <div className="set-row">
            <span className="set-k">{t('export.title')}<Hint>{t('export.note')}</Hint></span>
            <span className="set-v"><span className="set-actions">
              <button type="button" className="btn ghost sm-btn" onClick={() => { setXpOpen(true); setXpErr(null) }}>
                {t('export.open')}
              </button>
            </span></span>
          </div>
          {/* Right after export: a copy nobody has opened is an assumption (#584). */}
          <div className="set-row">
            <span className="set-k">{t('bcheck.title')}<Hint>{t('bcheck.note')}</Hint></span>
            <span className="set-v"><span className="set-actions">
              <button type="button" className="btn ghost sm-btn" onClick={() => setBcOpen(true)}>
                {t('bcheck.open')}
              </button>
            </span></span>
          </div>
          <div className="set-row">
            <span className="set-k">{t('rotate.btn')}</span>
            <span className="set-v"><span className="set-actions">
              <button type="button" className="btn ghost sm-btn" onClick={() => setRotOpen(true)}>
                {t('rotate.open')}
              </button>
            </span></span>
          </div>
        </div>
      ) : null}
      {/* What the coordinator should hold for this device's seat, read from the unlocked share, for
          when the group compares it with the coordinator's record (RECOVERY F). Closed by default. */}
      {settled && hasLocal && localRec && <SeatRecord vaultId={localRec.id} />}

      {localRec && <ReceiversRepair rec={localRec} onDone={() => { void listVaults().then((all) => setLocalRec(all.find((v) => v.id === localRec.id) ?? null)) }} />}

      <h2 className="set-sec" id="s-remove">{t('set.secRemove')}</h2>
      <section className="set-danger">
        {/* The old note said what is NOT lost ("nothing is deleted from the network"), which is
            true and hides the part that matters. This says the cost. */}
        <p className="set-danger-note">{t('set.removeCost')} <Link to="/docs/recovery">{t('set.loseDevice')}</Link></p>
        {!settled ? (
          /* NOT `removeNoLocal`. Until `listVaults` answers, "this device holds nothing of the
             vault" is a guess, and it is the alarming one - so the row waits instead. */
          <Skeleton width={180} height={38} radius={10} />
        ) : foreign ? (
          /* The answer was about another vault and was dropped, so what this device keeps of THIS one
             is unknown, and "it keeps nothing" would be false. */
          <p className="set-danger-note">{t(refusalKey({}, 'settings'))}</p>
        ) : IS_NET && !hasLocal ? (
          /* Nothing of this vault is on this device - it is read through the helper. There is no
             share to give up, so the honest thing is to say so rather than offer a dead button. */
          <p className="set-danger-note">{t('settings.removeNoLocal')}</p>
        ) : (
          <button type="button" className="btn danger" onClick={() => setConfirming(true)}>
            {t('settings.remove')}
          </button>
        )}
      </section>
      </div>
      </>}
      {/* Which build this is and where its release page is: the same for every vault, so it sits
          outside the wait on the coordinator above and waits on nothing (#605). */}
      <div className="set-body">
        <ReleaseCheck />
      </div>

      {confirming && vault && (
        <RemoveVaultDialog id={vault.id}
          // The word to type comes from this device's record: the vault read answers a stand-in
          // name for a vault with none, which the other screens never ask for (#1083).
          name={localRec?.id === vault.id ? localRec.name : vault.name}
          remove={removeFromDevice}
          onExport={hasLocal ? () => { setConfirming(false); setXpErr(null); setXpOpen(true); document.getElementById('s-keys')?.scrollIntoView({ block: 'start' }) } : undefined}
          onClose={() => setConfirming(false)}
          onRemoved={() => nav('/vaults')} />
      )}

      {/* Both disclosures are DIALOGS now. As inline cards they pushed the page ~260px, so the
          member lost their place; the dismiss lived in the row ABOVE the form, off-screen on a
          phone; and after success the only way out was a button labelled "Cancel". `Dialog` brings
          the focus trap, Escape, and focus return that were all missing. */}
      {rotOpen && (
        <Dialog className="unlock-overlay" cardClassName="unlock-card" labelledBy="rot-title"
          onClose={resetRotate}>
          <div className="rd-eyebrow">{t('vaults.protectedVault')}</div>
          <h2 id="rot-title">{t('rotate.btn')}</h2>
          {rotDone ? (
            <>
              <div className="dlg-ok" role="status">
                <b>{t('rotate.doneTitle')}</b> {t('rotate.doneBody')}
              </div>
              {/* The reminder belongs HERE, because this is the moment the old export went stale. */}
              <p className="set-hint" style={{ margin: '0 0 4px' }}>{t('rotate.doneExport')}</p>
              <div className="unlock-btns">
                <button className="rd-enter" onClick={() => { resetRotate(); setXpOpen(true) }}>
                  {t('rotate.exportNow')}
                </button>
                {/* "Concluir", never "Cancelar". The member just rotated the passphrase that seals
                    their share; an exit that reads as "undo" is the wrong last word. */}
                <button className="rd-enter primary" onClick={resetRotate}>{t('rotate.finish')}</button>
              </div>
            </>
          ) : (
            <>
              {/* The warning comes BEFORE the fields. It used to render below the confirm button,
                  and error prevention past the commit point prevents nothing. */}
              <div className="dlg-warn">
                <b>{t('rotate.note')}</b>{' '}
                <button type="button" className="lnk" disabled={rotBusy} onClick={() => { resetRotate(); setXpOpen(true) }}>
                  {t('rotate.exportFirst')}
                </button>
              </div>
              {rotErr && <div className="unlock-err" id="rot-err" role="alert">{rotErr}</div>}
              <VaultPassForm vault={passVault}>
              {/* readOnly while it verifies: what is sealed is what was typed at the press (#928). */}
              <div className="field">
                <PassphraseField label={t('rotate.currentLabel')} value={rotOld}
                  onChange={(v) => { setRotOld(v); setRotErr(null) }}
                  placeholder={t('rotate.currentPlaceholder')} autoFocus readOnly={rotBusy}
                  autoComplete="current-password" choosing={false} invalid={!!rotErr && rotAt === 'old'} />
              </div>
              <div className="field">
                <PassphraseField label={t('rotate.newLabel')} value={rotNew} readOnly={rotBusy} invalid={!!rotErr && rotAt === 'new'}
                  autoComplete="new-password" onChange={(v) => { setRotNew(v); setRotErr(null) }} />
              </div>
              <div className="field">
                <PassphraseField label={t('rotate.new2Label')} value={rotNew2} readOnly={rotBusy}
                  autoComplete="new-password"
                  onChange={(v) => { setRotNew2(v); setRotErr(null) }} choosing={false}
                  invalid={!!rotErr && rotAt === 'new2'} />
              </div>
              <div className="unlock-btns">
                <button type="button" className="rd-enter" disabled={rotBusy} onClick={resetRotate}>{t('common.cancel')}</button>
                <button type="button" className="rd-enter primary" ref={rotBtnRef} aria-describedby={rotErr ? 'rot-err' : undefined} disabled={rotBusy || !rotOld || !rotNew || !rotNew2 || !!newPassphraseProblem(rotNew)}
                  onClick={() => void doRotate()}>
                  {rotBusy ? t('vaults.verifying') : t('rotate.confirm')}
                </button>
              </div>
              </VaultPassForm>
            </>
          )}
        </Dialog>
      )}

      {xpOpen && (
        <Dialog className="unlock-overlay" cardClassName="unlock-card" labelledBy="xp-title"
          onClose={() => { setXpOpen(false); setXpPass(''); setXpErr(null) }}>
          <div className="rd-eyebrow">{t('vaults.protectedVault')}</div>
          <h2 id="xp-title">{t('export.title')}</h2>
          <p>{t('export.help')}</p>
          {/* The moment a member is most likely to act on it: they have just made the file and are
              deciding where to put it. The docs page tells them to save the instructions WITH it,
              which is the part nobody does later (#486). */}
          <p className="dlg-link">
            <Link to="/docs/recovery" onClick={() => { setXpOpen(false); setXpPass(''); setXpErr(null) }}>
              {t('export.howToOpen')}
            </Link>
          </p>
          {xpErr && <div className="unlock-err" role="alert">{xpErr}</div>}
          <VaultPassForm vault={passVault}>
          <div className="field">
            <PassphraseField label={t('export.currentLabel')} value={xpPass}
              onChange={(v) => { setXpPass(v); setXpErr(null) }}
              autoFocus autoComplete="current-password" choosing={false} invalid={!!xpErr} />
          </div>
          <div className="unlock-btns">
            <button type="button" className="rd-enter" onClick={() => void exportCopy()} disabled={xpBusy || !xpPass}>
              {t('export.copy')}
            </button>
            <button type="button" className="rd-enter primary" disabled={xpBusy || !xpPass} onClick={() => void exportDownload()}>
              {xpBusy ? t('export.busy') : t('export.download')}
            </button>
          </div>
          </VaultPassForm>
        </Dialog>
      )}

      {bcOpen && shownId && <BackupCheckDialog vaultId={shownId} secured={secured === true} onClose={() => setBcOpen(false)} />}

      <PageFooter>{t('settings.footer')}</PageFooter>
    </main>
  )
}
