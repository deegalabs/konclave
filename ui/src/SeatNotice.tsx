import { useEffect, useId, useRef, useState } from 'react'
import { BannerWarn } from './components'
import { useT } from './i18n'
import { focusHeading, routeHeading } from './route-heading'
import { seatRefusal, seatRefusalCode, useSeatRefusal } from './seat-registration'
import { retrySeatRegistration } from './unlock'

/** This device's seat is not registered for `vaultId` (#821 refusals, #588 no answer), with a "Try
 *  again" that runs ONE registration per press. Reads the one store (`useSeatRefusal`): a retry that
 *  lands clears it there, and every reader of the store follows. The button sits outside the live
 *  region, so pressing it does not re-read the warning, and the outcome of a press is said in a
 *  status line that stays mounted from the press on, so a reader hears it even when the warning goes.
 *  `quiet` is for a list (one per vault row): the warning is not a live region there, and a press's
 *  outcome, a refusal included, is said in the status line instead. */
export function SeatNotice({ vaultId, quiet = false }: { vaultId: string | null; quiet?: boolean }) {
  const t = useT()
  const key = useSeatRefusal(vaultId)
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState('')
  const textId = useId()
  const wrap = useRef<HTMLDivElement>(null)
  useEffect(() => { setSaid('') }, [vaultId])
  if (!vaultId || (!key && !said && !busy)) return null
  const retry = async () => {
    if (busy) return
    setBusy(true)
    setSaid('')
    try {
      const r = await retrySeatRegistration(vaultId)
      if (r === 'locked') { setSaid(t('registration.seatRetryLocked')); return }
      // The press's own answer and the store decide together: a refusal that carries the
      // coordinator's code is kept out of the banner (the shell owns it), and is still no success.
      const now = seatRefusal(vaultId)
      if (r === true && now === null) {
        setSaid(t('registration.seatRetryDone'))
        // The button is gone; move focus only if it was still on it (now on the body) or in the notice.
        const at = document.activeElement
        if (!at || at === document.body || wrap.current?.contains(at)) {
          const h = routeHeading()
          if (h) focusHeading(h)
        }
      } else if (seatRefusalCode(vaultId)) setSaid(t('registration.seatRefused'))
      else if (now === null || now === 'registration.seatUnreached') setSaid(t('registration.seatRetryStill'))
      else if (quiet) setSaid(t(now))
      // Otherwise the refusal replaces the warning, which is announced; nothing more to say.
    } finally {
      setBusy(false)
    }
  }
  const live = quiet ? 'off' : key === 'registration.seatUnreached' ? 'status' : 'alert'
  return (
    <div ref={wrap} data-notice="">
      {key && (
        <>
          <BannerWarn key={key} id={textId} live={live}>{t(key)}</BannerWarn>
          <button type="button" className="btn ghost sm-btn" aria-describedby={textId}
            aria-disabled={busy || undefined} onClick={() => void retry()}>
            {busy ? t('registration.seatRetrying') : t('registration.seatRetry')}
          </button>
        </>
      )}
      <p role="status" className="hint">{said}</p>
    </div>
  )
}
