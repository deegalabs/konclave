import { Link } from 'react-router-dom'
import { useT } from './i18n'
import { TEST_AMOUNTS_WHY } from './TestAmounts'

/** The words for someone invited, so the dialog can name them as its description. */
export const INVITED_ID = 'creation-invited'

/** What every screen that used to start a vault shows while create-rule.ts says creation is closed.
 *  `as` keeps the heading in the page's own order; `invited` is for someone who followed an invite;
 *  `onClose` is for the dialog. */
export function CreationClosed({ as: H, id, invited, onClose }: { as: 'h1' | 'h2'; id?: string; invited?: boolean; onClose?: () => void }) {
  const t = useT()
  return (
    <section className="creation-closed">
      <H className="cc-title" id={id}>{t('creation.closed.title')}</H>
      {invited && <p id={INVITED_ID}><strong>{t('creation.closed.invited')}</strong></p>}
      <p>{t('creation.closed.body')} <Link to={TEST_AMOUNTS_WHY}>{t('creation.closed.why')}</Link></p>
      <p>{t('creation.closed.existing')}</p>
      {onClose && <button type="button" className="rd-enter primary" onClick={onClose}>{t('creation.closed.close')}</button>}
    </section>
  )
}
