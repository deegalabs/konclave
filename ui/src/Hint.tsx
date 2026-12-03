// An explanation you ask for, instead of one you have to read past (#487).
//
// Settings carried six paragraphs of prose set as `.set-hint` - mono, 11.5px, muted - stacked
// between the cards they explained. Every one of them is true and worth having, and together they
// turned a screen of controls into a wall of small grey text that a member scrolls through to reach
// the thing they came for.
//
// So the text moves behind a `?` next to the row it explains. That is a trade, not a free win: an
// explanation nobody opens is an explanation nobody reads. It is the right trade HERE because these
// are second readings - a treasurer needs "what does this policy cover" once, and needs the quorum
// row every time.
//
// It is a <details>, not a hover tooltip. Hover excludes touch and keyboard, and the browser already
// gives <details> the open/close state, the keyboard behaviour and the screen-reader announcement
// for free - all the things a hand-rolled tooltip gets wrong.

import { useEffect, useRef, useState } from 'react'
import { useT } from './i18n'
import { edgeShift } from './edge-shift'
import { focusLeft, unhandledEscape } from './disclosure'
import type { FocusEvent, ReactNode, SyntheticEvent } from 'react'

/** Gap kept between an open box and the edge of the screen, in px. */
const EDGE = 8

export default function Hint({ children }: { children: ReactNode }) {
  const t = useT()
  const body = useRef<HTMLDivElement>(null)
  const [shift, setShift] = useState(0)
  // It opens to the right of its `?`, so on a phone one far enough right ran past the screen's edge.
  // Measured when it opens, net of any move still applied, and placed here in the one component
  // rather than per screen. The CSS caps its width below the screen's, so it always fits.
  const onToggle = (e: SyntheticEvent<HTMLDetailsElement>) => {
    const el = body.current
    if (!e.currentTarget.open || !el) { setShift(0); return }
    const r = el.getBoundingClientRect()
    const cur = parseFloat(el.style.left) || 0
    setShift(edgeShift(r.left - cur, r.right - cur, document.documentElement.clientWidth, EDGE))
  }
  // A native <details> stays open when focus leaves it, so an open box sat over the control after its
  // `?` and Tab moved focus to something nobody could see (WCAG 2.4.11). It closes on Escape from
  // anywhere while open (a click in Safari does not focus the `?`), handing focus back to the `?`
  // when it was in the box, and when focus moves to a control outside it. Focus going nowhere (a click on its own text) or
  // inside it (a link in it) leaves it open. The rules are useDisclosure's, shared from there; the hook
  // itself needs a button and React-held state, and this stays a <details> for the reasons above.
  const details = useRef<HTMLDetailsElement>(null)
  // Listening for the component's whole life and reading `open` from the element itself: waiting for
  // the toggle event to attach it would miss an Escape pressed right after opening.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const d = details.current
      if (!unhandledEscape(e) || !d?.open) return
      // A dialog opened over it takes Escape first, as toast.tsx leaves it.
      const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]')
      if (dialog && !dialog.contains(d)) return
      e.preventDefault() // handled: a toast or disclosure listening for Escape leaves it alone
      // Focus goes back to the `?` only from inside the box or from nowhere; a control elsewhere keeps it.
      const at = document.activeElement
      const back = !at || at === document.body || d.contains(at)
      d.open = false
      if (back) d.querySelector('summary')?.focus()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])
  const onBlur = (e: FocusEvent<HTMLDetailsElement>) => {
    if (focusLeft(e, e.currentTarget)) e.currentTarget.open = false
  }
  return (
    <details className="hintbox" ref={details} onToggle={onToggle} onBlur={onBlur}>
      <summary aria-label={t('common.whatIsThis')} title={t('common.whatIsThis')}>
        <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none"
          stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <circle cx="12" cy="12" r="9.2" strokeWidth="1.6" />
          <path d="M9.6 9.4a2.5 2.5 0 1 1 3.2 2.4c-.6.2-.9.7-.9 1.3v.5" />
          <circle cx="12" cy="17" r=".9" fill="currentColor" stroke="none" />
        </svg>
      </summary>
      <div className="hintbox-body" ref={body} style={shift ? { left: shift } : undefined}>{children}</div>
    </details>
  )
}
