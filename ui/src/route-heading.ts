// The page heading focus goes to, and how it gets there (#662). One place, shared by the route change
// (`RouteFocus`) and by a control that removes itself (the seat notice's "Try again", #588).

const APP = 'Konclave'

/** The heading the focus goes to: the first h1 inside main, or the first h1 on the page. */
export function routeHeading(root: ParentNode = document): HTMLElement | null {
  return root.querySelector<HTMLElement>('main h1') ?? root.querySelector<HTMLElement>('h1')
}

/** Move focus to `h1` without scrolling, and put its text in the tab's title. */
export function focusHeading(h1: HTMLElement): void {
  if (!h1.hasAttribute('tabindex')) h1.setAttribute('tabindex', '-1')
  h1.focus({ preventScroll: true })
  const text = (h1.textContent ?? '').trim()
  document.title = text ? `${text} · ${APP}` : APP
}
