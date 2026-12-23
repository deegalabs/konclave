import { LangToggle } from './AppPrefs'
import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode, type InputHTMLAttributes, type FormEvent, type ButtonHTMLAttributes, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Link } from 'react-router-dom'
import { useReveal } from './reveal'
import { veil } from './veil'
import { useT } from './i18n'
import { vaultUsername } from './vault-username'
import { scorePassphrase, generatePassphrase, newPassphraseProblem } from './passphrase'

/** The loading affordance: a centered spinning ring (the accent on a faint track) with the label
 *  below, announced via `role="status"`. Shown while an initial fetch is in flight instead of
 *  flashing a half-built page. Honors prefers-reduced-motion (the ring slows, never stops). */
export function Loading() {
  const t = useT()
  return (
    <div className="loader" role="status">
      <span className="loader-ring" aria-hidden="true" />
      <span className="loader-text">{t('common.loading')}</span>
    </div>
  )
}

/** Enter/Space handler for elements given `role="button"` + `tabIndex`.
 *  Ignores events bubbling up from nested controls so a row doesn't fire when
 *  an inner link/button is activated. */
export function activateOnKey(fn: () => void) {
  return (e: ReactKeyboardEvent) => {
    if (e.target !== e.currentTarget) return
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn() }
  }
}


/** What a focus trap may land on. `tabindex="-1"` is out of every kind, not only of the bare
 *  `[tabindex]` one: the hidden username of a passphrase form (#929) is an input with it, and as the
 *  first control it took the opening focus and broke the Shift+Tab wrap. The ONLY definition: the
 *  Dialog and the signing sheet both read it, and a scan fails on a second copy. */
/** Tab from something a trap's list leaves out (a tabIndex={-1} message focused by script, #584)
 *  with nothing tabbable beyond it in the direction of travel wraps to the first or last control, as
 *  it does from the last or first one; without this, Tab left the trap. One rule for Dialog and the
 *  signing sheet (#1293). True when it moved focus; false leaves the key to the trap's other rules. */
export function wrapTab(e: KeyboardEvent, list: HTMLElement[], node: HTMLElement): boolean {
  const at = document.activeElement
  const first = list[0], last = list[list.length - 1]
  if (!at || !first || !last || at === node || list.includes(at as HTMLElement)) return false
  const beyond = list.some((el) => at.compareDocumentPosition(el) & (e.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING))
  if (beyond) return false
  e.preventDefault(); (e.shiftKey ? last : first).focus()
  return true
}

export const FOCUSABLE = 'a[href]:not([tabindex="-1"]),button:not([disabled]):not([tabindex="-1"]),input:not([disabled]):not([tabindex="-1"]),select:not([disabled]):not([tabindex="-1"]),textarea:not([disabled]):not([tabindex="-1"]),[tabindex]:not([tabindex="-1"])'

/** Accessible modal dialog: role/aria-modal/aria-labelledby, focus moved inside
 *  on open, a Tab focus-trap, Esc to close, and focus returned to the trigger on
 *  close. Backdrop click and Esc call `onDismiss` (by default `onClose`), so a dialog holding work
 *  that would be lost can ask first instead of closing. Keeps the existing overlay/card classes so
 *  the visual design is unchanged. */
