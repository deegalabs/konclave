import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useToast } from '../toast'
import { copyText } from '../clipboard'
import { RevealButton, SentenceWithSecret, SECRET_MARK } from '../components'
import { useReveal } from '../reveal'
import { vaultStatus, hasFree, readAt, readIsStale, openBadgeKey } from '../vault-status'
import { TipAnchor, TipButton, TipGroup } from '../card-tip'
import { fmtDate, fmtDateTime, fmtZec, zatToZec } from '../format'
import { useNavigate, useLocation, Link } from 'react-router-dom'
import { joinParam } from '../net'
import { IS_NET, getVaults, health, setSelectedVault, isVaultUnlocked, shortAddr, type Vault } from '../api'
import { helperConfigured, helperBase, getCustomHelper, setCoordMode, localCoordAvailable, HELPER_BASE } from '../helper'
import { parseServiceUrl, serviceUrlForDisplay } from '../service-url'
import { isDesktop } from '../platform'
import { HostNotice, HOST_NOTICE_ID } from '../HostNotice'
import { ReleaseLine } from '../release-check'
import { useExportPaste, MSG_WASM } from '../export-paste'
import { readVaults, updateVaultMeta, type VaultPublic } from '../storage'
import { removeVaultFromDevice } from '../remove-vault'
import { RemoveVaultDialog, removeLabel } from '../remove-vault-dialog'
import { storageErrorKey } from '../storage-errors'
import { CodeFirst } from './CodeFirst'
import { resumable, isCurrentFlow, sameCoordinator, verifiedAddress, mustCompareCode } from '../creation-protocol'
import { concludeRegistration, refusalKey } from '../conclude-registration'
import { buildVaultBackup, incompleteNotices, type VaultBackup } from '../build-backup'
import { downloadText } from '../download'
import { unlockedHere } from '../session'
import { loadPrfWrap } from '../prf-store'
import { unlockWithPasskey } from '../passkey-unlock'
import { OPEN_DENIAL_COPY, type PasskeyMiss } from '../prf-denial-copy'
import { unlockOnDevice, importAndUnlock, unlockFailKey, failureOf } from '../unlock'
import { Identicon, memberSeed } from '../avatar'
import { Dialog, Letterhead, activateOnKey } from '../components'
import PasskeyButton from '../PasskeyButton'
import PlainKeyNotice from '../PlainKeyNotice'
import { SeatNotice } from '../SeatNotice'
import ReadState from '../ReadState'
import { lastReadFailure, type ReadFailureInfo } from '../read-failure'
import { holdsPlainViewingKey } from '../plain-key'
import NetVault from './NetVault'
import { creationClosed } from '../create-rule'
import { CreationClosed, INVITED_ID } from '../CreationClosed'
import { useT, useTr, useI18n } from '../i18n'
import '../redesign.css'

// Every vault carries WHERE it lives, so one unified list can hold both worlds and route each
// card's unlock correctly: 'net' = a browser-DKG vault this device holds a share for (encrypted
// IndexedDB, unlocked by decrypting the share); 'local' = a local-bridge/orchestrator vault.
type Src = 'net' | 'local'
/** `recordName`: the name on this device's record, as saved (`''` when the vault has none). What a
 *  member types to remove it comes from here, never from `v.name`, which shows a stand-in (#1083). */
type Row = { v: Vault; src: Src; recordName?: string }

/** What a click on the card belongs to instead of the card: its controls, its tips, its notices, and a
 *  badge's own words (`[data-tip]`), so a tap beside the veil on the amount is not a tap on the vault. */
const CARD_OWN = 'button, a, input, select, textarea, [role="tooltip"], [data-tip], [role="note"], [data-notice]'

