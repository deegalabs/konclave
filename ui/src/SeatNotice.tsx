import { useState } from 'react'
import { BannerWarn } from './components'
import { useT } from './i18n'
import { useSeatRefusal } from './seat-registration'
import { retrySeatRegistration } from './device-registration'

/** This device's seat is not registered for `vaultId` (#821 refusals, #588 no answer), with a "Try
 *  again" that runs ONE registration per press. Reads the one store (`useSeatRefusal`): a retry that
 *  lands clears it there, and every reader of the store follows. */
export function SeatNotice({ vaultId }: { vaultId: string | null }) {
  const t = useT()
  const key = useSeatRefusal(vaultId)
  const [busy, setBusy] = useState(false)
  const [locked, setLocked] = useState(false)
  if (!key || !vaultId) return null
  const retry = async () => {
    setBusy(true)
    try {
      setLocked((await retrySeatRegistration(vaultId)) === 'locked')
    } finally {
      setBusy(false)
    }
  }
  return (
    <BannerWarn>
      {t(key)}{' '}
      {locked ? t('registration.seatRetryLocked') : (
        <button type="button" className="btn ghost sm-btn" disabled={busy} onClick={() => void retry()}>
          {busy ? t('registration.seatRetrying') : t('registration.seatRetry')}
        </button>
      )}
    </BannerWarn>
  )
}
