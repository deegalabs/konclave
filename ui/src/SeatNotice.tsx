import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { BannerWarn } from './components'
import { SEAT_REASON_ID, retryableCode, seatCodeKey } from './conclude-registration'
import { useT, useTr } from './i18n'
import { focusHeading, routeHeading } from './route-heading'
import { seatRefusal, seatRefusalCode, useSeatRefusal, useSeatRefusalCode } from './seat-registration'
import { retrySeatRegistration } from './unlock'

type Said = { text: ReactNode; warn: boolean } | null

/** This device's seat is not registered for `vaultId` (#821 refusals, #588 no answer), with a "Try
 *  again" that runs ONE registration per press. Reads the one store (`useSeatRefusal`): a retry that
 *  lands clears it there, and every reader of the store follows. The button sits outside the live
 *  region, so pressing it does not re-read the warning, and the outcome of every press is said in a
 *  status line that stays mounted, so a reader hears it even when the warning goes or stays the same.
 *  A refusal with the coordinator's code is worded by the shell on the vault's own screens
 *  (`Layout`), so here it is said only as "still not registered"; `quiet` is for the vault list, which
 *  has no shell: the warning is not a live region there, and the status line says the code's own
 *  sentence (`seatCodeKey`, the one wording). A coded refusal gets the button only when a later press
 *  may pass it (`retryableCode`, #1236); a permanent one gets none. A press that registers the seat
 *  while this device still has not checked the vault's address is not "done", and keeps the button. */
export function SeatNotice({ vaultId, quiet = false }: { vaultId: string | null; quiet?: boolean }) {
  const t = useT()
  const tr = useTr()
  const key = useSeatRefusal(vaultId)
  // The whole store, coded refusals included: a line about the last press must follow it both ways.
  const code = useSeatRefusalCode(vaultId)
  const stored = key ?? code ?? null
  const retryable = !key && retryableCode(code)
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<Said>(null)
  // The seat registered on the last press, but the address is not checked yet: the button stays.
  const [unchecked, setUnchecked] = useState(false)
  // Reset while rendering, so another vault's sentence is never shown for a paint.
  const [forVault, setForVault] = useState(vaultId)
  const [lastStored, setLastStored] = useState(stored)
  if (forVault !== vaultId) { setForVault(vaultId); setSaid(null); setUnchecked(false) }
  if (lastStored !== stored) {
    setLastStored(stored)
    // A refusal that comes, goes or changes cause without a press (an unlock, a resumed creation) is
    // a new state: the last press's outcome no longer holds.
    if (!busy) { setSaid(null); setUnchecked(false) }
  }
  const textId = useId()
  const statusId = useId()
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
  if (!vaultId || (!key && !retryable && !unchecked && !said && !busy)) return null
  const retry = async () => {
    if (busy) return
    focusHere.current = !!wrap.current?.contains(document.activeElement)
    const before = code
    setBusy(true)
    setSaid(null)
    setUnchecked(false)
    try {
      const r = await retrySeatRegistration(vaultId)
      if (r === 'locked') { setSaid({ text: t('registration.seatRetryLocked'), warn: false }); return }
      if (r === 'addressUnchecked') { setUnchecked(true); setSaid({ text: t('registration.seatRetryUnchecked'), warn: true }); return }
      if (r === 'addressRefused') {
        setSaid({ text: tr('registration.seatRetryAddressRefused'), warn: true })
        // The button goes and the line just said it: focus goes to the heading, not to the line again.
        const at = document.activeElement
        if (!at || at === document.body || wrap.current?.contains(at)) {
          const h = routeHeading()
          if (h) { focusHere.current = false; focusHeading(h) }
        }
        return
      }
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
      // On the list the banner already says an unchanged cause: the line says only that it stays.
      if (coded !== undefined) setSaid({ text: t(quiet && coded !== before ? seatCodeKey(coded) : 'registration.seatRetryNotYet'), warn: true })
      else if (now === null || now === 'registration.seatUnreached') setSaid({ text: t('registration.seatRetryStill'), warn: false })
      // On the vault list the warning is not live, so the line says the refusal itself.
      else setSaid({ text: t(quiet ? now : 'registration.seatRetryNotYet'), warn: true })
    } finally {
      setBusy(false)
    }
  }
  const live = quiet ? 'off' : key === 'registration.seatUnreached' ? 'status' : 'alert'
  // On the vault list there is no shell to word a coded refusal, so the notice says it, not live.
  const codedText = retryable && quiet ? t(seatCodeKey(code!)) : null
  // On a vault's screen a coded refusal is worded by the shell: the button points at that sentence.
  const describedBy = key || codedText ? textId : retryable && !quiet ? SEAT_REASON_ID : unchecked ? statusId : undefined
  return (
    <div ref={wrap} data-notice="">
      {key && <BannerWarn key={key} id={textId} live={live}>{t(key)}</BannerWarn>}
      {codedText && <BannerWarn key={code} id={textId} live="off">{codedText}</BannerWarn>}
      {/* Kept while the press runs even if the warning goes mid-press (a coded refusal is recorded
          before the press ends), so focus is not dropped to the body until the outcome is said. */}
      {(key || retryable || unchecked || busy) && (
        <button type="button" className="btn ghost sm-btn" aria-describedby={describedBy}
          aria-disabled={busy || undefined} onClick={() => void retry()}>
          {busy ? t('registration.seatRetrying') : t('registration.seatRetry')}
        </button>
      )}
      <p ref={status} id={statusId} role="status" aria-atomic="true" tabIndex={-1} className={said?.warn ? 'hint warn' : 'hint'}>{said?.text ?? ''}</p>
    </div>
  )
}
