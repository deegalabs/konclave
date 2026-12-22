// In-memory session store for the DECRYPTED device share (redesign Fase 1, access model).
//
// The share lives encrypted at rest in IndexedDB (storage.ts). "Unlocking" a vault decrypts it
// once, for this session, and holds the plaintext here in memory only, keyed by vault id (the group
// key hex). The Dashboard/governance read public helper data and do not need it; the signing
// ceremony (/net) reads it from here instead of prompting for the passphrase again. Cleared on
// lock/remove; never written to disk (that is storage.ts's encrypted job).

import type { VaultLoaded } from './storage'
import { seatRefusalCode } from './seat-registration'
import { vaultLocalUnlocked, vaultLocalLocked } from './vault-local'

const unlocked = new Map<string, VaultLoaded>()

/** Record the freshly-decrypted share for `id` (the group key hex) for this session. */
export function setUnlockedShare(id: string, v: VaultLoaded): void {
  unlocked.set(id, v)
  // The one place S enters from a share: what this device keeps sealed for the vault opens (vault-local.ts).
  if (v.accessSecret) vaultLocalUnlocked(id, v.accessSecret)
}

/** Change what the session holds for `id`, only while it still holds it, and from what it holds at
 *  that moment. The one way a registration, a rename or the viewing key's arrival updates the session,
 *  since none of them opens a vault. Answers whether it changed anything. */
export function rewriteUnlockedShare(id: string, change: (v: VaultLoaded) => VaultLoaded): boolean {
  const now = unlocked.get(id)
  if (!now) return false
  unlocked.set(id, change(now))
  return true
}

/** The decrypted share for `id`, if it was unlocked this session; otherwise undefined. */
export function getUnlockedShare(id: string): VaultLoaded | undefined {
  return unlocked.get(id)
}

/** Is this vault unlocked on this device right now: is its share in this session? The one answer
 *  the signing panel, the background signer and the vault cards read (16/10). Two paths put a share
 *  here: the passphrase (`unlock.ts`) and the end of a creation, right after the member chose the
 *  passphrase (NetVault). A passkey does NOT: it opens the read key only, so a vault opened with a
 *  passkey can be read but not signed for until the passphrase is typed. Finishing a registration, a
 *  rename and the viewing key's arrival only rewrite a share already here (`rewriteUnlockedShare`). Removing the vault from this device takes it out, and
 *  so does a reload. `isVaultUnlocked` (api.ts) is another question, the navigation's and the local
 *  bridge's: did an unlock screen or a passkey run. Asking that one for signing is what left a member
 *  who had just created a vault on "Connecting" until a reload. */
export function unlockedHere(id: string): boolean {
  return unlocked.has(id)
}

/** Drop the in-memory share (on lock, remove, or switch away). */
export function clearUnlockedShare(id: string): void {
  unlocked.delete(id)
  if (!readSecretFor(id)) vaultLocalLocked(id)
}

// ---- the read secret, held on its own (#446 C) ----
//
// `S` gates the helper's private reads (#388). It normally arrives INSIDE the unlocked share, but a
// PRF unlock produces it WITHOUT the share: a touch gives you the vault's books, and moving money
// still asks for the passphrase. That separation is the whole point - reading a vault should not
// cost what spending does - so `S` needs somewhere to live that is not the share.
//
// In memory like everything here. The encrypted wrap on disk is what survives a reload; this is
// only what the current page has opened.

const readSecrets = new Map<string, Uint8Array>()

/** Record `S` for this session, obtained WITHOUT the share (a PRF unlock). */
export function setReadSecret(id: string, s: Uint8Array): void {
  readSecrets.set(id, s)
  vaultLocalUnlocked(id, s) // and the one place S enters without a share (a PRF unlock)
}

/**
 * `S` for `id`, from whichever source this session has: the unlocked share if the passphrase was
 * given, otherwise a standalone one from a PRF unlock.
 *
 * Every caller that needs the read token must use THIS and not reach into the share directly, or
 * a PRF-unlocked vault would read as locked - the same class of bug as #439, where two notions of
 * "unlocked" drifted and the guard checked the wrong one.
 */
export function readSecretFor(id: string): Uint8Array | undefined {
  return unlocked.get(id)?.accessSecret ?? readSecrets.get(id)
}

/** Drop both, on lock or removal. */
export function clearReadSecret(id: string): void {
  readSecrets.delete(id)
  if (!readSecretFor(id)) vaultLocalLocked(id)
}

/** What the coordinator refused this device on, for this session (its code). Read from the one store
 *  of refused seats (`seat-registration.ts`). */
export function deviceRefusal(id: string | null | undefined): string | undefined {
  return seatRefusalCode(id)
}
