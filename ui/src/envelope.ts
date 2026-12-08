// Opening the hybrid seal-to-many envelope (#481), as ONE implementation: the Rust one.
//
// The reader is `konclave_seal::envelope::open_envelope`, which the device's signing-request reader
// uses too, and the browser asks it through the device key's binding (#821). There used to be a
// second copy of the three steps here (find the box, open it, decrypt the body) with its own AAD,
// and a second copy of a wire format is the worst kind to have: both ends must agree byte for byte,
// and a drift shows up as "wrong key or tampering" with no way to tell which end is wrong.
//
// The writer is `orchestrator::envelope::seal_to_devices`.

import type { DeviceKey } from './wasm-pkg/konclave_wasm.js'

/** The slice of a device key this needs, named so a caller can say what it hands over. */
export type EnvelopeOpener = Pick<DeviceKey, 'openEnvelope'>

export interface SealedEnvelope {
  kind: string
  body: string
  boxes: Record<string, string>
}

/** Is `o` an envelope of `kind`? Narrow rather than trusting a field, because the caller decides
 *  what a non-envelope means and must be able to tell without a throw. */
export function asEnvelope(o: unknown, kind: string): SealedEnvelope | null {
  if (typeof o !== 'object' || o === null) return null
  const r = o as Record<string, unknown>
  if (r.kind !== kind || typeof r.body !== 'string') return null
  if (typeof r.boxes !== 'object' || r.boxes === null) return null
  return r as unknown as SealedEnvelope
}

/**
 * Open the envelope of `kind` (as the wire text, or an object that carries it) addressed to `key`'s
 * device and return the plaintext, or `null`.
 *
 * `null` covers every failure the same way on purpose - another kind, no box for this device, a
 * tampered body, a wrong key - because the caller can do nothing different about any of them, and a
 * thrown error here would have to be caught and flattened at each call site anyway. What opening
 * proves is that the box was sealed to this device's public key, which anyone can do.
 */
export function openEnvelope(key: EnvelopeOpener, kind: string, wire: string | SealedEnvelope): Uint8Array | null {
  try {
    return key.openEnvelope(kind, typeof wire === 'string' ? wire : JSON.stringify(wire))
  } catch {
    return null
  }
}
