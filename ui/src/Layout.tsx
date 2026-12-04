import { useEffect, useRef, useState, type ReactNode } from 'react'
import { NavLink, Link, Outlet, useNavigate, useLocation } from 'react-router-dom'
import { Mark, RevealButton } from './components'
import { Identicon, memberSeed } from './avatar'
import { useT } from './i18n'
import { useSeatRefusalCode } from './seat-registration'
import { coordinatorCode, refusalKey } from './conclude-registration'
import { isSelectionKey } from './shown-vault'
import { getSelectedVault, getVault, health, isVaultUnlocked, setSelectedVault, type Vault } from './api'
import { localLockNow, lockedNow } from './vault-readable'
import { readVaults } from './storage'
import { clearPayrollDraft } from './payroll-draft'
import { VaultSignerProvider } from './VaultSigner'
import { LoadingProvider, TopProgress } from './loading'
import { startVisiblePoll } from './usePoll'
import SigningPanel from './screens/SigningPanel'
import { VersionBadge } from './UpdatePrompt'
import AppPrefs from './AppPrefs'
import LockOverlay from './LockOverlay'
import { useDisclosure } from './disclosure'
import type { VaultSrc } from './unlock'

/** What the in-vault screens get from `Layout` (#467).
 *
 *  `locked` exists so a screen does not fetch behind the unlock overlay: every private read would
 *  401, and a 401 collapses to `null`, which renders identically to an empty vault. `unlockNonce`
 *  is what tells it to load once the door opens. */
export interface VaultLockContext {
  locked: boolean
  unlockNonce: number
  /** Whether the bridge/helper answered. The shell owns ONE liveness poll and hands the answer
   *  down (#476); a screen that polls for itself just doubles the traffic for the same fact. */
  live: boolean | null
}

// The money + governance spine shown directly in the mobile bottom bar; everything else folds into
// "More". (On mobile the rail is a flat tab bar, so the desktop bands collapse away.)
const MOBILE_PRIMARY = new Set(['/dashboard', '/pay', '/payroll', '/activity', '/members'])

/** Persistent left rail + routed content. Wraps the in-vault screens; the
 *  onboarding screens (vault picker, intro, ceremony) render standalone. */
