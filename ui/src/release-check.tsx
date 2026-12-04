// Which build this is and where its release says what it should be (#605 step 3). The build knows its
// version and commit at compile time. The list of its files' hashes cannot live inside it (the manifest
// hashes every served file, this one included), so the screen links the release page, which carries
// web-manifest.json and its SHA-256, and the guide to the check (docs/VERIFY-WEB.md) at the same tag.
// No request is made to show any of this: asking a server about this page is a separate decision
// (#605 steps 4-5). Not on the desktop shell, which is checked against SHA256SUMS instead.
import { useT } from './i18n'
import { VERSION } from './app-version'
import { isDesktop } from './platform'

const REPO = 'https://github.com/deegalabs/konclave'

/** The release page of a version, or null when the string is not a version (nothing odd in an href). */
export function releasePage(version: string): string | null {
  return VERSION.test(version) ? `${REPO}/releases/tag/v${version}` : null
}

/** The guide to checking the web app, as published with that version (pinned at its tag), or null. */
export function releaseGuide(version: string): string | null {
  return VERSION.test(version) ? `${REPO}/blob/v${version}/docs/VERIFY-WEB.md` : null
}

/** Small "v0.0.0 · abc1234" line, in the app frame (rail foot, the More sheet on a phone) and on the landing. Links the commit to GitHub. */
export function VersionBadge({ className = '' }: { className?: string }) {
  const t = useT()
  return (
    <span className={'version-badge mono ' + className}>
      v{__APP_VERSION__}{' · '}
      {__COMMIT_SHA__ === 'dev'
        ? __COMMIT_SHA__
        : <a href={`${REPO}/commit/${__COMMIT_SHA__}`} target="_blank" rel="noreferrer" aria-label={t('version.commitLink', { sha: __COMMIT_SHA__ })}>{__COMMIT_SHA__}</a>}
    </span>
  )
}

/** Settings: the version, the commit, the release page, the guide, and what the screen cannot prove. */
export function ReleaseCheck() {
  const t = useT()
  if (isDesktop) return null
  const page = releasePage(__APP_VERSION__)
  const guide = releaseGuide(__APP_VERSION__)
  const newTab = <span className="visually-hidden"> ({t('release.newTab')})</span>
  return (
    <section className="release-check" aria-labelledby="s-app">
      <h2 className="set-sec" id="s-app">{t('set.secApp')}</h2>
      <div className="set-list">
        <div className="set-row">
          <span className="set-k">{t('release.build')}</span>
          <span className="set-v"><VersionBadge /></span>
        </div>
      </div>
      <p className="release-said">{t('release.selfSaid')}</p>
      {page && guide && (
        <p className="release-said">
          <a href={page} target="_blank" rel="noreferrer">{t('release.pageLink', { v: __APP_VERSION__ })}{newTab}</a>
          {' · '}
          <a href={guide} target="_blank" rel="noreferrer">{t('release.guideLink')}{newTab}</a>
        </p>
      )}
    </section>
  )
}

/** The unlock screens: one quiet line, before the passphrase is typed into this page. */
export function ReleaseLine() {
  const t = useT()
  if (isDesktop) return null
  const guide = releaseGuide(__APP_VERSION__)
  return (
    <p className="release-line">
      <VersionBadge />
      {guide && <>{' · '}<a href={guide} target="_blank" rel="noreferrer">{t('release.unlockLink')}<span className="visually-hidden"> ({t('release.newTab')})</span></a></>}
    </p>
  )
}
