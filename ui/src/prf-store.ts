// Where a device keeps its PRF wrap (#446 C).
//
// Deliberately NOT in the vault record. The record is what `exportVault` serialises, and this wrap
// is the one thing in the product that must never travel: it is bound to an authenticator on THIS
// machine, and a copy on another device is at best useless and at worst a wrap that looks like a
// way in and is not. Keeping it in a separate place makes that structural rather than a rule
// someone has to remember when they touch the export.
//
// `localStorage` and not IndexedDB because it must survive the reload that this whole feature
// exists for, and because there is nothing secret in it: the blob is AES-GCM under a key only the
// authenticator can produce. Losing it costs a member one passphrase entry.

import type { PrfWrap } from './prf-wrap'
import { vaultKey } from './vault-local'
import { localSupport, localSupportReady, localVersion, type LocalSupport } from './local-formats'

export const prfKey = (vaultId: string) => vaultKey('prf', vaultId)
const KEY = prfKey

/** What is stored for `vaultId`, parsed, when it is a JSON object; otherwise undefined. Never throws:
 *  storage can be unavailable. */
function stored(vaultId: string): Record<string, unknown> | undefined {
  try {
    const raw = localStorage.getItem(KEY(vaultId))
    const o = raw ? (JSON.parse(raw) as unknown) : undefined
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/** Whether to offer the shortcut: something is stored for this vault. Synchronous, for a screen's
 *  render. A wrap written by a newer build counts, so the button is there and pressing it tells the
 *  member to update, rather than the shortcut vanishing without a word. */
export function hasPrfWrap(vaultId: string): boolean {
  const o = stored(vaultId)
  if (!o) return false
  // The same answer readPrfWrap gives, without awaiting: the registry when the WASM is already loaded
  // (it is, once any vault has been read), the four fields otherwise.
  let support: LocalSupport | null = null
  try { support = localSupportReady('prf-wrap', o.v) } catch { /* WASM not loaded yet */ }
  if (support === 'newer') return true
  if (support === 'unknown') return false
  return hasFields(o)
}

const hasFields = (o: Record<string, unknown>): o is Record<'credentialId' | 'salt' | 'iv' | 'cipher', string> =>
  ['credentialId', 'salt', 'iv', 'cipher'].every((f) => typeof o[f] === 'string' && o[f])

export type PrfWrapRead = { s: 'ok'; wrap: PrfWrap } | { s: 'absent' } | { s: 'newer' }

/** The wrap this device stored for `vaultId`. Its version is asked of the registry (#1205) before its
 *  fields: a newer build's wrap is `newer` whatever shape it has, never `absent`. */
export async function readPrfWrap(vaultId: string): Promise<PrfWrapRead> {
  const o = stored(vaultId)
  if (!o) return { s: 'absent' }
  const support = await localSupport('prf-wrap', o.v)
  if (support === 'newer') return { s: 'newer' }
  if (support !== 'open') return { s: 'absent' }
  if (!hasFields(o)) return { s: 'absent' }
  const { credentialId, salt, iv, cipher } = o
  return { s: 'ok', wrap: { credentialId, salt, iv, cipher } }
}

/** Store it. Best-effort: a failure means the member types their passphrase next time, nothing more. */
export async function savePrfWrap(vaultId: string, wrap: PrfWrap): Promise<void> {
  try {
    // The four wrap fields by name, not the object as handed in: `enrolPrf` returns more than the
    // wrap (its `backupEligible`), and what lands in storage is decided here, not by the caller.
    const { credentialId, salt, iv, cipher } = wrap
    const v = await localVersion('prf-wrap')
    localStorage.setItem(KEY(vaultId), JSON.stringify({ v, credentialId, salt, iv, cipher }))
  } catch {
    /* private mode, quota, storage blocked - all the same answer: no shortcut, no harm */
  }
}

/** Forget it. Called when the member turns the shortcut off, and whenever the vault is removed
 *  from this device - a wrap outliving its vault is litter that can only confuse. */
export function clearPrfWrap(vaultId: string): void {
  try {
    localStorage.removeItem(KEY(vaultId))
  } catch {
    /* nothing to do and nothing at stake */
  }
}
