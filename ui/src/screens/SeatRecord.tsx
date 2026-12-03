import { useEffect, useState } from 'react'
import CopyButton from '../CopyButton'
import Hint from '../Hint'
import { useT } from '../i18n'
import { getUnlockedShare } from '../session'
import { ensureWasm } from '../wasm-ready'
import { seatRecordOf } from '../device-registration'

/** This device's seat record: the three values the coordinator keeps for the device that holds this
 *  seat (comms key, seat, write key), read from the share unlocked in this session. They come from
 *  `seatRecordOf`, the same function the registration sends them with, so what this shows is what this
 *  device registers. A member reads them when the group compares the coordinator's record with the
 *  device (docs/RECOVERY.md, procedure F). All three are public values; the share never leaves. */
export function SeatRecord({ vaultId }: { vaultId: string }) {
  const t = useT()
  const [rec, setRec] = useState<{ comms: string; seat: number; write: string } | null>(null)
  const [failed, setFailed] = useState(false)
  const share = getUnlockedShare(vaultId)

  useEffect(() => {
    setRec(null); setFailed(false)
    if (!share) return
    let live = true
    ensureWasm()
      .then(() => { if (live) setRec(seatRecordOf(share)) })
      .catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [vaultId, share])

  return (
    <details className="trust-details seat-record">
      <summary>{t('seatRecord.title')}</summary>
      <p className="set-hint">{t('seatRecord.note')}</p>
      {!share ? (
        <p className="set-hint">{t('seatRecord.locked')}</p>
      ) : failed ? (
        <p className="set-hint" role="alert">{t('seatRecord.failed')}</p>
      ) : rec ? (
        <div className="set-list">
          <div className="set-row">
            <span className="set-k">{t('seatRecord.seat')}<Hint>{t('seatRecord.seatFrom')}</Hint></span>
            <span className="set-v mono">{rec.seat}</span>
          </div>
          <div className="set-row">
            <span className="set-k">{t('seatRecord.comms')}</span>
            <span className="set-v mono"><span className="seat-key">{rec.comms}</span><CopyButton value={rec.comms} label={t('seatRecord.copyComms')} /></span>
          </div>
          <div className="set-row">
            <span className="set-k">{t('seatRecord.write')}</span>
            <span className="set-v mono"><span className="seat-key">{rec.write}</span><CopyButton value={rec.write} label={t('seatRecord.copyWrite')} /></span>
          </div>
        </div>
      ) : null}
    </details>
  )
}
