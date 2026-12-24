import { SECRET_MARK, SentenceWithSecret } from './components'
import { fmtZatExact } from './format'
import { useT } from './i18n'
import { shortfallText, type Shortfall } from './shortfall'
import { describeSigningError } from './signing-refusal'

/** Why a send failed, on the signing panel. A shortfall names what the vault can spend, so that figure
 *  sits under the veil like every other balance (#1016, #1079). What the payment needs does not: the
 *  panel shows the amount and the fee beside it. */
export function SendError({ text, shortfall }: { text: string; shortfall?: Shortfall }) {
  const t = useT()
  if (!shortfall) return <>{text}</>
  return (
    <SentenceWithSecret sentence={describeSigningError(shortfallText(t, shortfall, SECRET_MARK), t).text} sm label={t('signing.balanceLabel')}>
      {fmtZatExact(shortfall.availableZat)}
    </SentenceWithSecret>
  )
}
