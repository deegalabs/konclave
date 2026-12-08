import { describe, expect, it, beforeEach, beforeAll, vi } from 'vitest'
import { readPrfWrap, savePrfWrap, clearPrfWrap } from './prf-store'
import type { PrfWrap } from './prf-wrap'
import { loadWasmForTest } from './test-wasm'

vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
beforeAll(loadWasmForTest)
const NONE = { s: 'absent' }

// vitest runs in node, where there is no `localStorage`. A minimal in-memory one, so these tests
// exercise the real module rather than a version of it written to be testable.
beforeAll(() => {
  const map = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
      clear: () => map.clear(),
    },
  })
})

const wrap: PrfWrap = { credentialId: 'AQID', salt: 'aa'.repeat(32), iv: 'bb'.repeat(12), cipher: 'cc'.repeat(48) }

describe('the PRF wrap store (#446 C)', () => {
  beforeEach(() => localStorage.clear())

  it('round-trips per vault, and one vault never sees another', async () => {
    await savePrfWrap('vault-a', wrap)
    expect(await readPrfWrap('vault-a')).toEqual({ s: 'ok', wrap })
    expect(await readPrfWrap('vault-b')).toEqual(NONE)
  })

  it('a half-written record reads as none, never as a usable wrap', async () => {
    // A wrap missing a field cannot be opened, and returning it would send the caller into an
    // authenticator prompt that can only fail. Absent is the honest answer.
    localStorage.setItem('konclave.prf.vault-a', JSON.stringify({ credentialId: 'AQID', salt: 'aa' }))
    expect(await readPrfWrap('vault-a')).toEqual(NONE)
  })

  it('garbage reads as none rather than throwing', async () => {
    localStorage.setItem('konclave.prf.vault-a', 'not json')
    expect(await readPrfWrap('vault-a')).toEqual(NONE)
  })

  it('clearing removes it', async () => {
    await savePrfWrap('vault-a', wrap)
    clearPrfWrap('vault-a')
    expect(await readPrfWrap('vault-a')).toEqual(NONE)
  })

  it('storage being unavailable is silent on every path', async () => {
    // Private mode and blocked site data throw on access. A shortcut that cannot be stored is not
    // an error the member should ever see.
    const real = globalThis.localStorage
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() { throw new DOMException('blocked') },
    })
    await expect(savePrfWrap('v', wrap)).resolves.toBeUndefined()
    expect(await readPrfWrap('v')).toEqual(NONE)
    expect(() => clearPrfWrap('v')).not.toThrow()
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: real })
  })

  it('stores the four wrap fields and its version only, never what enrolment said about the passkey', async () => {
    await savePrfWrap('vault-a', { ...wrap, backupEligible: true } as PrfWrap)
    expect(JSON.parse(localStorage.getItem('konclave.prf.vault-a')!)).toEqual({ v: 1, ...wrap })
  })
})
