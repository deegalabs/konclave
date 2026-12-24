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
    <SentenceWithSecret sentence={describeSigningError(shortfallText(t, shortfall, 'send', SECRET_MARK), t).text} sm label={t('signing.balanceLabel')}>
      {fmtZatExact(shortfall.availableZat)}
    </SentenceWithSecret>
  )
}

/** The same refusal on the proposal page, which veils the payment, its fee and its total (#1079): what
 *  the payment needs is that total, so both figures go under the veil here (#1016). */
export function ProposalError({ text, shortfall }: { text: string; shortfall?: Shortfall }) {
  const t = useT()
  if (!shortfall) return <>{text}</>
  const sentence = shortfallText(t, shortfall, 'send', SECRET_MARK, SECRET_MARK)
  // Every wording names what the vault has first, then what the payment needs.
  const cut = sentence.indexOf(SECRET_MARK) + SECRET_MARK.length
  return (
    <>
      <SentenceWithSecret sentence={sentence.slice(0, cut)} sm label={t('signing.balanceLabel')}>{fmtZatExact(shortfall.availableZat)}</SentenceWithSecret>
      <SentenceWithSecret sentence={sentence.slice(cut)} sm label={t('proposal.costTotal')}>{fmtZatExact(shortfall.requiredZat)}</SentenceWithSecret>
    </>
  )
}
