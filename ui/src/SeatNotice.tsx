import { useEffect, useId, useRef, useState } from 'react'
import { BannerWarn } from './components'
import { refusalVars, seatCodeKey } from './conclude-registration'
import { useT } from './i18n'
import { focusHeading, routeHeading } from './route-heading'
import { seatRefusal, seatRefusalCode, useSeatRefusal, useSeatRefusalCode } from './seat-registration'
import { retrySeatRegistration } from './unlock'

type Said = { text: string; warn: boolean } | null

/** This device's seat is not registered for `vaultId` (#821 refusals, #588 no answer), with a "Try
 *  again" that runs ONE registration per press. Reads the one store (`useSeatRefusal`): a retry that
 *  lands clears it there, and every reader of the store follows. The button sits outside the live
 *  region, so pressing it does not re-read the warning, and the outcome of every press is said in a
 *  status line that stays mounted, so a reader hears it even when the warning goes or stays the same.
 *  A refusal with the coordinator's code is worded by the shell on the vault's own screens
 *  (`Layout`), so here it is said only as "still not registered"; `quiet` is for the vault list, which
 *  has no shell: the warning is not a live region there, and the status line says the code's own
 *  sentence (`seatCodeKey`, the one wording). */
export function SeatNotice({ vaultId, quiet = false }: { vaultId: string | null; quiet?: boolean }) {
  const t = useT()
  const key = useSeatRefusal(vaultId)
  // The whole store, coded refusals included: a line about the last press must follow it both ways.
  const code = useSeatRefusalCode(vaultId)
  const stored = key ?? code ?? null
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<Said>(null)
  // Reset while rendering, so another vault's sentence is never shown for a paint.
  const [forVault, setForVault] = useState(vaultId)
  const [lastStored, setLastStored] = useState(stored)
  if (forVault !== vaultId) { setForVault(vaultId); setSaid(null) }
  if (lastStored !== stored) {
    setLastStored(stored)
    // A refusal that comes, goes or changes cause without a press (an unlock, a resumed creation) is
    // a new state: the last press's outcome no longer holds.
    if (!busy) setSaid(null)
  }
  const textId = useId()
  const wrap = useRef<HTMLDivElement>(null)
  const status = useRef<HTMLParagraphElement>(null)
  // Whether focus was in the notice when the press began, so a button that goes away hands it on.
  const focusHere = useRef(false)
  useEffect(() => {
    if (!focusHere.current || busy || !said) return
    focusHere.current = false
    const at = document.activeElement
    // On a vault's screen a coded refusal is said by the shell (`data-seat-reason`): focus goes to that
    // reason, so moving focus does not cut it off; elsewhere to this notice's own line.
    const reason = quiet ? null : document.querySelector<HTMLElement>('[data-seat-reason]')
    if (!at || at === document.body) (reason ?? status.current)?.focus()
  }, [busy, said, key, quiet])
  if (!vaultId || (!key && !said && !busy)) return null
  const retry = async () => {
    if (busy) return
    focusHere.current = !!wrap.current?.contains(document.activeElement)
    setBusy(true)
    setSaid(null)
    try {
      const r = await retrySeatRegistration(vaultId)
      if (r === 'locked') { setSaid({ text: t('registration.seatRetryLocked'), warn: false }); return }
      // The press's own answer and the whole store decide together: a refusal that carries the
      // coordinator's code is kept out of the banner, and is still no success.
      const now = seatRefusal(vaultId)
      if (r === true && now === null) {
        setSaid({ text: t('registration.seatRetryDone'), warn: false })
        // The button goes; focus moves to the page heading only if it was still in the notice.
        const at = document.activeElement
        if (!at || at === document.body || wrap.current?.contains(at)) {
          const h = routeHeading()
          if (h) { focusHere.current = false; focusHeading(h) }
        }
        return
      }
      const coded = seatRefusalCode(vaultId)
      if (coded !== undefined) setSaid({ text: t(quiet ? seatCodeKey(coded) : 'registration.seatRetryNotYet', refusalVars(vaultId)), warn: true })
      else if (now === null || now === 'registration.seatUnreached') setSaid({ text: t('registration.seatRetryStill'), warn: false })
      // On the vault list the warning is not live, so the line says the refusal itself.
      else setSaid({ text: t(quiet ? now : 'registration.seatRetryNotYet'), warn: true })
    } finally {
      setBusy(false)
    }
  }
  const live = quiet ? 'off' : key === 'registration.seatUnreached' ? 'status' : 'alert'
  return (
    <div ref={wrap} data-notice="">
      {key && <BannerWarn key={key} id={textId} live={live}>{t(key)}</BannerWarn>}
      {/* Kept while the press runs even if the warning goes mid-press (a coded refusal is recorded
          before the press ends), so focus is not dropped to the body until the outcome is said. */}
      {(key || busy) && (
        <button type="button" className="btn ghost sm-btn" aria-describedby={key ? textId : undefined}
          aria-disabled={busy || undefined} onClick={() => void retry()}>
          {busy ? t('registration.seatRetrying') : t('registration.seatRetry')}
        </button>
      )}
      <p ref={status} role="status" tabIndex={-1} className={said?.warn ? 'hint warn' : 'hint'}>{said?.text ?? ''}</p>
    </div>
  )
}
