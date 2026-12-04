import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useParams } from 'react-router-dom'
import { Letterhead } from '../components'
import { useI18n } from '../i18n'
import { releaseLink } from '../docs/release-link'
import { SECTIONS, type Block, type Locale } from '../docs/content'
import IssueRef, { type IssueRefLabels } from '../docs/IssueRef'
import type { StageStatus } from '../docs/roadmap'
import { REFS_AS_OF } from '../docs/roadmap-refs'
import { REF_STATE_WORDS } from '../docs/ref-state'
import { releasePage } from '../release-check'
import '../docs.css'

// Locale-aware inline labels (kept here to avoid touching the shared i18n files).
const LABELS: Record<
  Locale,
  {
    expand: string
    close: string
    step: string
    tracked: string
    status: Record<StageStatus, string>
    ref: IssueRefLabels
  }
> = {
  'pt-BR': {
    expand: 'Ampliar diagrama',
    close: 'Fechar',
    step: 'Etapa',
    tracked: 'No GitHub',
    status: { now: 'Agora', next: 'Próximo', planned: 'Planejado', later: 'Mais adiante' },
    ref: {
      issue: 'Issue', pull: 'Pull request', newTab: 'GitHub, nova aba', hint: 'O número abre no GitHub, numa aba nova.',
      states: REF_STATE_WORDS['pt-BR'],
      asOf: `No GitHub em ${REFS_AS_OF['pt-BR']}`,
    },
  },
  en: {
    expand: 'Expand diagram',
    close: 'Close',
    step: 'Step',
    tracked: 'On GitHub',
    status: { now: 'Now', next: 'Next', planned: 'Planned', later: 'Later' },
    ref: {
      issue: 'Issue', pull: 'Pull request', newTab: 'GitHub, new tab', hint: 'The number opens it on GitHub, in a new tab.',
      states: REF_STATE_WORDS.en,
      asOf: `On GitHub on ${REFS_AS_OF.en}`,
    },
  },
}

