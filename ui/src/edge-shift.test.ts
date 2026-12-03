import { describe, expect, it } from 'vitest'
import { edgeShift } from './edge-shift'

// Where a floating box lands: moved only as far as needed to stay inside the screen.
describe('edgeShift', () => {
  it('leaves a box that fits where it opened', () => {
    expect(edgeShift(20, 300, 320, 8)).toBe(0)
    expect(edgeShift(8, 312, 320, 8)).toBe(0)
  })
  it('moves a box past the right edge back inside, by exactly the overflow plus the gutter', () => {
    // The seat explanation at 320px opened at 88..356: it lands at 44..312.
    expect(edgeShift(88, 356, 320, 8)).toBe(-44)
    expect(edgeShift(100, 330, 320, 12)).toBe(-22)
  })
  it('never moves it past the left edge', () => {
    expect(edgeShift(30, 400, 320, 8)).toBe(-22)
    expect(Object.is(edgeShift(5, 400, 320, 8), 0)).toBe(true)
    expect(Object.is(edgeShift(8, 400, 320, 8), 0)).toBe(true)
  })
  it('moves a box past the left edge to the right', () => {
    expect(edgeShift(-30, 200, 320, 12)).toBe(42)
    expect(edgeShift(4, 200, 320, 8)).toBe(4)
  })
})
