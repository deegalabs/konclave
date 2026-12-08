import { useEffect, useId, useRef, useState } from 'react'
import { BannerWarn } from './components'
import { useT } from './i18n'
import { bannerRefusal, useSeatRefusal } from './seat-registration'
import { retrySeatRegistration } from './unlock'

/** Move focus to the page heading when the control that held it is gone (#588): a retry that lands
 *  unmounts the notice and its button, and focus would otherwise fall to the document body. */
function focusHeading() {
  const h = document.querySelector<HTMLElement>('main h1, h1')
  if (!h) return
  if (!h.hasAttribute('tabindex')) h.setAttribute('tabindex', '-1')
  h.focus()
}

/** This device's seat is not registered for `vaultId` (#821 refusals, #588 no answer), with a "Try
 *  again" that runs ONE registration per press. Reads the one store (`useSeatRefusal`): a retry that
 *  lands clears it there, and every reader of the store follows. The button sits outside the live
 *  region, so pressing it does not re-read the warning, and the outcome of a press is said in a
 *  status line that stays mounted, so a reader hears it even when the warning goes away. */
export function SeatNotice({ vaultId }: { vaultId: string | null }) {
  const t = useT()
  const key = useSeatRefusal(vaultId)
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState('')
  const textId = useId()
  const wrap = useRef<HTMLDivElement>(null)
  useEffect(() => { setSaid('') }, [vaultId])
  if (!vaultId || (!key && !said)) return null
  const retry = async () => {
    if (busy) return
    const hadFocus = !!wrap.current?.contains(document.activeElement)
    setBusy(true)
    setSaid('')
    try {
      const r = await retrySeatRegistration(vaultId)
      if (r === 'locked') { setSaid(t('registration.seatRetryLocked')); return }
      // What the press led to is read from the store, the one place the outcome is kept.
      const now = bannerRefusal(vaultId)
      if (now === null) {
        setSaid(t('registration.seatRetryDone'))
        if (hadFocus) focusHeading()
      } else if (now === 'registration.seatUnreached') setSaid(t('registration.seatRetryStill'))
      // A refusal replaces the warning's own text, which is announced; nothing more to say.
    } finally {
      setBusy(false)
    }
  }
  return (
    <div ref={wrap} data-notice="">
      {key && (
        <>
          <BannerWarn id={textId} live={key === 'registration.seatUnreached' ? 'status' : 'alert'}>{t(key)}</BannerWarn>
          <button type="button" className="btn ghost sm-btn" aria-describedby={textId}
            aria-disabled={busy || undefined} onClick={() => void retry()}>
            {busy ? t('registration.seatRetrying') : t('registration.seatRetry')}
          </button>
        </>
      )}
      <p role="status" className={key ? 'hint' : 'visually-hidden'}>{said}</p>
    </div>
  )
}