export default function Vaults() {
  const t = useT()
  const { revealed } = useReveal()
  // Revealing from a card's veil swaps that badge for a button, and the veil's own focus target goes
  // with it, so focus would fall to the page (#1048). Remember the card and land on its new badge.
  const freeFocus = useRef<string | null>(null)
  useLayoutEffect(() => {
    const id = freeFocus.current
    freeFocus.current = null
    if (!revealed || !id) return
    document.querySelector<HTMLElement>(`[data-free-for="${CSS.escape(id)}"] button`)?.focus()
  }, [revealed])
  const toast = useToast()
  const tr = useTr()
  const { locale } = useI18n()
  const nav = useNavigate()
  // #446 D's `returnTo` is GONE, and deliberately so. It read a `from` that a guard set when it
  // bounced the member here, and since #467 no guard bounces anyone: a locked vault is unlocked
  // where the member already is. Nothing sets `from` any more, so every read of it was `undefined`
  // and `returnTo ?? '/dashboard'` was always '/dashboard' - dead code that still looked live,
  // which is the exact thing this repo keeps being bitten by. Staying put is strictly stronger than
  // being returned, so the intent survives; only the mechanism is retired.
  // netMode still decides how a NEW vault is created (a hosted helper configured -> browser DKG
  // dialog; otherwise the local /create ceremony). It no longer gates the LIST - that's unified.
  const netMode = helperConfigured()
  const [rows, setRows] = useState<Row[]>([])
  const [loaded, setLoaded] = useState(false)
  // #320: the two reads this list is made of, each able to fail on its own. A list read as empty
  // because this browser's storage did not answer is the one that hurts: "No vaults yet" invites a
  // member to create or import again over a vault that is still there.
  const [deviceUnread, setDeviceUnread] = useState(false)
  const [bridgeUnread, setBridgeUnread] = useState<ReadFailureInfo | null>(null)
  const [readAttempt, setReadAttempt] = useState(0)
  const [rereading, setRereading] = useState(false)
  const [unlocking, setUnlocking] = useState<Row | null>(null)
  // #446 C: this device may hold a passkey-wrapped copy of the vault's read secret. Offered, never
  // automatic - an authenticator prompt nobody asked for is worse than typing a passphrase.
  const [prfBusy, setPrfBusy] = useState(false)
  const [prfMiss, setPrfMiss] = useState<PasskeyMiss | null>(null)

  /** Open the vault's books with a touch. `S` only: signing still asks for the passphrase, which is
   *  the separation this exists for. A failure costs nothing, and since #545 it no longer says
   *  nothing either - the handler is shared with the in-place lock rather than copied into it. */
  async function unlockWithPasskeyRow(row: Row) {
    setPrfBusy(true)
    setPrfMiss(null)
    try {
      const r = await unlockWithPasskey(row.v.id)
      if (r !== 'unlocked') { if (r !== 'no-wrap') setPrfMiss(r); return }
      setUnlocking(null)
      nav('/dashboard')
    } finally {
      setPrfBusy(false)
    }
  }

  // #426: removing a vault from THIS device. It was designed once (the copy has lived in both
  // dictionaries, unused, including a typed-name confirmation) and never wired, while Settings
  // named the control and left it disabled. Offered only for `src === 'net'`, because that is the
  // case where this device actually holds a share to give up.
  const [removing, setRemoving] = useState<Row | null>(null)
  // Finishing a registration that did not finish (REG-RESUME). The device's own records, by id, are
  // what decide whether a card offers it (`resumable`); nothing here re-derives that.
  const [recs, setRecs] = useState<Record<string, VaultPublic>>({})
  const [plainKey, setPlainKey] = useState<Record<string, boolean>>({})
  const [resumeFor, setResumeFor] = useState<string | null>(null)
  const [resumePass, setResumePass] = useState('')
  const [resumeAck, setResumeAck] = useState(false)
  const [resumeBusy, setResumeBusy] = useState<string | null>(null)
  const [resumeMsg, setResumeMsg] = useState<Record<string, string>>({})
  const [resumeDone, setResumeDone] = useState<Record<string, VaultBackup | null>>({})
  const [resumeCopied, setResumeCopied] = useState(false)
  const [resumeCopyFailed, setResumeCopyFailed] = useState(false)
  const [resumeDownloadFailed, setResumeDownloadFailed] = useState(false)
  /** A record made while this device used another coordinator than it uses now: a different server
   *  would mint a different address for the same vault, so that is asked, never assumed. */
  const sameCoord = (rec: VaultPublic) => sameCoordinator(rec.coordinator, helperBase())
  /** Whether this device holds the vault's SHARE in session. A passkey unlock marks a vault unlocked
   *  with the read secret only, and registering needs the share, so the card asks this, not
   *  `isVaultUnlocked`. */
  const hasShare = (id: string) => unlockedHere(id)
  // One registration at a time per vault: a second click while one runs does nothing.
  const concluding = useRef(new Set<string>())
  const [backupPass, setBackupPass] = useState('')

  const resumableRec = (id: string) => { const r = recs[id]; return !!r && resumable(r) }

  /** Register the vault through the one implementation. With the passphrase in hand, also build the
   *  backup here: a member whose creation did not finish never got one. True when registered. */
  async function runConclude(id: string, pass?: string): Promise<boolean> {
    if (concluding.current.has(id)) return false
    concluding.current.add(id)
    setResumeBusy(id)
    setResumeMsg((m) => Object.fromEntries(Object.entries(m).filter(([k]) => k !== id)))
    try {
      const r = await concludeRegistration(id)
      if (!('address' in r)) {
        setResumeMsg((m) => ({ ...m, [id]: t(refusalKey(r)) }))
        return false
      }
      let backup: VaultBackup | null = null
      if (pass) {
        try { backup = await buildVaultBackup(id, pass, recs[id]?.name) } catch { /* optional */ }
      }
      setResumeDone((d) => ({ ...d, [id]: backup }))
      setResumeFor(null)
      setResumePass('')
      setReload((x) => x + 1)
      return true
    } finally {
      // The passphrase is gone from state as soon as it has done its work, or been refused.
      setResumePass('')
      concluding.current.delete(id)
      setResumeBusy(null)
    }
  }

  /** Build the backup copy for a vault that was just registered with no passphrase at hand. */
  async function buildLaterBackup(id: string) {
    if (!backupPass || concluding.current.has(id)) return
    concluding.current.add(id)
    setResumeBusy(id)
    try {
      const b = await buildVaultBackup(id, backupPass, recs[id]?.name)
      setResumeDone((d) => ({ ...d, [id]: b }))
    } catch (e) {
      setResumeMsg((m) => ({ ...m, [id]: t(unlockFailKey(failureOf(e))) }))
    } finally {
      setBackupPass('')
      concluding.current.delete(id)
      setResumeBusy(null)
    }
  }

  /** The card's own control: unlock when locked, then register. */
  async function doResume(row: Row) {
    const id = row.v.id
    if (concluding.current.has(id)) return
    if (!hasShare(id)) {
      if (!resumePass) return
      setResumeBusy(id)
      const u = await unlockOnDevice(id, 'net', resumePass).catch(() => ({ ok: false as const, wrong: true }))
      if (!u.ok) {
        setResumeMsg((m) => ({ ...m, [id]: t(unlockFailKey(u)) }))
        setResumePass('')
        setResumeBusy(null)
        return
      }
    }
    await runConclude(id, resumePass || undefined)
  }

  /** Opening a vault that is unlocked. A record that proved every seat saved (`allSaved`) and has no
   *  address is registered now, with no question; a failure stays on the card with its words. */
  async function openUnlocked(row: Row, pass?: string) {
    const rec = recs[row.v.id]
    if (rec && rec.allSaved && resumable(rec) && sameCoord(rec) && hasShare(row.v.id) && !resumeMsg[row.v.id]) {
      // Stay on the card: the member sees it registered and can take the backup copy, instead of
      // being moved to the dashboard past both.
      await runConclude(row.v.id, pass)
      return
    }
    nav('/dashboard')
  }
  // A vault whose creation did not finish on this device: the member confirms, after speaking with
  // every other member, that each of them saved their part. Two steps, never one click.
  const [finishing, setFinishing] = useState<string | null>(null)
  // Each Esc or backdrop click on the create dialog; NetVault decides what it means (closeIntent).
  const [leaveAsk, setLeaveAsk] = useState(0)
  const [reload, setReload] = useState(0)
  // Which pending vault's confirmation is armed (after a pause), and the pending timer.
  const [finishArmed, setFinishArmed] = useState<string | null>(null)
  const armTimer = useRef<number | null>(null)
  useEffect(() => () => { if (armTimer.current) window.clearTimeout(armTimer.current) }, [])
  /** What happens once the record is gone: the row leaves the list and focus goes to the page. */
  function removed(row: Row) {
    setRows((prev) => prev.filter((r) => r.v.id !== row.v.id))
    setRemoving(null)
    toast.ok(t('toast.vaultRemoved', { name: removeLabel(row.v.id, row.recordName ?? row.v.name) }))
    // The opener is gone with its row; without a target, focus would fall to the document body.
    window.setTimeout(() => document.getElementById('vaults-shell')?.focus(), 0)
  }

  function leftCreate() {
    setCreating(false)
    setReload((r) => r + 1)
    // Opened by an invite link, the dialog has no opener to give focus back to.
    window.setTimeout(() => { if (document.activeElement === document.body) document.getElementById('vaults-shell')?.focus() }, 0)
  }

  // An invite link (#/vaults?join=…) opens the dialog straight into the join form.
  const [creating, setCreating] = useState(() => joinParam(window.location.hash) !== null)
  // Also when the link arrives in a tab already showing this screen (only the fragment changes).
  const loc = useLocation()
  useEffect(() => {
    if (joinParam(loc.search) !== null && !creating) { setJoinMode(true); setCreating(true) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loc.search])
  const [joinMode, setJoinMode] = useState(() => joinParam(window.location.hash) !== null) // the Join door opens the create modal straight into join

  const [pass, setPass] = useState('')
  const [unlockErr, setUnlockErr] = useState<string | null>(null)
  const [unlockBusy, setUnlockBusy] = useState(false)
  // Ask-before-create (desktop): pick WHERE the ceremony is coordinated for this new vault.
  const [choosing, setChoosing] = useState(false)
  const [customStep, setCustomStep] = useState(false)
  const [chooseUrl, setChooseUrl] = useState(getCustomHelper())
  // Import a vault export (#214, redesign): ONE field that is both the drop zone and the paste/type
  // target; the passphrase (stage B) is revealed only after the export validates (validate-then-unlock).
  const [importing, setImporting] = useState(false)
  const [impText, setImpText] = useState('')
  const { parsed: impParsed, problem: impProblem, slow: impSlow, read: readExport, reset: resetExport } = useExportPaste()
  const [dragOver, setDragOver] = useState(false)
  const [impPass, setImpPass] = useState('')
  const [impBusy, setImpBusy] = useState(false)
  const [impErr, setImpErr] = useState<string | null>(null)

  // Re-validate on every change to the single field (paste, type, or a dropped/chosen file's text).
  function onImpText(txt: string) {
    setImpText(txt); setImpErr(null); setImpPass('')
    readExport(txt)
  }
  const showImpProblem = !!impText.trim() && !impParsed && !!impProblem
  function readFile(f: File | undefined | null) {
    if (!f) return
    void f.text().then(onImpText).catch(() => setImpErr(t('import.errFile')))
  }
  function onDrop(e: React.DragEvent) {
    e.preventDefault(); setDragOver(false)
    readFile(e.dataTransfer.files?.[0])
  }
  function onImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    readFile(e.target.files?.[0])
    e.target.value = '' // allow re-picking the same file
  }
  function resetImport() {
    setImporting(false); setImpText(''); resetExport(); setImpPass(''); setImpErr(null); setDragOver(false)
  }

  async function doImport() {
    if (!impParsed) return
    if (!impPass) { setImpErr(t('import.errPass')); return }
    setImpErr(null); setImpBusy(true)
    try {
      const meta = await importAndUnlock(impParsed, impPass)
      // The list is read again rather than built here: the card's address goes through the same
      // check as every other read (the code compared, the record's own receivers), never the file's.
      setReload((x) => x + 1)
      resetImport()
      toast.ok(t('toast.vaultImported', { name: meta.name || t('vaults.networkedVault') }))
      if (meta.peopleSaved === false) toast.warn(t('toast.peopleNotSaved'))
      if (!meta.unlock.ok) toast.warn(t(unlockFailKey(meta.unlock)))
    } catch (e) {
      setImpErr(t(storageErrorKey(e, 'import.errGeneric')))
    } finally {
      setImpBusy(false)
    }
  }

  // Route the create card: on desktop, ask the coordination mode first; on the web the helper is
  // fixed, so go straight (helper -> browser DKG dialog, else the local /create ceremony).
  const closed = creationClosed()
  const startCreate = () => (closed ? undefined : isDesktop ? setChoosing(true) : netMode ? setCreating(true) : nav('/create'))
  // One rule for the address (#1067). The vault is created only once the setter took it: a refused
  // Enter or click stores nothing and stays on the field, which says why.
  const chooseCheck = parseServiceUrl(chooseUrl)
  function chooseCustom() {
    if (setCoordMode('custom', chooseUrl) !== null) return
    setChoosing(false); setCustomStep(false); setCreating(true)
  }

  function enter(row: Row) {
    const { v, src } = row
    if (mustCompareCode(recs[v.id])) return
    setSelectedVault(v.id)
    // Same inline unlock gate for both worlds. Already unlocked this session -> straight in. A 'net'
    // vault always holds a device share, so it always unlocks; a 'local' vault only when locked.
    if (isVaultUnlocked(v.id)) { void openUnlocked(row); return }
    if (src === 'net' || v.locked) { setUnlocking(row); setPass(''); setUnlockErr(null) }
    else nav('/dashboard')
  }
  async function doUnlock() {
    if (!unlocking || !pass) return
    const { v, src } = unlocking
    setUnlockBusy(true); setUnlockErr(null)
    try {
      // The same `unlockWith` the in-place overlay calls (#467). It used to be written out here,
      // which would have made the overlay a second copy of it.
      const r = await unlockOnDevice(v.id, src, pass)
      if (r.ok) {
        // Straight in, after the registration of a vault that proved complete but never got its
        // address (`openUnlocked`). `/vaults` itself is never a destination: returning to the picker
        // you just used would be a loop.
        setUnlocking(null)
        const used = pass
        setPass('')
        await openUnlocked(unlocking, used)
        return
      }
      setUnlockErr(t(unlockFailKey(r, src)))
    } catch (e) {
      setUnlockErr(t(unlockFailKey(failureOf(e), src)))
    } finally {
      setUnlockBusy(false)
    }
  }

  useEffect(() => {
    let on = true
    void (async () => {
      // Unified: every vault this device can reach, from BOTH sources.
      //  - 'net'   → browser-DKG vaults in encrypted IndexedDB (public metadata only; the share
      //             never leaves storage; no global helper enumeration).
      //  - 'local' → the local orchestrator/bridge's vaults (present on desktop/local server).
      // On the plain web the bridge is absent, so this degrades to the net-only list (as before).
      const [savedOrNull, bridgeOk] = await Promise.all([
        readVaults().catch(() => null),
        health().catch(() => false),
      ])
      // On the web `health` asks the vault's server and there is no local Konclave to list: that is
      // no source, not a failed one.
      const bridgeRead = bridgeOk && !IS_NET ? await getVaults().catch(() => null) : []
      if (!on) return
      const saved = savedOrNull ?? []
      const bridge = bridgeRead ?? []
      setDeviceUnread(savedOrNull === null)
      // The bridge answered its health check and then not the list: that is a failed read, not an
      // empty one. No bridge at all (the plain web) is not a failure.
      setBridgeUnread(bridgeRead === null ? (lastReadFailure('/api/vaults') ?? { reason: 'unavailable', source: 'bridge' }) : null)
      if (savedOrNull === null || bridgeRead === null) setReadAttempt((n) => (rereading ? n + 1 : n))
      setRereading(false)
      const netRows: Row[] = saved.map((s) => ({
        src: 'net',
        recordName: s.name ?? '',
        v: {
          id: s.id,
          name: s.name || t('vaults.networkedVault'),
          // The quorum the members confirmed, recorded since the creation code; an older record has
          // none, and its card shows a neutral "networked" tag instead of a guessed quorum.
          threshold: s.threshold ?? 0,
          total: s.roster.length,
          members: s.roster.length,
          member_list: s.roster.map((name) => ({ name, pubkey: name })),
          group_pubkey: s.groupKey,
          orchard_address: verifiedAddress(s),
          secured: s.secured, // #388: whether this vault holds S (gated reads/room)
          pending: s.pending,
        },
      }))
      const localRows: Row[] = bridge.map((v) => ({ src: 'local', v }))
      // Dedupe by id (the two sources shouldn't collide, but guard so a vault never shows twice).
      const seen = new Set<string>()
      const merged = [...netRows, ...localRows].filter((r) => (seen.has(r.v.id) ? false : (seen.add(r.v.id), true)))
      setRows(merged)
      setRecs(Object.fromEntries(saved.map((s) => [s.id, s])))
      // #784: which records still hold the viewing key in the clear (presence only, never the value).
      setPlainKey(Object.fromEntries(saved.filter(holdsPlainViewingKey).map((s) => [s.id, true])))
      setLoaded(true)
    })()
    return () => { on = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reload])

  return (
    <div className="rd">
      <main className="rd-shell" id="vaults-shell" tabIndex={-1} style={{ outline: 'none' }}>
        <Letterhead right={<>
          <span className="rd-status"><span className="dot" /> {tr('vaults.secureEnv')}</span>
          <Link to="/docs" className="doclink">Docs</Link>
        </>} />

        <div className="rd-hero">
          <span className="rd-eyebrow">{t('vaults.eyebrow')}</span>
          <h1>{t('vaults.heading')}</h1>
          <p>{tr(closed ? 'vaults.leadClosed' : 'vaults.lead')}</p>
        </div>

        {/* Three equal doors: Create / Join / Import — the two cold-start doors are no longer hidden. */}
        {closed && <CreationClosed as="h2" />}
        <div className={'rd-doors' + (closed ? ' one' : '')}>
          {!closed && <>
          <button type="button" className="rd-door primary" onClick={() => { setJoinMode(false); startCreate() }}>
            <span className="rd-door-ic" aria-hidden="true">
              <svg width="22" height="22" viewBox="0 0 34 34" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="13.5" cy="17" r="7.5" /><circle cx="20.5" cy="17" r="7.5" /></svg>
            </span>
            <span className="rd-door-t">{t('vaults.doorCreate')}</span>
            <span className="rd-door-d">{t('vaults.doorCreateSub')}</span>
          </button>
          <button type="button" className="rd-door" onClick={() => { setJoinMode(true); setCreating(true) }}>
            <span className="rd-door-ic" aria-hidden="true">→</span>
            <span className="rd-door-t">{t('vaults.doorJoin')}</span>
            <span className="rd-door-d">{t('vaults.doorJoinSub')}</span>
          </button>
          </>}
          <button type="button" className="rd-door" onClick={() => { setImpText(''); resetExport(); setImpPass(''); setImpErr(null); setImporting(true) }}>
            <span className="rd-door-ic" aria-hidden="true">↑</span>
            <span className="rd-door-t">{t('vaults.doorImport')}</span>
            <span className="rd-door-d">{t('vaults.doorImportSub')}</span>
          </button>
        </div>

        {loaded && deviceUnread && (
          <ReadState title={t('vaults.unreadTitle')} failure={{ reason: 'unavailable', source: 'device' }}
            attempt={readAttempt} busy={rereading} holds={t('vaults.unreadHolds')}
            onRetry={() => { setRereading(true); setReload((r) => r + 1) }} />
        )}
        {loaded && !deviceUnread && bridgeUnread && (
          // Not the compact "showing the last read": the rows below are this browser's, read now, and
          // what is missing is the local Konclave's, which were never read.
          <ReadState title={t('vaults.unreadBridgeTitle')} failure={bridgeUnread} attempt={readAttempt}
            busy={rereading} holds={t('vaults.unreadBridgeHolds')}
            onRetry={() => { setRereading(true); setReload((r) => r + 1) }} />
        )}

        {(rows.length > 0 || !loaded) && (
          <div className="rd-vlabel-row">
            <div className="rd-vlabel">{t('vaults.onThisDevice')}</div>
            {/* The list is outside the shell, so it carries its own Hide/Show (#1048): a revealed
                amount's bar leaves the keyboard and the tree, and nothing else here hides it again.
                Only where there is an amount to hide. */}
            {rows.some(({ v }) => hasFree(vaultStatus(v.id))) && <RevealButton amounts />}
          </div>
        )}

        <TipGroup>
        <div className="rd-grid">
          {!loaded && Array.from({ length: 2 }, (_, i) => (
            <div key={'sk' + i} className="rd-card rd-skel" aria-hidden="true">
              <span className="sk-line" style={{ width: '42%', height: 20, borderRadius: 999 }} />
              <span className="sk-line" style={{ width: '58%', height: 22, marginTop: 14 }} />
              <div className="rd-avatars" style={{ marginTop: 16 }}>
                <span className="sk-dot" /><span className="sk-dot" />
                <span className="sk-line" style={{ width: '40%', height: 12 }} />
              </div>
              <span className="sk-line" style={{ width: '30%', height: 12, marginTop: 18 }} />
            </div>
          ))}
          {rows.map((row) => {
            const v = row.v
            const ms = v.member_list ?? []
            const avatars = ms.length ? ms : Array.from({ length: v.total }, (_, i) => ({ name: t('vaults.memberN', { n: i + 1 }), pubkey: '' }))
            return (
              // Mouse only: the keyboard and a screen reader enter through "Enter →", the card's button. A
              // click on a control inside, a tip or a notice belongs to it: ONE check here, not a
              // stopPropagation on each.
              <div key={v.id} className="rd-card"
                onClick={(e) => { if (e.target instanceof Element && e.target.closest(CARD_OWN)) return; enter(row) }}>
                <span className="rd-qtag">{v.threshold > 0 ? t('vaults.quorumOf', { t: v.threshold, n: v.total }) : t('vaults.networkedTag')}{v.locked ? ` · ${t('vaults.lockedTag')}` : ''}</span>
                {v.secured === true && <TipButton id={`tip-${v.id}-secured`} className="rd-sectag safe" tip={t('vaults.securedHint')}>{t('vaults.securedBadge')}</TipButton>}
                {v.secured === false && <TipButton id={`tip-${v.id}-secured`} className="rd-sectag open" tip={t('vaults.openHint')}><span aria-hidden="true">⚠ </span>{t('vaults.openBadge')}</TipButton>}
                <h3>{v.name}</h3>
                <SeatNotice vaultId={v.id} quiet />
                {plainKey[v.id] && <PlainKeyNotice vaultId={v.id} onSealed={() => setPlainKey((m) => ({ ...m, [v.id]: false }))} />}
                <div className="rd-avatars">
                  {avatars.slice(0, 4).map((_, i) => <Identicon key={i} seed={memberSeed(v.id, i)} />)}
                  <span className="names">{ms.length ? ms.map((m) => m.name).join(', ') : t('vaults.membersCount', { n: v.total })}</span>
                </div>
                {/* The vault's situation as this device last read it: the list reads nothing itself (a
                    balance read makes the coordinator sync a wallet). Badges in a fixed order, so cards
                    line up, each explaining itself; then the one time they carry. */}
                {(() => {
                  const st = vaultStatus(v.id)
                  const free = hasFree(st)
                  const count = !!st && st.openCount !== null && st.proposalsAt !== null
                  const tid = (k: string) => `tip-${v.id}-${k}`
                  if (!st || (!free && !count)) {
                    return (
                      <div className="rd-figs">
                        <div className="rd-badges">
                          <TipButton id={tid('unread')} className="rd-badge zero" tip={t('vaults.stateNone')}>{t('vaults.badgeUnread')}</TipButton>
                        </div>
                      </div>
                    )
                  }
                  const at = readAt(st, free)
                  const stale = at !== null && readIsStale(at)
                  // The amount sits under the veil inside the sentence, wherever the language puts it.
                  return (
                    <div className={'rd-figs' + (stale ? ' stale' : '')}>
                      <div className="rd-badges">
                        {count && (
                          <TipButton id={tid('open')} className={'rd-badge ' + (st.openCount === 0 ? 'zero' : 'some')} tip={t('vaults.tipOpen')}>
                            {t(openBadgeKey(st.openCount!), { n: String(st.openCount) })}
                          </TipButton>
                        )}
                        {st.lastProposal !== null && (
                          <TipButton id={tid('last')} className="rd-badge" tip={t('vaults.tipLast')}>
                            {t('vaults.badgeLast', { date: fmtDate(st.lastProposal, locale) })}
                          </TipButton>
                        )}
                        {free && revealed && (
                          // Revealed, the veil has left the keyboard and the tree (#904), so the badge is the
                          // control that carries the tip, as the others are (#1048). It renders only while
                          // revealed, so the amount is in the page exactly when the veil would show it.
                          <span className="rd-free" data-free-for={v.id}><TipButton id={tid('free')} className="rd-badge" tip={t('vaults.tipFree')}>
                            {/* Plain text: a veil inside it would put its bar, a button, inside this one. */}
                            {t('vaults.badgeFree', { amount: fmtZec(zatToZec(st.freeZat!)) })}
                          </TipButton></span>
                        )}
                        {free && !revealed && (
                          // The veil is the one control here, so it carries the tip: on a phone it is what a finger taps.
                          <TipAnchor id={tid('free')} tip={t('vaults.tipFree')}>
                            {({ 'aria-describedby': describedBy, ...barEvents }) => (
                              <span className="rd-badge"><SentenceWithSecret sentence={t('vaults.badgeFree', { amount: SECRET_MARK })} sm describedBy={describedBy} barEvents={{ ...barEvents, onClick: () => { freeFocus.current = v.id; barEvents.onClick?.() } }}><span>{fmtZec(zatToZec(st.freeZat!))}</span></SentenceWithSecret></span>
                            )}
                          </TipAnchor>
                        )}
                      </div>
                      {at !== null && <p className="rd-read">{t(stale ? 'vaults.readAtStale' : 'vaults.readAt', { when: fmtDateTime(at, locale) })}</p>}
                    </div>
                  )
                })()}
                {resumeDone[v.id] !== undefined && (
                  <div className="cv-warn" role="note">
                    <strong>{t('vaults.resumeDone')}</strong>
                    {resumeDone[v.id] ? (
                      <div style={{ marginTop: 8 }}>
                        <p>{t('vaults.resumeBackupTitle')}</p>
                        {incompleteNotices(resumeDone[v.id]!).map((k) => <p key={k}>{t(k)}</p>)}
                        <button type="button" className="cv-stop" style={{ marginRight: 8 }}
                          onClick={() => setResumeDownloadFailed(!downloadText(resumeDone[v.id]!.name, resumeDone[v.id]!.json))}>
                          {t('vaults.resumeBackupDownload')}
                        </button>
                        <button type="button" className="cv-stop"
                          onClick={() => {
                            void (async () => {
                              const ok = await copyText(resumeDone[v.id]!.json)
                              setResumeCopyFailed(!ok); setResumeCopied(ok)
                              if (ok) window.setTimeout(() => setResumeCopied(false), 1500)
                            })()
                          }}>
                          {resumeCopied ? t('receive.copied') : t('vaults.resumeBackupCopy')}
                        </button>
                        {resumeCopyFailed && <p className="hint err" role="alert">{t('copy.failedUseDownload')}</p>}
                        {resumeDownloadFailed && <p className="hint err" role="alert">{t('export.errDownload')}</p>}
                      </div>
                    ) : (
                      <div style={{ marginTop: 8 }}>
                        <p>{t('vaults.resumeBackupAsk')}</p>
                        <input className="unlock-input mono" type="password" placeholder={t('vaults.passphrase')}
                          value={backupPass} onChange={(e) => setBackupPass(e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Enter') void buildLaterBackup(v.id) }} />
                        <button type="button" className="cv-stop" style={{ marginTop: 8 }}
                          disabled={resumeBusy === v.id || !backupPass} onClick={() => void buildLaterBackup(v.id)}>
                          {t('vaults.resumeBackupBuild')}
                        </button>
                        {resumeMsg[v.id] && <p className="unlock-err" role="alert">{resumeMsg[v.id]}</p>}
                      </div>
                    )}
                  </div>
                )}
                {resumeDone[v.id] === undefined && (v.pending || resumableRec(v.id)) && (() => {
                  const rec = recs[v.id]
                  const canResume = !!rec && resumable(rec)
                  // The earlier flow: warned, never offered a finish. A coordinator is not what it lacks.
                  const oldFlow = !!rec && !isCurrentFlow(rec)
                  const stopped = !!rec?.abandoned
                  return (
                  <div className="cv-warn" role="note">
                    <strong>{v.pending ? t('vaults.pendingBadge') : t('vaults.resumeBadge')}</strong>{' '}
                    {v.pending && !(canResume && rec.allSaved) ? t('vaults.pendingHint') : t('vaults.resumeHint')}
                    {oldFlow && <p style={{ marginTop: 8 }}>{t('vaults.resumeOldFlow')}</p>}
                    {stopped && <p role="alert" style={{ marginTop: 8 }}>{t('registration.doNotUse')}</p>}
                    {resumeBusy === v.id && <p role="status" style={{ marginTop: 8 }}>{t('vaults.resumeBusy')}</p>}
                    {resumeMsg[v.id] && <p className="unlock-err" role="alert" style={{ marginTop: 8 }}>{resumeMsg[v.id]}</p>}
                    {!oldFlow && canResume && resumeFor === v.id && (
                      <div style={{ marginTop: 8 }}>
                        <p>{t('vaults.resumeConfirm', { server: helperBase() })}</p>
                        {!sameCoord(rec) && (
                          <>
                            <p>{t('vaults.resumeOtherServer', { was: serviceUrlForDisplay(rec.coordinator ?? '') ?? t('vaults.resumeServerUnshown'), now: helperBase() })}</p>
                            <label className="cv-codecheck-row">
                              <input type="checkbox" checked={resumeAck} onChange={(e) => setResumeAck(e.target.checked)} />
                              {t('vaults.resumeOtherYes', { now: helperBase() })}
                            </label>
                          </>
                        )}
                        {!hasShare(v.id) && (
                          <>
                            <p>{t('vaults.resumePassAsk')}</p>
                            <input className="unlock-input mono" type="password" placeholder={t('vaults.passphrase')}
                              value={resumePass} onChange={(e) => setResumePass(e.target.value)}
                              onKeyDown={(e) => { if (e.key === 'Enter') void doResume(row) }} />
                          </>
                        )}
                        <button type="button" className="cv-stop" style={{ marginTop: 8 }}
                          disabled={resumeBusy === v.id || (!hasShare(v.id) && !resumePass) || (!sameCoord(rec) && !resumeAck)}
                          onClick={() => void doResume(row)}>
                          {resumeBusy === v.id ? t('vaults.resumeBusy') : t('vaults.resumeGo')}
                        </button>
                        <button type="button" className="cv-linkbtn" onClick={() => { setResumeFor(null); setResumePass(''); setResumeAck(false) }}>{t('vaults.pendingCancel')}</button>
                      </div>
                    )}
                    {!oldFlow && canResume && resumeFor !== v.id && rec.allSaved && (
                      <button type="button" className="cv-stop" style={{ marginTop: 8 }}
                        onClick={() => { setResumeFor(v.id); setResumeAck(false); setResumePass('') }}>
                        {t('vaults.resumeButton')}
                      </button>
                    )}
                    {!canResume && !stopped && (rec?.cp ?? 0) >= 3 && (
                      <p style={{ marginTop: 8 }}>{t(rec?.receiversState === 'refused' ? 'vaults.repairInSettings' : 'vaults.cannotFinishHere')}</p>
                    )}
                    {!oldFlow && ((rec?.cp ?? 0) < 3 || canResume) && !(canResume && (rec.allSaved || resumeFor === v.id)) && !stopped && (finishing !== v.id ? (
                      <button type="button" className="cv-stop" style={{ marginTop: 8 }}
                        onClick={() => {
                          setFinishing(v.id); setFinishArmed(null)
                          if (armTimer.current) window.clearTimeout(armTimer.current)
                          armTimer.current = window.setTimeout(() => setFinishArmed(v.id), 2000)
                        }}>
                        {t('vaults.pendingConfirm')}
                      </button>
                    ) : (
                      <div style={{ marginTop: 8 }}>
                        <p>{t('vaults.pendingConfirmAsk')}</p>
                        {/* A different control, armed after a pause: a double click cannot skip the question. */}
                        <label className="cv-codecheck-row">
                          <input type="checkbox" disabled={finishArmed !== v.id} checked={false}
                            onChange={() => {
                              // With a coordinator and a record of the current creation, the member's
                              // answer opens the registration; otherwise it finishes the record locally.
                              if (canResume) { setFinishing(null); setResumeFor(v.id); setResumeAck(false); setResumePass(''); return }
                              void updateVaultMeta(v.id, { pending: false })
                                .then(() => { setFinishing(null); setReload((r) => r + 1) })
                                .catch(() => setFinishing(null))
                            }} />
                          {t('vaults.pendingConfirmSure')}
                        </label>
                        <button type="button" className="cv-linkbtn" onClick={() => setFinishing(null)}>{t('vaults.pendingCancel')}</button>
                      </div>
                    ))}
                  </div>
                  )
                })()}
                {!v.pending && resumeMsg[v.id] && <p className="unlock-err" role="alert">{resumeMsg[v.id]}</p>}
                <CodeFirst code={recs[v.id]?.viewingFingerprint} compared={!mustCompareCode(recs[v.id])}
                  onCompared={() => {
                    setResumeMsg((m) => Object.fromEntries(Object.entries(m).filter(([k]) => k !== v.id)))
                    void updateVaultMeta(v.id, { codeCompared: true })
                      .then(() => setReload((x) => x + 1))
                      .catch((e) => setResumeMsg((m) => ({ ...m, [v.id]: t(storageErrorKey(e, 'export.errGeneric')) })))
                  }}>
                {v.orchard_address && (
                  <div className="rd-recv"><span className="lab">{t('vaults.receive')}&nbsp;</span><span className="val">{shortAddr(v.orchard_address)}</span></div>
                )}
                </CodeFirst>
                <button type="button" className="rd-enter" aria-label={t('vaults.enterNamed', { name: v.name })} onClick={() => enter(row)}>
                  {t('vaults.enter')} <span className="arw" aria-hidden="true">→</span>
                </button>
                {row.src === 'net' && (
                  <button type="button" className="rd-remove"
                    title={t('dashboard.deleteThisVaultDesc')}
                    onClick={() => setRemoving(row)}>
                    {t('dashboard.deleteThisVault')}
                  </button>
                )}
              </div>
            )
          })}
        </div>
        </TipGroup>

        {loaded && rows.length === 0 && !deviceUnread && !bridgeUnread && (
          <div className="rd-empty">{t(closed ? 'vaults.emptyClosed' : 'vaults.empty')}</div>
        )}

        {/* Only after the vault list resolves, so the local-first note does not flash above the
            skeleton during load. */}
        {loaded && (
          <div className="rd-note">
            {tr('vaults.note')}
            {' · '}<span className="rd-link" onClick={() => nav('/intro')} role="link" tabIndex={0}
              onKeyDown={activateOnKey(() => nav('/intro'))}>{t('vaults.howItWorks')}</span>
          </div>
        )}
      </main>

      {removing && (
        <RemoveVaultDialog id={removing.v.id} name={removing.recordName ?? removing.v.name}
          remove={async () => ((await removeVaultFromDevice(removing.v.id)) ? 'ok' : 'fail')}
          onExport={() => { setSelectedVault(removing.v.id); nav('/settings') }}
          onClose={() => setRemoving(null)}
          onRemoved={() => removed(removing)} />
      )}

      {importing && (
        <Dialog className="unlock-overlay" cardClassName="unlock-card" labelledBy="import-title" describedBy={HOST_NOTICE_ID} onClose={resetImport}>
          <div className="rd-eyebrow">{t('import.eyebrow')}</div>
          <h2 id="import-title">{t('import.title')}</h2>
          <HostNotice />

          {!impParsed ? (
            // Stage A: one field — drop a .konclave OR paste/type the export text (validated live).
            <>
              <p id="imp-help">{t('import.help')}</p>
              {/* A drop zone, not a label. As a <label> wrapping both controls, clicking "choose a
                  file" activated the label's FIRST labelable descendant - the textarea - so the file
                  dialog never opened. The file input gets a label of its own. */}
              <div className={'imp-field' + (dragOver ? ' hot' : '')}
                onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
                onDragLeave={() => setDragOver(false)}
                onDrop={onDrop}>
                <textarea className="imp-field-ta mono" placeholder={t('import.dropOrPaste')}
                  aria-labelledby="imp-help" aria-describedby="imp-status" aria-invalid={showImpProblem || undefined}
                  value={impText} onChange={(e) => onImpText(e.target.value)} spellCheck={false} autoFocus />
                <label className="imp-field-file">
                  {t('import.orFile')}
                  <input type="file" accept=".json,.konclave,application/json" className="visually-hidden" onChange={onImportFile} />
                </label>
              </div>
              {/* One region, always mounted, so a screen reader announces what lands in it. The last message
                  stays while a new read runs; "reading" appears only when a read is slow. */}
              <div id="imp-status" className={'hint mt-xs' + (showImpProblem ? ' warn' : '')} role="status" aria-live="polite">
                {impSlow ? t('import.reading') : showImpProblem && impProblem ? t(impProblem) : ''}
              </div>
              {showImpProblem && impProblem === MSG_WASM && (
                <button type="button" className="rd-enter" onClick={() => readExport(impText)}>{t('import.retry')}</button>
              )}
              {impErr && <div className="unlock-err" role="alert">{impErr}</div>}
              <div className="unlock-btns">
                <button className="rd-enter" onClick={resetImport}>{t('common.cancel')}</button>
              </div>
            </>
          ) : (
            // Stage B: validated — show a preview from the public metadata, then unlock with the passphrase.
            <>
              <div className="imp-preview">
                {impParsed.version === 2 ? (
                  <>
                    <Identicon seed="konclave-encrypted-backup" size={40} />
                    <div className="imp-preview-main">
                      <div className="imp-preview-nm">{t('import.encryptedBackup')}</div>
                      <div className="imp-preview-meta mono">{t('import.encryptedMeta')}</div>
                    </div>
                  </>
                ) : (
                  <>
                    <Identicon seed={impParsed.vault.groupKey || impParsed.vault.id} size={40} />
                    <div className="imp-preview-main">
                      <div className="imp-preview-nm">{impParsed.vault.name || t('vaults.networkedVault')}</div>
                      <div className="imp-preview-meta mono">{t('import.previewMembers', { n: impParsed.vault.roster.length })} · {shortAddr(impParsed.vault.id, 6, 4)}</div>
                    </div>
                  </>
                )}
                <span className="imp-preview-ok mono">✓ {t('import.valid')}</span>
              </div>
              <input className="unlock-input mono" type="password" style={{ marginTop: 12 }} placeholder={t('import.passPlaceholder')}
                value={impPass} autoFocus onChange={(e) => { setImpPass(e.target.value); setImpErr(null) }}
                onKeyDown={(e) => { if (e.key === 'Enter') void doImport() }} />
              <div className="hint dim mt-xs">{t('import.stillSealed')}</div>
              {impErr && <div className="unlock-err" role="alert">{impErr}</div>}
              <div className="unlock-btns">
                <button className="rd-enter" onClick={() => { resetExport(); setImpPass(''); setImpErr(null) }}>{t('common.back')}</button>
                <button className="rd-enter primary" onClick={() => void doImport()} disabled={impBusy || !impPass}>
                  {impBusy ? t('import.importing') : t('import.btn')}
                </button>
              </div>
            </>
          )}
          {/* At the foot, as on LockOverlay, so the field keeps the dialog's first focus (#605). */}
          <ReleaseLine />
        </Dialog>
      )}

      {unlocking && (
        <Dialog className="unlock-overlay" cardClassName="unlock-card" labelledBy="unlock-title" describedBy={HOST_NOTICE_ID} onClose={() => setUnlocking(null)}>
          <div className="rd-eyebrow">{t('vaults.protectedVault')}</div>
          <h2 id="unlock-title">{unlocking.v.name}</h2>
          <HostNotice />
          <p>{unlocking.src === 'net'
            ? t('vaults.netUnlockPrompt')
            : tr('vaults.unlockPrompt')}</p>
          {/* The shortcut sits ABOVE the field, because when it works the field is not needed. It is
              only rendered when this device actually holds a wrap, so it never advertises something
              the member cannot use. */}
          {loadPrfWrap(unlocking.v.id) && (
            <PasskeyButton busy={prfBusy} onClick={() => void unlockWithPasskeyRow(unlocking)} />
          )}
          {prfMiss && <p className="unlock-prf-miss">{t(OPEN_DENIAL_COPY[prfMiss])}</p>}
          <input
            className="unlock-input mono" type="password" placeholder={unlocking.src === 'net' ? t('vaults.passphrase') : t('vaults.wordPlaceholder')}
            value={pass} onChange={(e) => setPass(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void doUnlock() }}
          />
          {unlockErr && <div className="unlock-err" role="alert">{unlockErr}</div>}
          <div className="unlock-btns">
            <button className="rd-enter" onClick={() => setUnlocking(null)}>{t('common.cancel')}</button>
            <button className="rd-enter primary" onClick={() => void doUnlock()} disabled={unlockBusy || !pass}>
              {unlockBusy ? t('vaults.verifying') : t('vaults.enterArrow')}
            </button>
          </div>
          {/* At the foot, as on LockOverlay, so the field keeps the dialog's first focus (#605). */}
          <ReleaseLine />
        </Dialog>
      )}

      {choosing && !closed && (
        <Dialog className="unlock-overlay" cardClassName="unlock-card" labelledBy="choose-title" onClose={() => { setChoosing(false); setCustomStep(false) }}>
          <div className="rd-eyebrow">{t('vaults.chooseEyebrow')}</div>
          <h2 id="choose-title">{t('vaults.chooseTitle')}</h2>
          <p>{t('vaults.chooseBody')}</p>
          {!customStep ? (
            <div className="unlock-btns" style={{ flexDirection: 'column', gap: 8, alignItems: 'stretch' }}>
              {HELPER_BASE && (
                <button className="rd-enter primary" onClick={() => { setCoordMode('ours'); setChoosing(false); setCreating(true) }}>{t('vaults.chooseHosted')}</button>
              )}
              <button className="rd-enter" onClick={() => setCustomStep(true)}>{t('vaults.chooseOwn')}</button>
              {/* Hidden on desktop until #212: "This device only" opens `/create`, the ceremony that
                  needs the local bridge, which the desktop shell does not embed yet (#664). */}
              {localCoordAvailable() && (
                <button className="rd-enter" onClick={() => { setCoordMode('local'); setChoosing(false); nav('/create') }}>{t('vaults.chooseLocal')}</button>
              )}
            </div>
          ) : (
            <>
              <input className="unlock-input mono" inputMode="url" placeholder={t('vaults.chooseUrlPlaceholder')}
                value={chooseUrl} onChange={(e) => setChooseUrl(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') chooseCustom() }} />
              {chooseUrl.trim() !== '' && !chooseCheck.ok && (
                <p className="unlock-err" role="alert">{t(`serviceUrl.${chooseCheck.reason}`)}</p>
              )}
              <div className="unlock-btns">
                <button className="rd-enter" onClick={() => setCustomStep(false)}>{t('common.cancel')}</button>
                <button className="rd-enter primary" disabled={!chooseCheck.ok} onClick={chooseCustom}>{t('vaults.chooseContinue')}</button>
              </div>
            </>
          )}
        </Dialog>
      )}

      {creating && (
        <Dialog className="create-overlay" cardClassName="create-card" labelledBy="create-title" describedBy={closed ? `${INVITED_ID} ${HOST_NOTICE_ID}` : HOST_NOTICE_ID} focusCard={closed} onClose={() => setCreating(false)}
          onDismiss={() => setLeaveAsk((n) => n + 1)}>
          <NetVault embedded initialJoin={joinMode} leaveAsk={leaveAsk} onLeave={leftCreate} />
        </Dialog>
      )}
    </div>
  )
}
