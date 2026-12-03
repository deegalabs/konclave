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

import { useRef, useState } from 'react'
import { useT } from './i18n'
import type { ReactNode, SyntheticEvent } from 'react'

/** Gap kept between an open box and the edge of the screen, in px. */
const EDGE = 8

/** How far to move an open box to the left so it stays on screen. It opens to the right of its `?`,
 *  and on a phone a `?` far enough right pushed it past the right edge, its text cut off. `left` and
 *  `right` are the box's edges as it opens, `viewport` the screen's width. Never moves it past the
 *  left edge: the CSS caps its width below the screen's, so the two never both apply. */
export function hintShift(left: number, right: number, viewport: number): number {
  const over = right - (viewport - EDGE)
  if (over <= 0) return 0
  const by = Math.min(over, left - EDGE)
  return by > 0 ? -by : 0
}

export default function Hint({ children }: { children: ReactNode }) {
  const t = useT()
  const body = useRef<HTMLDivElement>(null)
  const [shift, setShift] = useState(0)
  // Measured when it opens, with no shift applied (closing resets it), so the box is where the CSS
  // put it. Here, in the one component, rather than per screen.
  const onToggle = (e: SyntheticEvent<HTMLDetailsElement>) => {
    if (!e.currentTarget.open || !body.current) { setShift(0); return }
    const r = body.current.getBoundingClientRect()
    setShift(hintShift(r.left, r.right, document.documentElement.clientWidth))
  }
  return (
    <details className="hintbox" onToggle={onToggle}>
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