export function Dialog({ labelledBy, describedBy, focusCard = false, onClose, onDismiss, className, cardClassName, children }: {
  labelledBy: string
  /** Ids of the text a screen reader should hear with the title. */
  describedBy?: string
  /** Open on the dialog itself rather than its first control, so what it says is heard before any
   *  control can be pressed (a confirm whose first control is an acknowledgement). It overrides an
   *  autofocused child. */
  focusCard?: boolean
  onClose: () => void
  onDismiss?: () => void
  className: string
  cardClassName: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const dismissRef = useRef(onDismiss ?? onClose)
  dismissRef.current = onDismiss ?? onClose
  // Read once, on open, like the rest of this effect.
  const focusCardRef = useRef(focusCard)
  // What opened the dialog, read during the FIRST RENDER: an autofocused field takes focus at
  // commit, before any effect runs, so reading it in the effect recorded the field, which is gone
  // on close, and focus fell to the page instead of the opener (#667).
  const openerRef = useRef<HTMLElement | null | undefined>(undefined)
  if (openerRef.current === undefined) openerRef.current = typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)
  useEffect(() => {
    const node = ref.current
    const sel = FOCUSABLE
    const focusables = () => (node ? Array.from(node.querySelectorAll<HTMLElement>(sel)) : [])
    // Focus moves inside, unless something inside already took it (an autofocused field); opened on
    // the card itself (focusCard), it lands there so what the dialog says is heard first.
    if (focusCardRef.current) node?.focus()
    else if (!node?.contains(document.activeElement)) (focusables()[0] ?? node)?.focus()
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') { e.preventDefault(); dismissRef.current(); return }
      if (e.key !== 'Tab') return
      const f = focusables()
      const first = f[0], last = f[f.length - 1]
      if (!first || !last) return
      const active = document.activeElement
      // Focus that escaped the card (an element inside it unmounted) comes back to the first one.
      // So does focus left on a control that was disabled while it held it: some browsers keep it
      // there, it is not in `f`, and the default Tab would carry it out of the dialog.
      if (!node || !node.contains(active) || (active as HTMLElement).matches(':disabled')) { e.preventDefault(); first.focus(); return }
      if (wrapTab(e, f, node)) return
      // Opened on the card itself (focusCard), the first Shift+Tab starts there, not on `first`.
      if (e.shiftKey && (active === first || active === node)) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', onKey)
    // Focus goes back to what opened the dialog only if it is still on the page.
    return () => { document.removeEventListener('keydown', onKey); const opener = openerRef.current; if (opener?.isConnected) opener.focus() }
  }, [])
  return (
    <div className={className} onClick={() => dismissRef.current()}>
      <div ref={ref} className={cardClassName} role="dialog" aria-modal="true" aria-labelledby={labelledBy} aria-describedby={describedBy} tabIndex={focusCard ? -1 : undefined} onClick={(e) => e.stopPropagation()}>
        {children}
      </div>
    </div>
  )
}

/** What a passphrase form hands its inputs. `tick` moves whenever the form is used, so a field
 *  showing its text can hide it again. */
const VaultPassCtx = createContext<{ tick: number } | null>(null)

/**
 * The one container for a passphrase field (#929). It owns three things so no screen can get them
 * wrong on its own:
 *  - the hidden username (`name · tag`, see vault-username.ts) as the FIRST child, outside any
 *    `<label>` (a label's control is its first labelable descendant, and that would be the hidden
 *    input), so the manager files the passphrase under that vault;
 *  - `preventDefault` on submit, always: a form with no `action` that is not cancelled reloads the
 *    page, and on the create screen that is the one place a reload loses the unsaved share;
 *  - the context `VaultPassInput` requires, so a passphrase field outside a form fails loudly.
 * Every `<button>` inside needs an explicit `type`: `submit` only where Enter already acted, and
 * `button` everywhere else, which is what keeps Enter inert there (a scan enforces it). Pass
 * `vault={null}` for a field with no vault to name (a backup whose id is sealed): the field then
 * has no username.
 */
export function VaultPassForm({ vault, onSubmit, className, children }: {
  vault: { name: string | null | undefined; id: string } | null
  onSubmit?: () => void
  className?: string
  children: ReactNode
}) {
  const [username, setUsername] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const name = vault?.name, id = vault?.id
  useEffect(() => {
    setUsername(null)
    if (id === undefined || id === '') return
    let on = true
    void vaultUsername(name, id).then((u) => { if (on) setUsername(u) })
    return () => { on = false }
  }, [name, id])
  return (
    <VaultPassCtx.Provider value={{ tick }}>
      <form
        className={className ?? 'vp-form'}
        noValidate
        onSubmit={(e: FormEvent) => { e.preventDefault(); setTick((n) => n + 1); onSubmit?.() }}
        onClickCapture={(e) => {
          const b = (e.target as HTMLElement).closest?.('button')
          if (b && !b.classList.contains('pf-btn')) setTick((n) => n + 1)
        }}
      >
        {username !== null && (
          <input type="text" name="username" autoComplete="username" className="visually-hidden"
            readOnly tabIndex={-1} aria-hidden="true" value={username} />
        )}
        {children}
      </form>
    </VaultPassCtx.Provider>
  )
}

