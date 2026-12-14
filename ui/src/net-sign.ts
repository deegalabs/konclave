// Architecture B - the browser (device) side of a real /net broadcast.
//
// A helper that never sees a share publishes a SIGNING REQUEST into the vault's relay room:
// the shielded sighash, the per-spend Orchard/Ironwood randomizers (alpha), and the proven
// PCZT (so each device can confirm what it is signing via describeOutputs). The devices run
// their FROST ceremony among themselves and publish back a SIGNING RESPONSE: one aggregate
// signature per requested spend. The helper injects and broadcasts.
//
// This module is the wire protocol, mirroring the orchestrator's `net_send` exactly so both
// sides agree byte-for-byte. Reading is strict: a malformed or wrong-kind message is rejected,
// never half-interpreted. The reading itself is in Rust (`konclave_seal::sign_request::read`, #821),
// and `requestReader` below is the one place the browser asks it.

import type { DeviceKey } from './wasm-pkg/konclave_wasm.js'
import { bytesToHex } from './bytes'

export const RESPONSE_KIND = 'net-sign-response'

/** What a device uses of a signing request: the sighash it names, the PCZT it carries, and whether
 *  it came SEALED (#63) - i.e. every device holds the PCZT and the coordinator must NOT re-broadcast
 *  it in the `sreq`. A plaintext request reads as plaintext. What a device does
 *  not use (the spends, which it reads from its own PCZT, and a v2's content hash) is not here. */
export type SignRequest = {
  sighash: string // 64-hex
  pcztHex: string
  sealed: boolean
}

/** Turns what arrived in the signing room into a request, or null. */
export type RequestReader = (data: string) => SignRequest | null

/** Why a request that WAS addressed as one did not open, for the log. A category Rust decided
 *  (`konclave_seal::sign_request::Reject`), never the error's own text, which can carry material
 *  from the wire. Room traffic that is not a signing request (every `sreq`, `s1`, `armed`) has no
 *  category and is not reported. */
export type RejectReason = 'no-box' | 'tampered' | 'malformed' | 'update'

/**
 * The device's ONE reader of a signing request, built once per device key. It asks
 * `konclave_seal::sign_request::read` through the WASM binding, which handles every wire (v2, v1
 * sealed, v1 plaintext), and maps the answer to a `SignRequest`.
 *
 * Every failure is null: a message that is not for this device, is tampered or is not a request is
 * passed over, and a device never acts on a request it could not read. `onReject` is told the
 * category Rust gave (the `[category]` its message starts with) when a signing request did not read, and
 * nothing for a message that is not one.
 * What it returns is unauthenticated (anyone can post a v1 or seal a v2): the signer checks the PCZT
 * against its own armed proposal and decides from that, never from the request.
 */
export function requestReader(key: DeviceKey, onReject?: (why: RejectReason) => void): RequestReader {
  return (data) => {
    try {
      const r = key.readSignRequest(data)
      try {
        return { sighash: bytesToHex(r.sighash), pcztHex: bytesToHex(r.pczt), sealed: r.sealed }
      } finally {
        r.free()
      }
    } catch (e) {
      // Only the category Rust wrote at the very START of the message is read (`[no-box] ...`). The rest
      // of the message can echo the wire and is never searched.
      const m = String(e instanceof Error ? e.message : e).match(/^\[(no-box|tampered|malformed|update|not-a-request)\] /)
      if (m && m[1] !== 'not-a-request') onReject?.(m[1] as RejectReason)
      return null
    }
  }
}

/** A plaintext (v1) signing request as the orchestrator's `net_send` writes it, for the lab and for
 *  tests. The browser never READS one but through `requestReader`; this only writes. Its `kind` is
 *  the registry's version 0 (`konclave_seal::formats::SIGN_REQUEST_V0`); a test reads it back
 *  through the WASM reader, so a drift in the string shows as "not a request" and fails there. */
export function plainRequestJson(sighash: string, spends: { index: number; alpha: string }[], pcztHex: string): string {
  return JSON.stringify({ kind: 'net-sign-request', sighash, spends, pczt_hex: pcztHex })
}

/** One aggregate signature the devices produced for a requested spend (128-hex). */
export type SigResp = { index: number; sig: string }

/** What the devices publish back: exactly one signature per requested spend. */
export type SignResponse = { kind: string; sigs: SigResp[] }

export { hexToBytes, bytesToHex } from './bytes'

/**
 * Build the response the helper's `SignResponse::into_sigs` consumes: one 128-hex signature per
 * spend, keyed by action index. Serialized with the snake_case `kind` the orchestrator expects.
 */
export function buildSignResponse(sigs: SigResp[]): string {
  return JSON.stringify({ kind: RESPONSE_KIND, sigs })
}
