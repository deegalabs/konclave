import { Link } from 'react-router-dom'
import { useT } from './i18n'

// This kind of vault is not expected to keep its funds through Zcash's post-quantum upgrade: a
// Zcash protocol designer wrote, on pqzcash#49 (2026-12-20), that funds still in one when that
// protocol is deployed, or when the Ironwood pool is frozen in an emergency, "will likely be
// frozen". So every vault says so where its balance is, and nobody starts or joins one without
// ticking that it is for test amounts. A limit, never a capability claim (ADR-0013).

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

/** The standing one-line notice. Not dismissible: it is a limit of the vault, not news. */
export function TestAmountsNotice() {
  const t = useT()
  return (
    <p className="dash-testonly" role="note">
      <span className="dp-ic" aria-hidden="true">◆</span>
      <span>
        {t('testAmounts.notice')}{' '}
        <Link to={TEST_AMOUNTS_WHY}>{t('testAmounts.why')}</Link>
      </span>
    </p>
  )
}

/** The box a member ticks before a vault is started or joined. Its state belongs to the screen
 *  that starts the vault, which must refuse to start while it is unticked. */
export function TestAmountsConfirm({ id, checked, onChange }: { id: string; checked: boolean; onChange: (v: boolean) => void }) {
  const t = useT()
  return (
    <div className="testonly-confirm">
      <input id={id} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <label htmlFor={id}>{t('testAmounts.confirm')}</label>
    </div>
  )
}