/**
 * The only `type="password"` input a migrated screen may render. `autoComplete` is required, so
 * every passphrase field says whether it is being CHOSEN (`new-password`) or ENTERED
 * (`current-password`), and it must sit inside a `VaultPassForm`. `reveal` shows the text.
 */
export function VaultPassInput({ autoComplete, reveal, ...rest }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'autoComplete'> & {
  autoComplete: 'new-password' | 'current-password'
  reveal?: boolean
}) {
  if (!useContext(VaultPassCtx)) throw new Error('VaultPassInput must be rendered inside a VaultPassForm (#929)')
  return <input {...rest} type={reveal ? 'text' : 'password'} autoComplete={autoComplete} />
}

/** A warning about the vault itself, shown as an alert: the open vault on the Dashboard (#388), a
 *  coordinator that answers with another address on Add funds (A9). One component, so the markup
 *  cannot drift between them. The sign carries U+FE0E so phones draw it as text, in the warning's
 *  colour, not as an emoji. */
export function BannerWarn({ id, className, live = 'alert', children }: { id?: string; className?: string; live?: 'alert' | 'status' | 'off'; children: ReactNode }) {
  // `status` for a warning that is not urgent (a server that did not answer yet, #588): announced
  // politely, without interrupting what the reader is doing. `off` for a warning repeated in a list
  // (one per vault row), which would otherwise interrupt on every visit for news already given.
  return (
    <div className={'banner-warn' + (className ? ` ${className}` : '')} role={live === 'off' ? undefined : live} id={id}>
      <span className="ow-ic" aria-hidden="true">{'\u26A0\uFE0E'}</span>
      <span>{children}</span>
    </div>
  )
}

/**
 * An action that exists but is not ready. Shown, never hidden: hiding it makes the product look
 * smaller than it is and leaves the reader wondering whether they missed something; a control that
 * fails makes them wonder whether the vault is broken. This says which it is, in one word, and
 * carries WHY as a title so nobody has to guess.
 *
 * `reason` is for the reader, not the changelog: say what does not work yet, not which module.
 */
export function Soon({ children, reason }: { children: ReactNode; reason: string }) {
  const t = useT()
  return (
    <span className="soon-wrap" title={reason}>
      {children}
      <span className="soon-badge" aria-hidden="true">{t('common.soon')}</span>
      <span className="visually-hidden">{reason}</span>
    </span>
  )
}

/** Language toggle (PT / EN). Keyboard-operable buttons; the choice persists per device. */
/** Konclave mark - the radial-key emblem (silver spokes + blue keyhole), matching the logo. */
export function Mark() {
  const spokes = Array.from({ length: 12 }, (_, i) => i * 30)
  return (
    <svg className="mark" viewBox="0 0 40 40" fill="none" aria-hidden="true">
      <g stroke="#7E93B0" strokeWidth="1.5" strokeLinecap="round">
        {spokes.map((a, i) => {
          const r = (a * Math.PI) / 180
          // alternate the ray length for a radiant "seal" burst
          const inner = i % 2 === 0 ? 12.4 : 13.4
          const outer = i % 2 === 0 ? 18.8 : 17.2
          return <line key={i} x1={20 + Math.cos(r) * inner} y1={20 + Math.sin(r) * inner} x2={20 + Math.cos(r) * outer} y2={20 + Math.sin(r) * outer} />
        })}
      </g>
      <circle cx="20" cy="19" r="7.2" stroke="#5C6F8B" strokeWidth="1.7" />
      <circle cx="20" cy="17.5" r="2.7" fill="var(--accent, #2F6FE0)" />
      <path d="M20 19.6 L18.6 25.3 L21.4 25.3 Z" fill="var(--accent, #2F6FE0)" />
    </svg>
  )
}

