// The format version of what this browser keeps, asked of the registry (#1205).
//
// Three things kept on this device carry a version: the envelope of a protected vault's sealed lists
// (`vault-local.ts`), the vault record in IndexedDB (`storage.ts`) and the passkey wrap
// (`prf-store.ts`). Which versions this build opens, and which one it writes, is decided by the
// registry in konclave-seal (#642), asked through the WASM: this file keeps no table of its own, and a
// test holds the three readers to it. A value written by a newer build answers 'newer', and its reader
// says "update Konclave" before decrypting anything, never "wrong passphrase", "damaged" or "absent".
import { ensureWasm } from './wasm-ready'
import { formatProduces, formatSupport } from './wasm-pkg/konclave_wasm.js'

export type LocalFamily = 'local-store' | 'vault-record' | 'prf-wrap'
export type LocalSupport = 'open' | 'newer' | 'unknown'

/** Whether this build opens version `v` of `family`. A missing `v` is version 1: the record and the wrap
 *  were written without one before they carried a version (the registry's note for both families). */
export async function localSupport(family: LocalFamily, v: unknown): Promise<LocalSupport> {
  return (await localChecker(family))(v)
}

/** The same answer as a synchronous function, for a caller that cannot await at the moment it asks
 *  (inside an IndexedDB transaction). Loading the WASM is part of getting it, so no caller can ask
 *  the registry before it is loaded: the tests load it for every file, and would not notice (#483). */
export async function localChecker(family: LocalFamily): Promise<(v: unknown) => LocalSupport> {
  await ensureWasm()
  return (v) => check(family, v)
}

/** The answer when the WASM is already loaded, `null` when it is not yet. For a synchronous caller
 *  that has a fallback of its own (whether to show the passkey button while a screen first renders). */
export function localSupportIfLoaded(family: LocalFamily, v: unknown): LocalSupport | null {
  try { return check(family, v) } catch { return null }
}

function check(family: LocalFamily, v: unknown): LocalSupport {
  const s = formatSupport(family, v === undefined ? 1 : v)
  return s === 'open' || s === 'newer' ? s : 'unknown'
}

/** The version a writer of `family` stamps today: the newest the registry says this build produces. */
export async function localVersion(family: LocalFamily): Promise<number> {
  await ensureWasm()
  const produced = [...formatProduces(family)]
  if (!produced.length) throw new Error(`this build writes no version of ${family}`)
  return Math.max(...produced)
}
