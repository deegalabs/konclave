import { beforeAll, describe, expect, it } from 'vitest'
import { formatSupport, formatProduces } from './wasm-pkg/konclave_wasm.js'
import { loadWasmForTest } from './test-wasm'

// #642: the binding takes the version as the caller holds it and answers "unknown" for anything that
// is not a whole number in 0..=u32::MAX, so no caller re-writes that check.
beforeAll(loadWasmForTest)

describe('formatSupport answers unknown outside the version range', () => {
  const outside: unknown[] = [2 ** 32 + 2, 2 ** 32 + 1, 2 ** 32, -4294967294, -1, 2.7, NaN, Infinity, -Infinity, 1e20, '2', null, undefined, true, [2], {}]
  for (const v of outside) {
    it(`${String(v)} (${typeof v})`, () => {
      expect(formatSupport('vault-export', v)).toBe('unknown')
    })
  }
  it('whole numbers in range are answered as the registry has them', () => {
    expect(formatSupport('vault-export', 1)).toBe('open')
    expect(formatSupport('vault-export', 2)).toBe('open')
    expect(formatSupport('vault-export', 2.0)).toBe('open')
    expect(formatSupport('vault-export', 3)).toBe('newer')
    expect(formatSupport('vault-export', 2 ** 32 - 1)).toBe('newer')
    expect(formatSupport('no-such-family', 1)).toBe('unknown')
  })
  it('formatProduces answers the registry\'s produced versions', () => {
    expect([...formatProduces('vault-export')]).toEqual([2])
    expect([...formatProduces('no-such-family')]).toEqual([])
  })
})
