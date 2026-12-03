import { describe, expect, it } from 'vitest'
import { hintShift } from './Hint'

// Where an open `?` explanation lands: moved left only as far as needed to stay 8px off the right
// edge, and never past the left edge.
describe('hintShift', () => {
  it('leaves a box that fits where it opened', () => {
    expect(hintShift(20, 300, 320)).toBe(0)
    expect(hintShift(20, 312, 320)).toBe(0)
  })
  it('moves a box that runs past the right edge back inside it', () => {
    // The seat explanation at 320px: opened at 88..356.
    expect(hintShift(88, 356, 320)).toBe(-44)
    expect(88 - 44).toBeGreaterThanOrEqual(8)
    expect(356 - 44).toBe(312)
  })
  it('never moves it past the left edge', () => {
    expect(hintShift(30, 400, 320)).toBe(-22)
    expect(hintShift(5, 400, 320)).toBe(0)
  })
})
