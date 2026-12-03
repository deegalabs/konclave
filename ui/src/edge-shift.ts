// Keeping a floating box on screen, written once for every box that floats (the `?` explanations
// and the issue cards in the docs). Two copies with their own numbers had already drifted apart.

/** How far to move a box sideways so it stays `gutter` px inside a screen `viewport` px wide, given
 *  its edges `left` and `right` as they are with no move applied. Negative moves it left. A box past
 *  the right edge moves left, but never so far that its left edge leaves the screen; a box past the
 *  left edge moves right. Never returns -0. */
export function edgeShift(left: number, right: number, viewport: number, gutter: number): number {
  const over = right - (viewport - gutter)
  if (over > 0) {
    const by = Math.min(over, left - gutter)
    return by > 0 ? -by : 0
  }
  return left < gutter ? gutter - left : 0
}