// Inline formatter: renders **bold** and `code` spans inside a plain string. Given `refs` (the labels
// IssueRef needs), it also turns each "#123" in the text into an IssueRef: the release notes cite issues
// that way, and a number that cannot be followed is a dead end. Given `link` (the release notes'
// rule, releaseLink), a link goes where it says, in a new tab, or is shown as its words alone.
function rich(s: string, refs?: IssueRefLabels, link?: (href: string) => string | null): ReactNode[] {
  const text = (t: string, key: number | string): ReactNode =>
    refs
      ? <span key={key}>{t.split(/(#\d+)\b/g).map((q, j) => (/^#\d+$/.test(q) ? <IssueRef key={j} r={{ kind: 'issue', n: Number(q.slice(1)) }} labels={refs} /> : q))}</span>
      : <span key={key}>{t}</span>
  return s.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g).map((p, i) => {
    if (p.startsWith('**') && p.endsWith('**')) return <strong key={i}>{text(p.slice(2, -2), 0)}</strong>
    if (p.startsWith('`') && p.endsWith('`')) return <code key={i}>{p.slice(1, -1)}</code>
    const m = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(p)
    if (m && link) {
      const to = link(m[2]!)
      if (!to) return text(m[1]!, i)
      return (
        <a key={i} className="docs-link" href={to} target="_blank" rel="noopener noreferrer">
          {m[1]}{refs && <span className="visually-hidden"> ({refs.newTab})</span>}
        </a>
      )
    }
    if (m) return <a key={i} className="docs-link" href={m[2]}>{m[1]}</a>
    return text(p, i)
  })
}

/** Fullscreen, accessible lightbox for a diagram. Dark overlay, dialog semantics,
 *  Esc + backdrop close, focus moved in on open and restored to the trigger on close,
 *  a Tab focus-trap, and a scroll/pan area for diagrams larger than the viewport. */
function DiagramLightbox({ src, alt, closeLabel, onClose }: {
  src: string
  alt: string
  closeLabel: string
  onClose: () => void
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const capId = 'docs-lightbox-cap'

  useEffect(() => {
    const node = panelRef.current
    const prev = document.activeElement as HTMLElement | null
    const prevBodyOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    closeRef.current?.focus()
    const sel = 'a[href],button:not([disabled]),[tabindex]:not([tabindex="-1"])'
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') { e.preventDefault(); onCloseRef.current(); return }
      if (e.key !== 'Tab' || !node) return
      const f = Array.from(node.querySelectorAll<HTMLElement>(sel))
      const first = f[0], last = f[f.length - 1]
      if (!first || !last) return
      const active = document.activeElement
      if (e.shiftKey && active === first) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = prevBodyOverflow
      prev?.focus?.()
    }
  }, [])

  return (
    <div className="docs-lightbox" onClick={() => onCloseRef.current()}>
      <div
        ref={panelRef}
        className="docs-lightbox-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={capId}
        onClick={(e) => e.stopPropagation()}
      >
        <button ref={closeRef} type="button" className="docs-lightbox-close" onClick={() => onCloseRef.current()} aria-label={closeLabel}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
            <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
          </svg>
        </button>
        <div className="docs-lightbox-scroll">
          <img src={src} alt={alt} />
        </div>
        <figcaption id={capId} className="docs-lightbox-cap">{alt}</figcaption>
      </div>
    </div>
  )
}

function renderBlock(
  b: Block, loc: Locale, i: number, onExpand: (src: string, alt: string) => void, refs?: IssueRefLabels,
  link?: (href: string) => string | null,
): ReactNode {
  switch (b.k) {
    case 'h':
      return <h2 key={i} className="docs-h">{rich(b.t[loc], refs, link)}</h2>
    case 'h3':
      return <h3 key={i} className="docs-h3">{rich(b.t[loc], refs, link)}</h3>
    case 'p':
      return <p key={i} className="docs-p">{rich(b.t[loc], refs, link)}</p>
    case 'ul':
      return (
        <ul key={i} className="docs-ul">
          {b.items.map((it, j) => <li key={j}>{rich(it[loc], refs, link)}</li>)}
        </ul>
      )
    case 'code':
      return <pre key={i} className="docs-code"><code>{b.t}</code></pre>
    case 'note':
      return <aside key={i} className="docs-note">{rich(b.t[loc], refs, link)}</aside>
    case 'stages': {
      const L = LABELS[loc]
      const items = b.items.map((st) => (
        <li key={st.id} className="docs-stage" data-status={st.status}>
          {/* The step and its state are said once, inside the heading, for whoever moves by headings;
              this row only shows them, above the title. */}
          <div className="docs-stage-head" aria-hidden="true">
            {st.n !== undefined && <span className="docs-stage-n">{L.step} {st.n}</span>}
            <span className="docs-stage-status">{L.status[st.status]}</span>
          </div>
          <h3 className="docs-stage-title">
            {st.title[loc]}
            <span className="visually-hidden">
              {st.n !== undefined ? `, ${L.step.toLowerCase()} ${st.n}` : ''}, {L.status[st.status].toLowerCase()}
            </span>
          </h3>
          <p className="docs-stage-body">{rich(st.body[loc])}</p>
          <div className="docs-stage-refs">
            <span className="docs-stage-refs-label">{L.tracked}</span>
            {st.refs.map((r) => <IssueRef key={`${r.kind}:${r.n}`} r={r} labels={L.ref} showState />)}
          </div>
        </li>
      ))
      return b.numbered
        ? <ol key={i} className="docs-stages">{items}</ol>
        : <ul key={i} className="docs-stages">{items}</ul>
    }
    case 'img': {
      const alt = b.alt[loc]
      const src = b.src
      return (
        <figure key={i} className="docs-fig">
          <div className="docs-fig-scroll">
            <img src={src} alt={alt} loading="lazy" onClick={() => onExpand(src, alt)} />
          </div>
          <button type="button" className="docs-fig-expand" aria-label={LABELS[loc].expand} onClick={() => onExpand(src, alt)}>
            <svg width="15" height="15" viewBox="0 0 15 15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M9 1.5h4.5V6M6 13.5H1.5V9M13.5 1.5l-5 5M1.5 13.5l5-5" />
            </svg>
          </button>
          <figcaption>{alt}</figcaption>
        </figure>
      )
    }
  }
}

type ReleasePage = (typeof import('virtual:konclave-releases'))['default'][number]

/** A release block as a docs block. The changelog is written in English only, so both locales carry
 *  the same text and the page says it is English. */
const asBlock = (b: ReleasePage['blocks'][number]): Block => {
  const both = (t: string) => ({ en: t, 'pt-BR': t })
  return b.k === 'ul' ? { k: 'ul', items: b.items.map(both) } : { k: b.k, t: both(b.t) }
}

/** A changelog date (`2026-11-08`) as words, in the reader's language. The date has no time, so it is
 *  read and written in UTC: read in the reader's own zone, a date west of Greenwich would show the day before. */
const releaseDate = (d: string, locale: Locale) =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`))

/** One released version, as the GitHub release says it. Older and newer releases in the pager. The
 *  page's own words are in the reader's language; the notes are the changelog's, in English. */
function ReleaseArticle({ version, pages }: { version: string; pages: ReleasePage[] }) {
  const { t, locale } = useI18n()
  const loc = locale as Locale
  const idx = pages.findIndex((p) => p.version === version)
  const page = pages[idx]
  if (!page) {
    return (
      <article className="docs-article">
        <h1 className="docs-title">{t('releases.none', { version })}</h1>
        <p className="docs-lead">{t('releases.noneLead')}</p>
      </article>
    )
  }
  const newer = idx > 0 ? pages[idx - 1]! : null
  const older = idx < pages.length - 1 ? pages[idx + 1]! : null
  return (
    <article className="docs-article">
      <span className="docs-eyebrow">{t('releases.eyebrow')}</span>
      <h1 className="docs-title">Konclave {page.version}</h1>
      <p className="docs-lead">
        {page.date && <>{t('releases.released')} <time dateTime={page.date}>{releaseDate(page.date, loc)}</time>. </>}
        {t('releases.fromChangelog')}{' '}
        <a className="docs-link" href={releasePage(page.version) ?? undefined} target="_blank" rel="noopener noreferrer">
          {t('releases.onGitHub')}<span className="visually-hidden"> ({LABELS[loc].ref.newTab})</span>
        </a>
      </p>
      <div lang="en">
        {page.blocks.map((b, i) => renderBlock(asBlock(b), 'en', i, () => {}, LABELS.en.ref, (h) => releaseLink(h, page.version)))}
      </div>
      <nav className="docs-pager" aria-label={t('releases.pager')}>
        {older
          ? <Link className="docs-pager-link prev" to={`/docs/releases/${older.version}`}><small>{t('releases.older')}</small><span>{older.version}</span></Link>
          : <span />}
        {newer
          ? <Link className="docs-pager-link next" to={`/docs/releases/${newer.version}`}><small>{t('releases.newer')}</small><span>{newer.version}</span></Link>
          : <span />}
      </nav>
    </article>
  )
}

/** The in-app documentation site: a sidebar of sections plus a rendered page,
 *  bilingual via the language toggle in the shared Letterhead. */
export default function Docs() {
  const { t, locale } = useI18n()
  const loc = locale as Locale
  const { section, version } = useParams<{ section?: string; version?: string }>()
  // The release pages are their own chunk, fetched the first time one is opened.
  const [releases, setReleases] = useState<ReleasePage[] | null>(null)
  const [releasesFailed, setReleasesFailed] = useState(false)
  useEffect(() => {
    if (!version || releases) return
    setReleasesFailed(false)
    let on = true
    // Not precached, so offline the import fails: the page says so rather than staying blank.
    import('virtual:konclave-releases').then(
      (m) => { if (on) setReleases(m.default) },
      () => { if (on) setReleasesFailed(true) },
    )
    return () => { on = false }
  }, [version, releases])
  const idx = Math.max(0, SECTIONS.findIndex((s) => s.id === section))
  const cur = SECTIONS[idx]!
  const prev = idx > 0 ? SECTIONS[idx - 1]! : null
  const next = idx < SECTIONS.length - 1 ? SECTIONS[idx + 1]! : null
  const isPT = loc === 'pt-BR'
  const [expanded, setExpanded] = useState<{ src: string; alt: string } | null>(null)

  const navRef = useRef<HTMLElement>(null)
  useEffect(() => {
    navRef.current
      ?.querySelector('.docs-navlink.active')
      ?.scrollIntoView({ block: 'nearest', inline: 'center' })
  }, [cur.id])

  return (
    <div className="docs">
      <Letterhead
        right={<Link className="docs-toapp" to="/vaults">{isPT ? 'Abrir o app' : 'Open the app'}</Link>}
      />
      <div className="docs-body">
        <aside className="docs-side" aria-label={isPT ? 'Documentação' : 'Documentation'}>
          <div className="docs-side-label">{isPT ? 'Documentação' : 'Documentation'}</div>
          {/* The active link is scrolled into view on the mobile strip: a one-row nav that opens
              showing the FIRST section, when you are reading the ninth, answers the wrong question.
              `nearest` so a desktop sidebar, where everything is already visible, never jumps. */}
          <nav ref={navRef}>
            {SECTIONS.map((s) => (
              <Link
                key={s.id}
                to={`/docs/${s.id}`}
                className={'docs-navlink' + (!version && s.id === cur.id ? ' active' : '')}
                aria-current={!version && s.id === cur.id ? 'page' : undefined}
              >
                {s.nav[loc]}
              </Link>
            ))}
          </nav>
        </aside>

        <main className="docs-main">
          {version ? (
            releases
              ? <ReleaseArticle version={version} pages={releases} />
              : releasesFailed && (
                <article className="docs-article">
                  <h1 className="docs-title">Konclave {version}</h1>
                  <p className="docs-lead" role="alert">{t('releases.loadFailed')}</p>
                </article>
              )
          ) : (
          <article className="docs-article">
            <span className="docs-eyebrow">Konclave · {isPT ? 'Documentação' : 'Docs'}</span>
            <h1 className="docs-title">{cur.title[loc]}</h1>
            <p className="docs-lead">{rich(cur.lead[loc])}</p>
            {cur.blocks.map((b, i) => renderBlock(b, loc, i, (src, alt) => setExpanded({ src, alt })))}

            <nav className="docs-pager">
              {prev
                ? <Link className="docs-pager-link prev" to={`/docs/${prev.id}`}>
                    <small>{isPT ? 'Anterior' : 'Previous'}</small>
                    <span>{prev.nav[loc]}</span>
                  </Link>
                : <span />}
              {next
                ? <Link className="docs-pager-link next" to={`/docs/${next.id}`}>
                    <small>{isPT ? 'Próximo' : 'Next'}</small>
                    <span>{next.nav[loc]}</span>
                  </Link>
                : <span />}
            </nav>
          </article>
          )}
        </main>
      </div>

      {expanded && (
        <DiagramLightbox
          src={expanded.src}
          alt={expanded.alt}
          closeLabel={LABELS[loc].close}
          onClose={() => setExpanded(null)}
        />
      )}
    </div>
  )
}