/** Letterhead bar with the wordmark and an optional right-hand slot. */
export function Letterhead({ right }: { right?: ReactNode }) {
  return (
    <header className="lh">
      <Link to="/" className="brand" style={{ textDecoration: 'none', color: 'inherit' }}>
        <Mark />
        <span className="wm">KONCLAVE</span>
      </Link>
      <span className="lh-right">
        {right}
        <LangToggle />
      </span>
    </header>
  )
}

/** A sensitive value hidden behind the redaction bar (tarja) until revealed.
 *  The bar is a real button so the privacy gesture is keyboard-operable. While hidden the value is
 *  not in the page at all (`veil`, #838): a placeholder of about its width stands in, and a screen
 *  reader hears "amount hidden" and then the control, and the value only once it is revealed.
 *  On paper a hidden value is not drawn at all (lacre.css, print): a bar over drawn text still
 *  leaves the text in the PDF, where it can be selected and copied (#811). */
export function Secret({ children, sm, label, describedBy, barEvents }: {
  children: ReactNode; sm?: boolean
  /** What the veil covers, for the button's name in a table of veils. */ label?: string
  /** The id of a tip that explains the figure (never the figure itself). */ describedBy?: string
  /** A tip's handlers on the veil: on a phone the veil is the only control there is to tap. */
  barEvents?: Pick<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'onFocus' | 'onBlur' | 'onPointerEnter' | 'onPointerLeave' | 'onPointerDown'>
}) {
  const { revealed, toggle } = useReveal()
  const t = useT()
  const hiddenId = useId()
  // The spoken word describes the control, so a keyboard user landing on a bar hears the state there
  // and not only the name; a tip's own id rides beside it.
  const describedByIds = [revealed ? '' : hiddenId, describedBy ?? ''].filter(Boolean).join(' ') || undefined
  const valueRef = useRef<HTMLSpanElement>(null)
  return (
    <span className={'secret' + (sm ? ' sm' : '') + (revealed ? ' on' : '')}>
      {/* Focusable only from code: it is where focus goes when its own bar reveals it (#904). */}
      <span className="secret-val" ref={valueRef} tabIndex={-1}>{revealed ? children : veil(children)}</span>
      {!revealed && <span id={hiddenId} className="visually-hidden">{t('secret.hidden')}</span>}
      {/* Once revealed the bar is drawn away, so it leaves the Tab order and the accessibility tree
          too (#904): a keyboard stop on nothing visible. The mouse cannot reach it either (App.css,
          pointer-events), so the page's Reveal/Hide button is what hides the figures again, for both. */}
      <button
        type="button"
        className="bar"
        data-label={t('secret.tarja')}
        {...barEvents}
        onClick={(e) => {
          // Focus moves before the bar goes, so it never sits on a control that has left the tree.
          if (!revealed) valueRef.current?.focus()
          toggle(); barEvents?.onClick?.(e)
        }}
        tabIndex={revealed ? -1 : undefined}
        aria-hidden={revealed || undefined}
        aria-pressed={revealed}
        aria-describedby={describedByIds}
        // One name; `aria-pressed` carries the state. A name that flipped to "Hide" while the button
        // also said "pressed" told the state twice.
        aria-label={t('secret.reveal') + (label ? `: ${label}` : '')}
      />
    </span>
  )
}

/** The mark a sentence carries where its amount goes. */
export const SECRET_MARK = '\u0000'

/** A sentence with its amount under the bar, wherever the language puts it: the ONE rule for it.
 *  Translate with `{ amount: SECRET_MARK }` and pass the result as `sentence`; `children` is the
 *  amount, drawn only when revealed. The dictionary's `**` around the mark becomes a <b>. A sentence
 *  with no mark is said as it is. */
