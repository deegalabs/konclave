import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useT } from './i18n'
import { IS_NET } from './api'
import { readVaults } from './storage'

// This kind of vault is not expected to keep its funds when Zcash deploys its interim post-quantum protocol: a
// Zcash protocol designer wrote, on pqzcash#49 (2026-12-20), that funds still in one when that
// protocol is deployed, or when the Ironwood pool is frozen in an emergency, "will likely be
// frozen". So every mainnet vault says so on its Dashboard and where it receives, and nobody starts or joins
// one without ticking that it is for test amounts. A limit, never a capability claim (ADR-0013).

/** The vault's network as its record carries it, or undefined when the record does not say.
 *  The one reader: Settings' badge and the Dashboard's notice both ask here. */
export function vaultNetwork(vault: unknown): 'test' | 'main' | undefined {
  const n = (vault as { network?: unknown } | null | undefined)?.network
  if (n === 'test') return 'test'
  if (typeof n === 'string' && n !== '') return 'main'
  return undefined
}

/** A vault the UI does not know to be testnet is treated as mainnet: the web path signs for the
 *  main network only, so a record that does not say is a mainnet vault. */
export function isTestnetVault(vault: unknown): boolean {
  return vaultNetwork(vault) === 'test'
}

/** Where the "Why" points: the help page shipped in the same build as the notice, so the reason
 *  is there the moment the notice is, whatever the repository's main branch says. */
export const TEST_AMOUNTS_WHY = '/docs/security'

/** The standing notice. Not dismissible: it is a limit of the vault, not news. Its own tag and a
 *  warning edge, so it does not read as one more tip. A vault this device records as Open gets its
 *  own words: every device refuses to sign for it, so "move everything out" would be false there. Read
 *  here, for the vault the screen shows, so no screen can show the wrong ones. Until it is read, or
 *  when it cannot be, or when this device holds no record of the vault, the notice says the limit and
 *  no way out. The local bridge keeps its vaults outside this browser, so no record is the ordinary
 *  case there and the notice stays whole. */
export function TestAmountsNotice({ vaultId }: { vaultId: string | undefined }) {
  const t = useT()
  // null: this device's record of the vault is not read
  const [open, setOpen] = useState<boolean | null>(null)
  useEffect(() => {
    setOpen(null)
    if (!vaultId) return
    let on = true
    void readVaults().then((l) => l.find((v) => v.id === vaultId), () => undefined)
      .then((rec) => { if (on) setOpen(rec ? rec.secured === false : IS_NET ? null : false) })
    return () => { on = false }
  }, [vaultId])
  return (
    <p className="dash-testonly" role="note">
      <span className="testonly-tag">{t('testAmounts.tag')}</span>{' '}
      {t(open === null ? 'testAmounts.noticeUnread' : open ? 'testAmounts.noticeOpen' : 'testAmounts.notice')}{' '}
      <Link to={TEST_AMOUNTS_WHY}>{t('testAmounts.why')}</Link>
    </p>
  )
}

/** The one place the box's state lives, for every screen that starts or joins a vault. Unticked
 *  again whenever `resetKey` changes (a new step or form), and never stored. `okRef` is for the
 *  function that starts the vault, which must refuse while it reads false. */
export function useTestAmountsGate(resetKey: string) {
  const [ok, setOk] = useState(false)
  const okRef = useRef(false)
  okRef.current = ok
  useEffect(() => { setOk(false) }, [resetKey])
  return { ok, setOk, okRef }
}

/** The box a member ticks before a vault is started or joined. Its state belongs to the screen
 *  that starts the vault, which must refuse to start while it is unticked. */
export function TestAmountsConfirm({ id, checked, onChange }: { id: string; checked: boolean; onChange: (v: boolean) => void }) {
  const t = useT()
  return (
    <div className="testonly-confirm">
      <input id={id} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} aria-describedby={`${id}-detail`} />
      <div>
        <label htmlFor={id}>{t('testAmounts.confirm')}</label>
        <p className="testonly-detail" id={`${id}-detail`}>{t('testAmounts.confirmDetail')}</p>
      </div>
    </div>
  )
}
