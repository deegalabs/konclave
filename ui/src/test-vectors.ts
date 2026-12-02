// Test only. The real-WASM vectors in this repo are testnet NU6.3 PCZTs, and a signing device checks a
// transaction's branch and expiry against the mainnet window its own clock allows. Branch ids are the
// same on both networks, and NU7 keeps NU6.3's v6 format and group id, so a vector whose branch is
// moved to NU7 and whose expiry is moved into that window is a transaction a mainnet device accepts
// today: the sighash, recomputed by the device, covers the new branch and expiry, and every other
// check runs on the vector as it is. Real mainnet fixtures replace this once captured.

import { vi } from 'vitest'

/** The vectors' own expiry (`ironwood_single_spend.proven.pczt`, the demo vector). */
export const VECTOR_EXPIRY = 4_203_034

/** The branch the vectors carry (NU6.3) and the one `withExpiry` moves them to (NU7, the network's now). */
export const VECTOR_BRANCH = 0x37a5165b
export const BRANCH = 0x77190ad9

// Mainnet's NU7 activation block and its header time, the device's anchor; NU7 blocks come every 25 s.
const ANCHOR_HEIGHT = 3_543_405
export const ANCHOR_UNIX = 1_793_932_442
const SPACING_S = 25

function leb128(n: number): number[] {
  const out: number[] = []
  do {
    let b = n & 0x7f
    n >>>= 7
    if (n) b |= 0x80
    out.push(b)
  } while (n)
  return out
}

/** The expiry an honest mainnet builder would set now: the estimated tip plus 40. */
export function honestExpiry(nowMs = Date.now()): number {
  return ANCHOR_HEIGHT + Math.floor((nowMs / 1000 - ANCHOR_UNIX) / SPACING_S) + 40
}

/** `bytes` with the one encoding of `was` replaced by that of `to`. Throws rather than patch the wrong bytes
 *  when the encodings differ in length or `was` does not occur exactly once (`optional`: zero times leaves it). */
function patchField(bytes: Uint8Array, was: number, to: number, what: string, optional = false): Uint8Array {
  const from = leb128(was)
  const into = leb128(to)
  if (from.length !== into.length) throw new Error(`${what} encodings differ in length`)
  const at: number[] = []
  for (let i = 0; i + from.length <= bytes.length; i++) {
    if (from.every((b, j) => bytes[i + j] === b)) at.push(i)
  }
  if (optional && at.length === 0) return bytes
  if (at.length !== 1) throw new Error(`the vector's ${what} occurs ${at.length} times`)
  const out = bytes.slice()
  into.forEach((b, j) => { out[at[0]! + j] = b })
  return out
}

/** `pczt` moved to NU7 (when it is on NU6.3) with its expiry (`was`, the demo vector's by default) moved to
 *  `expiry` (default: an honest one now). Each field is found by its encoding and must occur exactly once. */
export function withExpiry(pczt: Uint8Array, expiry = honestExpiry(), was = VECTOR_EXPIRY): Uint8Array {
  return patchField(patchField(pczt, VECTOR_BRANCH, BRANCH, 'branch', true), was, expiry, 'expiry')
}

/** The instant the tests that sign a vector run at: 2026-11-07 12:00 UTC, a day and a half after the NU7
 *  activation (block 3,543,405, the device's anchor) and before the ZIP 2009 fee height. WASM reads the
 *  clock (`Date.now()`) to decide which transactions this device accepts: a clock before the anchor
 *  confirms nothing, and a later upgrade will, correctly, retire an NU7 vector; left on the real clock
 *  these tests would all fail on that day. `honestExpiry` and the device then agree for ever, because
 *  they read the same instant. */
export const PINNED_NOW_MS = Date.UTC(2026, 10, 7, 12, 0, 0)

/** Fakes `Date` only (timers stay real) and sets it to [`PINNED_NOW_MS`]. Pair with `unpinClock`. */
export function pinClock(): void {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(PINNED_NOW_MS)
}

export function unpinClock(): void {
  vi.useRealTimers()
}