export function SentenceWithSecret({ sentence, children, ...secret }: {
  sentence: string; children: ReactNode
} & Omit<Parameters<typeof Secret>[0], 'children'>) {
  const at = sentence.indexOf(SECRET_MARK)
  if (at < 0) return <>{sentence}</>
  const pre = sentence.slice(0, at)
  const post = sentence.slice(at + SECRET_MARK.length)
  const bold = pre.endsWith('**') && post.startsWith('**')
  const figure = <Secret {...secret}>{children}</Secret>
  return <>{bold ? pre.slice(0, -2) : pre}{bold ? <b>{figure}</b> : figure}{bold ? post.slice(2) : post}</>
}

/** The reveal / hide toggle. `amounts` names what it acts on, for a copy away from any figure (the
 *  frame's, the vault list's), where a bare "Reveal" says neither what nor that it is about amounts. */
export function RevealButton({ amounts = false }: { amounts?: boolean } = {}) {
  const { revealed, toggle } = useReveal()
  const t = useT()
  return (
    // The name alone carries the state: a "Hide" that also said "pressed" told it twice. (The bar does
    // the other half of the same rule: one fixed name, and `aria-pressed` says the state.)
    <button type="button" className="reveal-btn" onClick={toggle}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
        <circle cx="12" cy="12" r="2.4" />
      </svg>
      {amounts ? (revealed ? t('common.hideAmounts') : t('common.showAmounts')) : (revealed ? t('common.hide') : t('common.reveal'))}
    </button>
  )
}

/** The wax seal with the quorum (t of n). */
export function Seal({ t, n, cap }: { t: number; n: number; cap?: string }) {
  const tr = useT()
  const caption = cap ?? tr('seal.caption')
  return (
    <div className="seal-wrap">
      <div className="seal-emb">
        <svg width="90" height="90" viewBox="0 0 96 96" fill="none" aria-hidden="true">
          <circle cx="48" cy="48" r="45" stroke="#57a6ff" strokeWidth="1" />
          <circle cx="48" cy="48" r="39" stroke="#57a6ff" strokeWidth="2.4" />
          <circle cx="48" cy="48" r="34" stroke="#c6cfd9" strokeWidth=".6" strokeDasharray="1 3" />
          <g stroke="#8ba7c9" strokeWidth=".7" opacity=".8">
            <circle cx="48" cy="48" r="30" />
            <path d="M48 18c9 12 9 48 0 60M48 18c-9 12-9 48 0 60M18 48c12-9 48-9 60 0M18 48c12 9 48 9 60 0" />
          </g>
        </svg>
        <span className="num">
          {t}/{n}
        </span>
      </div>
      <div className="seal-cap">{caption}</div>
    </div>
  )
}

/** The ceremony stepper (1-based current step). */
export function Stepper({ step }: { step: number }) {
  const t = useT()
  const steps = [t('stepper.define'), t('stepper.invite'), t('stepper.create'), t('stepper.address')]
  return (
    <div className="steps">
      {steps.map((label, i) => (
        <span className="st-wrap" key={label}>
          {i > 0 && <span className="seg" />}
          <span className={'st' + (i + 1 === step ? ' on' : '')}>
            <span className="pip" />
            <span className="st-label">{label}</span>
          </span>
        </span>
      ))}
    </div>
  )
}

/**
 * A passphrase input with a live strength meter and a "magic" generate button (#221). Style-agnostic:
 * pass `inputClassName` to match the surrounding form (e.g. "cv-input" / "unlock-input" / "input").
 * The share it protects is only as safe as this passphrase, so the meter + one-tap strong generator
 * are the real security lever (not the file format).
 */
