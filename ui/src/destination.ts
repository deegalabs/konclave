// What the vault can do with a destination, read from ONE place (#1187): the seal's verdict, through
// the wasm (`destinationVerdict`). The coordinator and the desktop bridge read the same verdict and
// answer with the same codes, so the screen, the coordinator and the device cannot disagree about
// what an address is. Until this, the screen read the first characters of the address: `zu1` was
// called invalid, `tex1` was not recognised at all, and a `tu1` with an Orchard receiver was refused
// as if it had none.

import { useEffect, useState } from 'react'
import { destinationVerdict } from './wasm-pkg/konclave_wasm.js'
import { ensureWasm } from './wasm-ready'

/** The refusals, by the codes the coordinator and the bridge answer with (`Refusal::code` in
 *  konclave-seal). `destination-codes.test.ts` checks this list against the seal's source. */
export const REFUSAL_CODES = [
  'invalid_address',
  'wrong_network',
  'sapling_destination',
  'no_orchard_receiver',
  'tex_address',
  'sprout_destination',
  'unsupported_address',
] as const
export type RefusalCode = (typeof REFUSAL_CODES)[number]
export type DestinationCode = 'shielded' | 'transparent' | RefusalCode

export function isRefusalCode(s: unknown): s is RefusalCode {
  return typeof s === 'string' && (REFUSAL_CODES as readonly string[]).includes(s)
}

// Whether the module answers. Asked of the module itself rather than of a flag set by one loader, so
// a module loaded by the signer, a test or this file all count; a call before any load throws.
let ready = false
function readerReady(): boolean {
  if (ready) return true
  try {
    destinationVerdict('')
    ready = true
  } catch {
    // Not loaded yet: the caller says "checking", never "invalid".
  }
  return ready
}

/** The verdict on `addr`, or null while the module is not loaded yet. Never a guess from a prefix:
 *  null is "not known yet", and the screens say so rather than calling the address anything. */
export function destinationCode(addr: string): DestinationCode | null {
  if (!readerReady()) return null
  const c = destinationVerdict(addr)
  if (c === 'shielded' || c === 'transparent' || isRefusalCode(c)) return c
  // A code this screen does not know is a module newer than the screen; refusing is the safe side.
  return 'unsupported_address'
}

/** Loads the reader once, and re-renders the screen that called it when it is ready, so a verdict
 *  that was "checking" at the first render is given as soon as the module answers. */
export function useDestinationReader(): boolean {
  const [ok, setOk] = useState(readerReady)
  useEffect(() => {
    if (ok) return
    let live = true
    ensureWasm()
      .then(() => { if (live) setOk(readerReady()) })
      .catch(() => { /* a failed load is retried by the next caller; the screen keeps "checking" */ })
    return () => { live = false }
  }, [ok])
  return ok
}

/** For a caller that is already async (saving a payee): wait for the reader, then decide. */
export async function destinationCodeLoaded(addr: string): Promise<DestinationCode | null> {
  if (!readerReady()) await ensureWasm().catch(() => undefined)
  return destinationCode(addr)
}

/** Why a vault cannot pay an address, said by the screens. `transparent` is a refusal on the web only
 *  (the coordinator pays Orchard receivers); `own` is the vault's own address (#691); `checking` is
 *  the reader not loaded yet. */
export type AddressRefusal = RefusalCode | 'transparent' | 'own' | 'checking'

const KEYS: Record<AddressRefusal, { field: string; cell: string; error: string }> = {
  invalid_address: { field: 'payment.toUnknown', cell: 'payroll.issueUnknown', error: 'error.invalidAddress' },
  wrong_network: { field: 'payment.toWrongNetwork', cell: 'payroll.cellWrongNetwork', error: 'error.wrongNetwork' },
  sapling_destination: { field: 'payment.toSapling', cell: 'payroll.cellSapling', error: 'payment.toSapling' },
  no_orchard_receiver: { field: 'payment.toNoOrchard', cell: 'payroll.cellNoOrchard', error: 'error.notOrchard' },
  tex_address: { field: 'payment.toTex', cell: 'payroll.cellTex', error: 'payment.toTex' },
  sprout_destination: { field: 'payment.toSprout', cell: 'payroll.cellSprout', error: 'payment.toSprout' },
  unsupported_address: { field: 'payment.toUnsupported', cell: 'payroll.cellUnsupported', error: 'payment.toUnsupported' },
  transparent: { field: 'payment.toTransparent', cell: 'payroll.cellTransparent', error: 'payment.toTransparent' },
  own: { field: 'payment.toOwnVault', cell: 'payroll.cellOwnVault', error: 'payment.toOwnVault' },
  checking: { field: 'payment.toChecking', cell: 'payroll.cellChecking', error: 'payment.toChecking' },
}

/** The i18n key of a refusal: `field` under a payment's address, `cell` on a payroll line, `error`
 *  for the coordinator's or the bridge's answer. One table, so no screen words a case its own way. */
export function destinationRefusalKey(r: AddressRefusal, where: 'field' | 'cell' | 'error'): string {
  return KEYS[r][where]
}