export default function Layout() {
  const t = useT()
  // The refused seat of the selected vault, read live: a registration that runs after an unlock and
  // is refused shows here at once. A code this app does not know still says the seat was refused.
  const refusedCode = useSeatRefusalCode(getSelectedVault())
  const knownCode = coordinatorCode(refusedCode)
  const nav = useNavigate()
  const loc = useLocation()
  const [vault, setVault] = useState<Vault | null>(null)
  const [live, setLive] = useState<boolean | null>(null)
  const [moreOpen, setMoreOpen] = useState(false)
  // The vault-switch popover on the footer chip (names the current vault; lists the others).
  const [switchOpen, setSwitchOpen] = useState(false)
  const [vaults, setVaults] = useState<{ id: string; name: string }[]>([])
  // The saved-vault list threw: an empty switcher then means "could not read", not "none" (#320).
  const [vaultsUnreadable, setVaultsUnreadable] = useState(false)
  // #467: the vault is locked and the member stays where they are. `null` = open.
  const [locked, setLocked] = useState<{ id: string; name: string; src: VaultSrc } | null>(null)
  // Bumped on unlock so the screen underneath refetches. It counts rather than flags because two
  // unlocks in one session must both be seen, and a boolean that is already `true` says nothing.
  const [unlockNonce, setUnlockNonce] = useState(0)
  // The vault the lock was decided FOR. No screen is mounted unless it is the vault selected now, and
  // none while that vault is locked: a screen that does not exist reads nothing, so none of them has
  // to know about the lock to stay quiet behind the overlay (#1108). It is an id and not a flag
  // because the selection moves (the rail, another tab) and a screen reads the selection when it
  // mounts: a decision about the previous vault says nothing about the one it would read.
  const [decidedFor, setDecidedFor] = useState<string | null>(null)
  // The selection as this render sees it. Another tab changes it in storage, not in this tab's state,
  // so the `storage` event below only makes this render again.
  const selId = getSelectedVault() ?? ''
  const [, setSelTick] = useState(0)
  useEffect(() => {
    const onStorage = (e: StorageEvent) => { if (e.key === null || isSelectionKey(e.key)) setSelTick((n) => n + 1) }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])
  const decided = decidedFor === selId
  // The selection as of the latest render, for answers that land later (an unlock, a rail read).
  const selRef = useRef(selId)
  selRef.current = selId

  // Close the mobile "More" sheet and the vault-switch popover on any route change.
  useEffect(() => { setMoreOpen(false); setSwitchOpen(false) }, [loc.pathname])
  // Both are disclosures (#317): Escape returns focus to the button, focus leaving closes them, so
  // keyboard focus never sits on something the sheet covers.
  const moreD = useDisclosure(moreOpen, setMoreOpen)
  const switchD = useDisclosure(switchOpen, setSwitchOpen)

  // Toggle the switcher; on open, refresh the on-device vault list (names for the popover).
  async function toggleSwitch() {
    const opening = !switchOpen
    setSwitchOpen(opening)
    if (opening) {
      try {
        const vs = await readVaults()
        setVaultsUnreadable(false)
        setVaults(vs.map((v) => ({ id: v.id, name: v.name || 'Vault' })))
      } catch {
        // The "Manage vaults" link still works; the switcher says why its list is empty (#320).
        setVaults([])
        setVaultsUnreadable(true)
      }
    }
  }

  // Switch vaults: same-session-unlocked vaults open straight; otherwise route through /vaults for
  // the unlock gate (a net vault must decrypt its share into the session before it can be used).
  function switchTo(id: string) {
    // Focus back to the chip, which never unmounts: the row clicked does, and switching from the
    // dashboard changes no route, so nothing else would take focus (a route change moves it on).
    switchD.close(true)
    if (id === vault?.id) return
    // The selection is the whole act: the decision below re-runs for it, through the same lock
    // question as at load, and reads the vault only if the device may (#1108).
    setSelectedVault(id)
    nav(isVaultUnlocked(id) ? '/dashboard' : '/vaults')
  }

  // Decide, for the selected vault, whether it is reachable/unlocked. Runs at load and again whenever
  // the selection changes, by whatever route, so it is one path for all of them.
  useEffect(() => {
    let on = true
    const forId = selId
    void (async () => {
      // The rail names the vault being decided, not the one before it (#610).
      setVault(null)
      setLocked(null)
      // The decision is about the vault being decided now: the previous one's must not stand if the
      // selection comes back to it before this one lands.
      setDecidedFor(null)
      try {
        // The device's own record first (#1108): a protected vault it holds and has not unlocked is
        // locked in place with no request that names it, so a coordinator that is down at load still
        // reaches the unlock screen (#439) and the overlay names the vault from the record.
        const id = forId || null
        const local = id ? await localLockNow(id) : undefined
        if (!on) return
        if (id && local?.locked) {
          clearPayrollDraft(id) // a locked vault leaves no typed payroll behind on the device
          setLocked({ id, name: local.name || t('settings.vault'), src: 'net' })
          return
        }
        // A record that says "open" is the whole decision on the web: nothing the coordinator answers
        // can lock it (its vault answer carries no `locked`), so the screen does not wait on a
        // coordinator that is slow or silent (the 2026-08-27 shape). The rail's name still comes from it.
        if (local) setDecidedFor(forId)
        const ok = await health()
        if (!on || !ok) return
        const v = await getVault(id ?? undefined)
        if (!on) return
        // This device cannot read the vault yet. `lockedNow` is the shared rule (#439): asking only
        // the BRIDGE's `locked` here let a member walk into a #388-protected vault holding no S,
        // where every private read 401s into a blank screen.
        if (v && !local && (await lockedNow(v))) {
          // Lock in place instead of routing away (#467). A reload shuts the door; it does not move
          // them to another room. `src` is 'net' unless the bridge owns the lock.
          clearPayrollDraft(v.id)
          setLocked({ id: v.id, name: v.name || t('settings.vault'), src: v.locked ? 'local' : 'net' })
          setVault(v) // the rail still names the vault behind the overlay
          return
        }
        if (v) setVault(v)
      } finally {
        // On every exit, a failed health check included: a decision that never lands is a blank screen (#439).
        if (on) setDecidedFor(forId)
      }
    })()
    return () => { on = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `selId` is the one input; the rest are setters
  }, [selId])

  // The coordinator was unreachable and is back: a rail that never got the vault's name asks again.
  const prevLive = useRef<boolean | null>(null)
  useEffect(() => {
    const was = prevLive.current
    prevLive.current = live
    if (was === false && live === true && !vault && !locked && decided) {
      void getVault(selId || undefined).then((v) => { if (v && v.id === selRef.current) setVault(v) }).catch(() => {})
    }
  }, [live]) // eslint-disable-line react-hooks/exhaustive-deps

  // Proactive liveness signal: poll the bridge/helper so a daemon that stops (or
  // comes back) is reflected without a reload - plus an immediate re-check when the
  // tab regains focus or the browser reports it's back online. Lightweight (a single
  // /api/health ping) and self-clearing on unmount.
  useEffect(() => {
    let on = true
    const check = () => { void health().then((ok) => { if (on) setLive(ok) }) }
    check()
    // `startVisiblePoll`, not a bare `setInterval`. The helper existed and five screens used it;
    // this one did not, so the shell kept pinging every 20s with the tab in the background - and
    // it is the poll that runs on EVERY screen. It also refreshes on return, which is what the
    // `focus` listener was hand-rolling.
    const stop = startVisiblePoll(check, 20_000)
    window.addEventListener('online', check)
    return () => {
      on = false
      stop()
      window.removeEventListener('online', check)
    }
  }, [])

  // No invented vault. These used to fall back to 2/3 and three fictional members 'A', 'B', 'C',
  // so on every refresh a 2-of-2 vault flashed "2/3" with three strangers' faces under it, and a
  // vault that failed to load kept them. The shell says nothing until it knows.
  const quorum = vault ? `${vault.threshold}/${vault.total}` : null
  const seeds = vault?.member_list?.length ? vault.member_list.slice(0, 3).map((_, i) => memberSeed(vault.id, i)) : []

  // Rail grouped into intent bands, ordered by the money LIFECYCLE (in -> propose -> govern), so a
  // governance vault reads as its flow rather than a flat wallet (ADR-0009, GSP IA #156, refined):
  //  · COFRE      - the vault's state you consult: overview (Dashboard) + the book (Ledger).
  //  · MOVIMENTOS - everything that MOVES money: Receber (in), Pagar + Folha (out via a proposal).
  //                 Receiving is an action, so it lives here, not under "vault".
  //  · GOVERNANCA - what needs the quorum: approvals + the signers who hold shares and vote.
  // Settings sits below the bands. Beneficiaries is NOT a rail peer: it is a payee address-book that
  // only feeds Pay/Payroll, reached contextually there ("Manage payees"), never a destination.
  type NavItem = [string, string, ReactNode]
  const bands: { label: string; items: NavItem[] }[] = [
    { label: t('nav.bandVault'), items: [
      ['/dashboard', t('nav.dashboard'), <IconGrid key="i" />],
      ['/ledger', t('nav.ledger'), <IconBook key="i" />],
    ] },
    { label: t('nav.bandMoney'), items: [
      ['/receive', t('nav.receive'), <IconReceive key="i" />],
      ['/pay', t('nav.pay'), <IconSend key="i" />],
      ['/payroll', t('nav.payroll'), <IconRows key="i" />],
    ] },
    { label: t('nav.bandGovernance'), items: [
      ['/activity', t('nav.activity'), <IconInbox key="i" />],
      ['/members', t('nav.members'), <IconUsers key="i" />],
    ] },
  ]
  const tail: NavItem[] = [['/settings', t('nav.settings'), <IconGear key="i" />]]
  const allItems: NavItem[] = [...bands.flatMap((b) => b.items), ...tail]
  const overflow = allItems.filter(([to]) => !MOBILE_PRIMARY.has(to))
  const navClass = (to: string) => ({ isActive }: { isActive: boolean }) =>
    'nav-item' + (isActive ? ' active' : '') + (MOBILE_PRIMARY.has(to) ? '' : ' nav-overflow')

  return (
    <LoadingProvider>
    <TopProgress />
    {/* One signer per vault (#610): it reads its vault once, so switching from the rail mounts a
        new one instead of leaving the previous vault's share, room and record in place. Layout
        re-renders on every navigation, and a switch always navigates. */}
    <VaultSignerProvider key={selId} vaultId={selId || null} unlockNonce={unlockNonce}>
    <div className="applayout" inert={locked ? true : undefined}>
      <aside className="rail">
        <Link to="/" className="brand">
          <Mark />
          <div>
            <div className="wm">KONCLAVE</div>
            <div className="brand-sub">{t('nav.brandSub')}</div>
          </div>
        </Link>

        {/* Per-device app preferences, in the app chrome. On desktop the rail is a column, so this
            sits under the brand - the top. On mobile the rail IS the top bar, so it lands beside
            the vault chip. Either way it is reachable from every screen instead of three taps into
            one vault's settings, which is where a per-VAULT setting would belong and these are not. */}
        <AppPrefs />

        <nav className="railnav" aria-label={t('nav.vaultNav')}>
          {/* Desktop: three labelled bands. Mobile: `.rail-band` becomes display:contents and the
              labels hide, so these flatten into the tab bar (primary items) + a "More" sheet. */}
          {bands.map((band) => (
            <div className="rail-band" key={band.label}>
              <span className="rail-band-label">{band.label}</span>
              {band.items.map(([to, label, icon]) => (
                <NavLink key={to} to={to} className={navClass(to)}>{icon}<span>{label}</span></NavLink>
              ))}
            </div>
          ))}
          <div className="rail-band rail-band-tail">
            {tail.map(([to, label, icon]) => (
              <NavLink key={to} to={to} className={navClass(to)}>{icon}<span>{label}</span></NavLink>
            ))}
          </div>
          {/* Mobile-only: the overflow items fold into a "More" sheet. */}
          <button
            type="button"
            className={'nav-item nav-more-btn' + (moreOpen ? ' active' : '')}
            {...moreD.trigger}
            onClick={() => setMoreOpen((v) => !v)}
          >
            <IconMore /><span>{t('nav.more')}</span>
          </button>
        </nav>

        {moreOpen && (
          <>
            <div className="nav-more-scrim" onClick={() => moreD.close(true)} aria-hidden="true" />
            <div className="nav-more-sheet" {...moreD.panel} aria-label={t('nav.more')}>
              {overflow.map(([to, label, icon]) => (
                <NavLink
                  key={to}
                  to={to}
                  // The item already open changes no route, so the route change would not close it,
                  // and focus goes back to More rather than to the page.
                  onClick={() => moreD.close(loc.pathname === to)}
                  className={({ isActive }) => 'nav-more-row' + (isActive ? ' active' : '')}
                >
                  {icon}<span>{label}</span>
                </NavLink>
              ))}
              {/* On a phone the top bar has the brand, the vault chip and the live dot to fit, and
                  two segmented controls squeezed the wordmark down to "K". Both are RARE actions -
                  the bar's job is identity, current vault and liveness - so they live in the
                  overflow the app already has. On desktop they stay in the rail, under the brand. */}
              {/* The one Hide/Show for every screen, on a phone (#1048): a revealed amount's bar leaves the
                  keyboard and the tree, so without it a screen with no control of its own could not hide again. */}
              <div className="nav-more-reveal"><RevealButton amounts /></div>
              <div className="nav-more-prefs"><AppPrefs /></div>
              <div className="more-ver"><VersionBadge /></div>
            </div>
          </>
        )}

        <div className="rail-foot">
          {/* The vault chip: NAMES the current vault (+ quorum) and opens an inline switcher, so the
              persistent shell always answers "which vault am I operating?". */}
          <div className="rail-vault">
            <button
              type="button"
              className={'rail-vault-chip' + (switchOpen ? ' open' : '')}
              {...switchD.trigger}
              onClick={() => void toggleSwitch()}
            >
              <svg className="medallion" width="38" height="38" viewBox="0 0 42 42" fill="none" aria-hidden="true">
                <circle cx="21" cy="21" r="19.5" stroke="var(--line-strong)" />
                <circle cx="21" cy="21" r="14" stroke="var(--accent)" strokeOpacity=".4" strokeDasharray="2 3" />
                <path d="M21 8l11 6.4v12.8L21 34 10 27.2V14.4z" stroke="var(--accent)" strokeOpacity=".7" />
                <path d="M17 21l2.8 2.8L26 17.5" stroke="var(--success)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span className="rv-meta">
                <span className="rv-name">{locked ? locked.name : (vault?.name ?? '…')}</span>
                <small className="rv-q">{locked ? t('lock.lockedCaption') : quorum ? `${quorum} · ${t('seal.caption')}` : t('common.loading')}</small>
              </span>
              <span className="rv-caret" aria-hidden="true">▾</span>
            </button>

            {switchOpen && (
              <>
                <div className="nav-more-scrim vault-scrim" onClick={() => switchD.close(true)} aria-hidden="true" />
                <div className="vault-pop" {...switchD.panel} aria-label={t('nav.switchVault')}>
                  {vaultsUnreadable && vaults.length === 0 && (
                    // The switcher is a disclosure panel (#317), so the line is read in order with it.
                    <p className="vault-pop-hint">{t('vaults.unreadTitle')}</p>
                  )}
                  {vaults.map((v) => (
                    <button
                      key={v.id}
                      type="button"
                      aria-current={v.id === vault?.id ? 'true' : undefined}
                      className={'vault-pop-row' + (v.id === vault?.id ? ' current' : '')}
                      onClick={() => switchTo(v.id)}
                    >
                      <Identicon seed={v.id} size={22} />
                      <span className="vp-name">{v.name}</span>
                      {v.id === vault?.id && <span className="vp-check" aria-hidden="true">✓</span>}
                    </button>
                  ))}
                  <Link to="/vaults" className="vault-pop-manage" onClick={() => switchD.close(loc.pathname === '/vaults')}>{t('nav.switchVault')} <span aria-hidden="true">▾</span></Link>
                </div>
              </>
            )}
          </div>

          <div className="rail-avatars" aria-hidden="true">
            {seeds.map((s, i) => <Identicon key={i} seed={s} size={24} />)}
          </div>
          <div className="rail-bottom">
            {/* The one Hide/Show for every screen in the shell (#1048). Once revealed, an amount's bar
                leaves the Tab order and the accessibility tree (#904), so a screen with no control of
                its own would leave no way to hide the amounts again. The More sheet carries it on a phone. */}
            <span className="rail-reveal"><RevealButton amounts /></span>
            {/* Two distinct states, one persistent live region (the pill carries no role of its own,
                or a reader announces it twice, #320):
                • live  → green pill, bridge/helper answered
                • offline → warn/danger pill, a real vault we can't reach right now */}
            <span className="live-status" aria-live="polite">
              {live === true ? (
                <span className="live"><i />{t('dashboard.live')}</span>
              ) : live === false ? (
                <span className="live offline">
                  <i />{t('layout.offline')}
                </span>
              ) : null}
            </span>
          </div>
          {/* The build this screen runs, once in the frame (the More sheet carries it on a phone). */}
          <div className="rail-ver"><VersionBadge /></div>
        </div>
      </aside>

      <div className="railcontent">
        {/* The screens read `locked` so they do not fetch behind the overlay - every read would
            401 - and `unlockNonce` so they refetch the moment it opens. Outlet context rather than
            a new provider: this is one value going one level down. */}
        {refusedCode && (
          <p className="unlock-err" role="alert">{t(knownCode ? refusalKey({ refused: 'coded', code: knownCode }) : 'registration.seatRefused')}</p>
        )}
        {!decided && !locked && <p className="hint" role="status">{t('common.loading')}</p>}
        {decided && !locked && <Outlet context={{ locked: false, unlockNonce, live } satisfies VaultLockContext} />}
      </div>
    </div>
    {locked && (
      <LockOverlay
        vaultId={locked.id}
        vaultName={locked.name}
        src={locked.src}
        onUnlocked={() => {
          // Clear the lock of the vault that was opened and no other: the unlock resolves after a
          // passphrase derivation or a passkey prompt, and the selection may have moved to a locked
          // vault meanwhile, whose lock is not this unlock's to clear.
          const opened = locked.id
          setLocked((cur) => (cur?.id === opened ? null : cur))
          if (opened !== selRef.current) return
          setUnlockNonce((n) => n + 1)
          // Locked from the record, the shell never read the vault: it does now (rail name, quorum chip).
          if (!vault) void getVault(opened).then((v) => { if (v && v.id === selRef.current) setVault(v) }).catch(() => {})
        }}
        // Leaving is the only honest alternative: staying would show a screen whose every private
        // read is refused, which is the blank-screen defect #439 exists to prevent.
        // `locked` is not cleared first: the route change is a transition and the clear is not, so the
        // clear alone renders the open screen once, and its first read names the vault. /vaults is
        // outside Layout, which unmounts with the lock.
        onCancel={() => nav('/vaults')}
      />
    )}
    <SigningPanel />
    </VaultSignerProvider>
    </LoadingProvider>
  )
}

/* - inline nav icons (stroked, 24-grid) - */
const s = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.7 } as const
function IconGrid() { return <svg viewBox="0 0 24 24" {...s}><rect x="3" y="3" width="7" height="9" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="12" width="7" height="9" rx="1.5" /><rect x="3" y="16" width="7" height="5" rx="1.5" /></svg> }
function IconInbox() { return <svg viewBox="0 0 24 24" {...s}><path d="M3 12h5l2 3h4l2-3h5" /><path d="M5 5h14l2 7v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-6z" /></svg> }
function IconRows() { return <svg viewBox="0 0 24 24" {...s}><path d="M4 6h16M4 12h16M4 18h10" /></svg> }
function IconBook() { return <svg viewBox="0 0 24 24" {...s}><path d="M5 4h11a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2z" /><path d="M18 16H7a2 2 0 0 0-2 2" /><path d="M9 8h6M9 11h6" /></svg> }
function IconSend() { return <svg viewBox="0 0 24 24" {...s}><path d="M12 20V4m0 0l-5 5m5-5l5 5" /></svg> }
function IconUsers() { return <svg viewBox="0 0 24 24" {...s}><circle cx="9" cy="8" r="3.2" /><path d="M3.5 19a5.5 5.5 0 0 1 11 0" /><path d="M17 8.5a3 3 0 0 1 0 5M18.5 19a5 5 0 0 0-3-4.6" /></svg> }
function IconReceive() { return <svg viewBox="0 0 24 24" {...s}><path d="M12 4v11m0 0l-4-4m4 4l4-4" /><path d="M5 20h14" /></svg> }
function IconMore() { return <svg viewBox="0 0 24 24" {...s}><circle cx="5" cy="12" r="1.4" /><circle cx="12" cy="12" r="1.4" /><circle cx="19" cy="12" r="1.4" /></svg> }
function IconGear() { return <svg viewBox="0 0 24 24" {...s}><circle cx="12" cy="12" r="3.2" /><path d="M12 2.5v3M12 18.5v3M4.2 7l2.6 1.5M17.2 15.5l2.6 1.5M4.2 17l2.6-1.5M17.2 8.5l2.6-1.5" /></svg> }