export function PassphraseField({
  value, onChange, label, labelClassName = 'pf-caption', placeholder, inputClassName = 'input', autoFocus,
  /** `current-password` for a passphrase being VERIFIED, `new-password` for one being chosen.
   *  Without it a password manager cannot tell a rotation from a login and will not offer to
   *  update the stored entry - which matters most on the one vault whose only spare key is an
   *  encrypted export (#470). */
  autoComplete = 'new-password',
  /** The strength meter and the generator belong to a passphrase being CHOSEN. Scoring the one
   *  the member already has just tells them their existing key is weak at the moment they cannot
   *  act on it, and a generator there would overwrite what they came to type. */
  choosing = true,
  /** Locked: the passphrase is being (or has been) used and must not change under the member. No
   *  typing and no generator (it writes); the meter and the eye are read-only and stay (#928). */
  readOnly = false,
  id, describedBy, invalid,
}: {
  value: string
  onChange: (v: string) => void
  /** The field's visible name, tied to the input here so no caller can leave it out. Not a
   *  placeholder: that disappears as soon as the member types. */
  label: string
  /** Not `pf-label` (the strength text) or `pf-name` (the folhas list): both are taken. */
  labelClassName?: string
  placeholder?: string
  inputClassName?: string
  autoFocus?: boolean
  autoComplete?: 'new-password' | 'current-password'
  choosing?: boolean
  readOnly?: boolean
  id?: string
  describedBy?: string
  invalid?: boolean
}) {
  const t = useT()
  const autoId = useId()
  const inputId = id ?? autoId
  const [show, setShow] = useState(false)
  // A passphrase left visible when the form is used is one the manager may file as plain text.
  const tick = useContext(VaultPassCtx)?.tick
  useEffect(() => { setShow(false) }, [tick])
  const s = scorePassphrase(value)
  const problem = choosing && value ? newPassphraseProblem(value) : null
  return (
    <div className="pf">
      <label htmlFor={inputId} className={labelClassName}>{label}</label>
      {/* `pf-field`, not `pf-row`: `.pf-row` already meant "past folhas row" in NewPayroll, so this
          field was silently inheriting that list's padding, negative margin, pointer cursor and
          hover gradient. Two components, one class prefix, different meanings. */}
      <div className="pf-field">
        <VaultPassInput
          className={inputClassName + ' pf-input'}
          reveal={show}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          autoFocus={autoFocus}
          readOnly={readOnly}
          autoComplete={autoComplete}
          spellCheck={false}
          id={inputId}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
        />
        <span className="pf-tools">
        <button type="button" className="pf-btn" title={show ? t('pass.hide') : t('pass.show')}
          aria-label={show ? t('pass.hide') : t('pass.show')} onClick={() => setShow((v) => !v)}>
          {show ? (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 3l18 18" />
              <path d="M10.6 10.7a2.5 2.5 0 0 0 3.4 3.4" />
              <path d="M9.5 5.2A9.7 9.7 0 0 1 12 5c6.5 0 10 7 10 7a17.7 17.7 0 0 1-2.4 3.2M6.2 6.2A17.5 17.5 0 0 0 2 12s3.5 7 10 7a9.6 9.6 0 0 0 4-.9" />
            </svg>
          ) : (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
              <circle cx="12" cy="12" r="2.6" />
            </svg>
          )}
        </button>
        {choosing && !readOnly && <button type="button" className="pf-btn pf-gen" title={t('pass.generate')}
          aria-label={t('pass.generate')} onClick={() => { onChange(generatePassphrase()); setShow(true) }}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 20L14 10" />
            <path d="M13 5.5l1.6.9.9 1.6.9-1.6L18 5.5l-1.6-.9-.9-1.6-.9 1.6z" fill="currentColor" stroke="none" />
            <path d="M18.5 12l.9 1.6 1.6.9-1.6.9-.9 1.6-.9-1.6-1.6-.9 1.6-.9z" fill="currentColor" stroke="none" />
          </svg>
        </button>}
        </span>
      </div>
      {choosing && value && (
        <div className="pf-meter" aria-live="polite">
          <div className="pf-bars" aria-hidden="true">
            {[1, 2, 3, 4].map((i) => (
              <span key={i} className={'pf-bar' + (s.score >= i ? ' on s' + s.score : '')} />
            ))}
          </div>
          <span className={'pf-label s' + s.score}>{t('pass.' + s.label)}</span>
        </div>
      )}
      {problem && <p className="dim" aria-live="polite">{t(problem === 'too-short' ? 'pass.ruleShort' : 'pass.ruleGuessable')}</p>}
    </div>
  )
}
