// Opening a vault's share on THIS device - the one implementation of it.
//
// It lived only inside the picker's `doUnlock`, so the in-place lock overlay (#467) would have been
// a second copy of the same six lines. That is the shape this repo keeps paying for: one rule, two
// implementations, and only one of them updated. The picker and the overlay both call this.
//
// Deliberately NOT included: where to go afterwards. The picker navigates, the overlay dismisses
// itself, and a shared function that also routed would force one of them to lie.

import { unlockVault, markVaultUnlocked } from './api'
import { importVault, type VaultExport, type VaultLoaded, type VaultPublic } from './storage'
import { loadVault } from './storage'
import { StorageError, failureOf, isWrongPassphrase } from './storage-errors'
// Re-exported: the screens read both from here; they live beside StorageError so vault-receivers.ts,
// which unlock.ts imports, can read a failure the same way without an import cycle.
export { failureOf, isWrongPassphrase }
import { setUnlockedShare, getUnlockedShare } from './session'
import { whileKept } from './vault-local'
import { noteSeatRefused, noteSeatRegistered } from './seat-registration'
import { registerThisDevice } from './device-registration'
import { adoptVaultReceivers, type ReceiversVerdict } from './vault-receivers'
import { listVaults } from './storage'
import { mayContribute } from './approved-payment'

/** Where a vault lives, and therefore how its unlock works. Mirrors the picker's `Src`. */
export type VaultSrc = 'net' | 'local'

/**
 * `wrong` separates a bad passphrase from a failure that is not the member's fault. Telling someone
 * their passphrase is wrong when the bridge is down sends them hunting for a mistake they did not
 * make, and on a vault whose passphrase is the only key to a share, that is a cruel thing to get
 * backwards.
 */
/** `damaged`: the saved record names something this app never writes (#1075, #1084), so neither
 *  retyping nor retrying opens it; the member is told the record is damaged, as a backup is. */
export type UnlockResult = { ok: true } | { ok: false; wrong: boolean; notThisSeat?: boolean; damaged?: boolean; removed?: boolean }

/** The side of the app `unlockWith` touches, named so a test can drive it without a browser - the
 *  same shape `prf-wrap.ts` uses for `Authenticator`, and for the same reason. */
export interface UnlockDeps {
  loadVault: typeof loadVault
  setUnlockedShare: typeof setUnlockedShare
  markVaultUnlocked: typeof markVaultUnlocked
  unlockVault: typeof unlockVault
  registerThisDevice: typeof registerThisDevice
  adoptVaultReceivers: typeof adoptVaultReceivers
}


/** The sentence a screen shows when a vault did not open: the one decision. On a local vault the
 *  fallback names the bridge; on a device vault nothing is offline, so it must not say so. */
export function openFailKey(wrong: boolean, src: VaultSrc = 'net', notThisSeat = false, damaged = false, removed = false): string {
  if (removed) return 'vaults.openRemoved'
  if (notThisSeat) return 'vaults.openWrongSeat'
  if (damaged) return 'vaults.openDamaged'
  return wrong ? 'vaults.unlockWrong' : src === 'net' ? 'vaults.openFailed' : 'vaults.unlockFail'
}

/** The sentence for a failed `UnlockResult`, read whole: a screen that passed `r.wrong` alone dropped
 *  `notThisSeat` and told the member to retry a passphrase that may be right (#965). Screens holding a
 *  result call this, and a caught error goes through `failureOf` first; `openFailKey` is this function's own step. */
export function unlockFailKey(r: Extract<UnlockResult, { ok: false }>, src: VaultSrc = 'net'): string {
  return openFailKey(r.wrong, src, r.notThisSeat === true, r.damaged === true, r.removed === true)
}

/**
 * Decrypt this device's material for `id` and put it in the session.
 *
 * For a browser-native (`net`) vault that material is the share, and `readSecretFor` reads `S` out
 * of it - so this one call is what makes the helper's private reads authenticate. Anything that
 * skipped `setUnlockedShare` would look unlocked and 401 on every read.
 */
export async function unlockWith(
  deps: UnlockDeps,
  id: string,
  src: VaultSrc,
  pass: string,
): Promise<UnlockResult> {
  if (!pass) return { ok: false, wrong: true }
  try {
    if (src === 'net') {
      const here = whileKept(id)
      const share = await deps.loadVault(id, pass)
      if (!here()) return { ok: false, wrong: false, removed: true }
      deps.setUnlockedShare(id, share)
      deps.markVaultUnlocked(id)
      // The seat's write key registers HERE, and nowhere else. This is the one moment the device
      // provably holds its share, which is exactly the claim the registration makes. It used to
      // ride inside the background signer, which only runs while a proposal is OPEN - a deadlock,
      // since acting on a proposal is what the key is for.
      //
      // Not awaited: unlocking must not wait on the network, and the member can already read and
      // sign locally.
      //
      // The `.catch` is not redundant with the try/catch inside `registerThisDevice`. A bare `void`
      // on a promise lets a rejection escape as an UNHANDLED one - a console error in a browser, a
      // failed run under vitest - and the caller must not depend on the callee's internals to stay
      // that way. This exact line shipped without it and CI caught the escape; the local run
      // reported "634 passed" alongside "1 error", and the grep that checked it did not include
      // the second line.
      void afterShareOpens(deps, id, share).catch((error) => {
        console.error('[konclave] this device could not register its seat', { id: id.slice(0, 8), error })
      })
      return { ok: true }
    }
    const r = await deps.unlockVault(id, pass)
    if (r.ok) {
      deps.markVaultUnlocked(id)
      return { ok: true }
    }
    // The bridge already told us WHICH kind of failure this is. Passing its answer through, rather
    // than collapsing every failure to "wrong passphrase", is the whole point of the flag.
    return { ok: false, wrong: !!r.wrong }
  } catch (e) {
    console.error('[konclave] this vault did not open', { id: id.slice(0, 8), kind: e instanceof StorageError ? e.code : (e as Error)?.name })
    // Only the seal refusing to open is the passphrase. Storage missing, a quota, a corrupt field
    // are not something retyping fixes, and saying "wrong passphrase" for them sends the member
    // down the wrong road.
    // The saved share is not this seat's (#965): its own sentence, not "wrong passphrase" and not a
    // generic failure, since neither retyping nor retrying helps.
    return failureOf(e)
  }
}

const REAL: UnlockDeps = { loadVault, setUnlockedShare, markVaultUnlocked, unlockVault, registerThisDevice, adoptVaultReceivers }

/** What `afterShareOpens` learned: the registration's outcome (also in the store) and, when it ran, the
 *  address check's verdict (`failed` when the check threw). */
export type AfterShare = {
  registered: boolean | { refused: string }
  receivers?: ReceiversVerdict['state'] | 'failed'
}

/** What follows the moment this device holds its share for `id`: the seat's registration, then, on a
 *  protocol-3 vault, the check of its own address. ONE sequence, run by the unlock and by "Try again"
 *  (#588), so a retry that lands leaves the device where an unlock would, not registered but still
 *  without its receivers. Both outcomes are returned (#1236): a registration that landed is not yet a
 *  device that can take part. */
export async function afterShareOpens(
  deps: Pick<UnlockDeps, 'registerThisDevice' | 'adoptVaultReceivers'>,
  id: string,
  share: VaultLoaded,
): Promise<AfterShare> {
  const r = await deps.registerThisDevice(id, share)
  if (typeof r === 'object' && r && 'refused' in r) noteSeatRefused(id, 'registration.seatRefused', r.refused)
  else if (r === true) noteSeatRegistered(id)
  // A protocol-3 device checks its address on every unlock, and a restored one for the first time.
  // Never on a creation that has not finished or was stopped: only its registration finishes it.
  if ((share.cp ?? 0) >= 3 && !share.pending && !share.abandoned) {
    try {
      const verdict = await deps.adoptVaultReceivers(id, share)
      return { registered: r, receivers: verdict?.state ?? 'failed' }
    } catch (error) {
      console.error('[konclave] this device could not check its address', { id: id.slice(0, 8), error })
      return { registered: r, receivers: 'failed' }
    }
  }
  return { registered: r }
}

/** A press on "Try again": the registration's outcome, `locked` when this session holds no share,
 *  and, when the seat registered but this device still cannot take part, why: its address is not
 *  checked yet (`addressUnchecked`, worth another press) or the check refused it (`addressRefused`). */
export type RetryOutcome = boolean | { refused: string } | 'locked' | 'addressUnchecked' | 'addressRefused'

/** "Try again" on the seat notice (#588): the same sequence as the unlock, from the share this session
 *  already holds. `locked` when it holds none (a passkey unlock opens the books, not the share). */
export async function retrySeatRegistration(id: string): Promise<RetryOutcome> {
  const share = getUnlockedShare(id)
  if (!share) return 'locked'
  const { registered, receivers } = await afterShareOpens(REAL, id, share)
  if (registered !== true || receivers === undefined || receivers === 'verified') return registered
  if (receivers === 'refused') return 'addressRefused'
  // No answer from the check, or it failed: whether this device can take part is what its record says,
  // read by the one predicate the signer uses. A record that cannot be read is not a yes.
  const rec = await listVaults().then((l) => l.find((v) => v.id === id), () => undefined)
  return mayContribute(rec, undefined) ? true : 'addressUnchecked'
}

/** `unlockWith` against the real storage/session/bridge. What the app calls. */
export function unlockOnDevice(id: string, src: VaultSrc, pass: string): Promise<UnlockResult> {
  return unlockWith(REAL, id, src, pass)
}

/**
 * Import an exported vault and leave it USABLE, which is one step, not two.
 *
 * The member has just proved possession of the passphrase - the export could not have decrypted
 * without it - so asking for it again a second later is not caution, it is a bug with manners. And
 * until they gave it, the imported seat was inert: the signer needs the share and every private
 * read needs `S`, and both live only in the session.
 *
 * This exists as ONE function, and a test holds `importVault` to this file, because the first
 * attempt at fixing it left the two calls side by side in the screen and guarded them with a scan
 * that the screen satisfied by ALREADY calling `unlockOnDevice` somewhere else entirely. An
 * omission cannot be guarded reliably; a uniqueness rule can. So the pairing is made structural
 * rather than asserted.
 */
export async function importAndUnlock(bundle: VaultExport, passphrase: string): Promise<VaultPublic & { unlock: UnlockResult }> {
  const meta = await importVault(bundle, passphrase)
  // The opening is returned, not dropped: a vault written but left locked is said by the screen.
  const unlock = await unlockOnDevice(meta.id, 'net', passphrase)
  return { ...meta, unlock }
}
