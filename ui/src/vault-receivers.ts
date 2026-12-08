// The one writer of a protocol-3 vault's address and change receiver. The viewing key comes from the
// coordinator and is trusted for nothing: the derivation is checked against this device's own package,
// and what comes out is the only thing recorded. The check proves the key fits this device's package,
// not that it is the key the members hold: a first answer is taken on trust, and the viewing code is
// how members find out they were not given the same one.
import { deviceCommsKey } from './device-key'
import { getUfvk } from './helper'
import { decodeBundle, deviceGroupKey } from './signing'
import { OpenVaultError } from './signing-refusal'
import { receiversFingerprint } from './format'
import { listVaults, loadVault, recordReceiversRefused, recordVerifiedReceivers, replaceRefusedReceivers, type VaultLoaded } from './storage'
import { failureOf } from './storage-errors'
import { ensureWasm } from './wasm-ready'
import { addressText, ourReceiversFrom } from './approved-payment'
import { getUnlockedShare, setUnlockedShare } from './session'
import { checkViewingKey, uaIsExactly, uaReceiver, vaultReceivers } from './wasm-pkg/konclave_wasm.js'

export type ReceiversVerdict =
  | { state: 'verified'; address: string }
  | { state: 'refused' }
  /** No answer from the coordinator. This device signs nothing until there is one. */
  | { state: 'unavailable' }

type Derived = { external: string; internal: string; externalUa: string; internalUa: string }

const deviceOf = (share: VaultLoaded) => {
  const bundle = decodeBundle(share)
  return { bundle, device: deviceCommsKey(bundle.keyPackage) }
}

export async function adoptVaultReceivers(vaultId: string, share: VaultLoaded): Promise<ReceiversVerdict> {
  await ensureWasm()
  const { bundle, device } = deviceOf(share)
  const keys = await getUfvk(vaultId, device)
  if (!keys) return { state: 'unavailable' }
  let derived: Derived
  try {
    derived = JSON.parse(vaultReceivers(keys.ufvk, bundle.pubkeys))
  } catch {
    await recordReceiversRefused(vaultId, '')
    return { state: 'refused' }
  }
  const fingerprint = await receiversFingerprint(vaultId, derived.external, derived.internal)
  const rec = (await listVaults()).find((v) => v.id === vaultId)
  const address = addressText(rec?.address)
  const change = addressText(rec?.changeReceiver)
  if ((address && !uaIsExactly(address, derived.external)) || (change && !uaIsExactly(change, derived.internal))) {
    await recordReceiversRefused(vaultId, fingerprint)
    return { state: 'refused' }
  }
  const kept = address || derived.externalUa
  const written = await recordVerifiedReceivers(vaultId, kept, change || derived.internalUa, fingerprint, { address, change }, keys.birthday)
  if (written === false) return { state: 'unavailable' }
  return { state: 'verified', address: kept }
}

export type RepairVerdict = ReceiversVerdict | { state: 'notConfirmed' } | { state: 'wrongPassphrase' } | { state: 'wrongSeat' } | { state: 'damaged' } | { state: 'unreadable' }

// As the alphabet reads it: spacing, and the letters it maps onto its digits, do not change a code.
const code = (text: string) => text.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0')

/**
 * A device that pinned a viewing key the vault does not answer with has no way back by itself: nothing
 * can tell which key is true, so no answer may clear it. Only its member may, after agreeing a code with
 * the others out of band: the passphrase, and that code typed. Only the key with that code is taken, and
 * nothing changes until it has passed for this device's own package.
 */
export async function repairVaultReceivers(vaultId: string, passphrase: string, typed: string): Promise<RepairVerdict> {
  const rec = (await listVaults()).find((v) => v.id === vaultId)
  if (rec?.receiversState !== 'refused') return { state: 'notConfirmed' }
  let share: VaultLoaded
  try {
    share = await loadVault(vaultId, passphrase)
  } catch (e) {
    // Read once, as the unlock reads it: a share that is not this seat's (#965), or a record this app
    // never wrote (#1084), is not fixed by retyping the passphrase.
    const f = failureOf(e)
    if (f.notThisSeat) return { state: 'wrongSeat' }
    if (f.damaged) return { state: 'damaged' }
    return { state: 'wrongPassphrase' }
  }
  await ensureWasm()
  let opened: ReturnType<typeof deviceOf>
  try {
    opened = deviceOf(share)
  } catch {
    return { state: 'unreadable' }
  }
  const { bundle, device } = opened
  const keys = await getUfvk(vaultId, device)
  if (!keys) return { state: 'unavailable' }
  let derived: Derived
  try {
    derived = JSON.parse(vaultReceivers(keys.ufvk, bundle.pubkeys))
  } catch {
    return { state: 'refused' }
  }
  const fingerprint = await receiversFingerprint(vaultId, derived.external, derived.internal)
  if (code(typed) !== code(fingerprint)) return { state: 'notConfirmed' }
  const swapped = await replaceRefusedReceivers(vaultId, derived.externalUa, derived.internalUa, fingerprint)
  return swapped ? { state: 'verified', address: derived.externalUa } : { state: 'notConfirmed' }
}

/**
 * The viewing key for a backup, by the one rule the payment uses (`keyFits`): a key goes only when
 * the reading accepts it for this device's group key and the receivers the record holds, for every
 * protocol, or a backup reported complete would carry another vault's key. The key this device sealed
 * comes first, then the one served. The scan floor never rises above what this device recorded.
 *
 * An older vault whose record holds no receivers has no receivers to check a key against: it carries
 * only the key this device sealed, and only when its `ak` is this vault's group key, never one served at this
 * click. A protocol-3 record holds them only once its receivers are verified, so one not yet verified
 * (refused, or restored and not yet adopted) carries none until they are. A recorded address that
 * does not decode carries none either.
 */
export async function checkedViewingKey(vaultId: string, share: VaultLoaded): Promise<Awaited<ReturnType<typeof getUfvk>>> {
  await ensureWasm()
  let opened: ReturnType<typeof deviceOf>
  try {
    opened = deviceOf(share)
  } catch {
    return null
  }
  const { bundle, device } = opened
  const keys = await getUfvk(vaultId, device)
  const rec = (await listVaults()).find((v) => v.id === vaultId)
  let receivers: ReturnType<typeof ourReceiversFrom>
  try {
    receivers = ourReceiversFrom(rec, uaReceiver)
  } catch {
    return null // a recorded address that does not decode: the backup goes without a key, and says so
  }
  const floor = share.birthday
  if (!receivers) {
    if ((rec?.cp ?? 0) >= 3 || !share.ufvk) return null
    // Nothing to check the receivers against: at least the key must be this vault's (its `ak` is
    // this package's group key), or another vault's key could ride in a backup called complete.
    try {
      vaultReceivers(share.ufvk, bundle.pubkeys)
    } catch {
      return null
    }
    return { ufvk: share.ufvk, birthday: floor }
  }
  const served = keys?.ufvk && keyFits(keys.ufvk, bundle, receivers) ? keys : null
  const lower = (a?: number, b?: number) => (a === undefined ? b : b === undefined ? a : Math.min(a, b))
  if (share.ufvk && keyFits(share.ufvk, bundle, receivers)) return { ufvk: share.ufvk, birthday: lower(floor, served?.birthday) }
  return served ? { ...served, birthday: lower(floor, served.birthday) } : null
}

/** The reading's own check of a viewing key (`checkViewingKey`, konclave-wasm `checked_fvk`): its
 *  `ak` is this device's group key and it derives the receivers this device recorded. The one fit
 *  rule, asked by the payment and by the backup. */
function keyFits(ufvk: string, bundle: ReturnType<typeof deviceOf>['bundle'], receivers: ReturnType<typeof ourReceiversFrom>): boolean {
  try {
    checkViewingKey(ufvk, deviceGroupKey(bundle), receivers)
    return true
  } catch {
    return false
  }
}

/**
 * The vault's viewing key, for the device's own check of what a payment's spends are worth: the one
 * place a device gets it. The copy this device holds (sealed at rest, open in the session) comes
 * first; otherwise it asks the vault for it (`getUfvk`, the same gated read the receivers use) and
 * keeps what fits in the SESSION, in memory, for the next payment. It is never logged and never
 * written to disk from here.
 *
 * "Fits" is the reading's own rule, not a copy of it: `checkViewingKey` is the check `readForSigning`
 * makes of the key it is given (the key's `ak` is this device's group key, and it derives the
 * receivers this device recorded). A key that does not fit is never kept and never taken as the
 * answer of a later payment; one the vault served is passed on as it came, uncached, so the reading
 * refuses it in its own words. A held key that does not fit is not used: the device asks again.
 *
 * `null` when there is no key to give: no answer from the vault, or a package that cannot be read.
 * A vault with no read key never serves one: that is `OpenVaultError`, not a reason to try again.
 */
export async function vaultViewingKey(vaultId: string, share: VaultLoaded): Promise<string | null> {
  await ensureWasm()
  let opened: ReturnType<typeof deviceOf>
  try {
    opened = deviceOf(share)
  } catch {
    return null
  }
  const { bundle, device } = opened
  const rec = (await listVaults()).find((v) => v.id === vaultId)
  const receivers = ourReceiversFrom(rec, uaReceiver)
  const fits = (ufvk: string) => keyFits(ufvk, bundle, receivers)
  const held = getUnlockedShare(vaultId)?.ufvk ?? share.ufvk
  if (held && fits(held)) return held
  const keys = await getUfvk(vaultId, device)
  if (!keys) {
    if (rec && !rec.secured) throw new OpenVaultError()
    return null
  }
  if (!fits(keys.ufvk)) return keys.ufvk
  const session = getUnlockedShare(vaultId)
  if (session) setUnlockedShare(vaultId, { ...session, ufvk: keys.ufvk })
  return keys.ufvk
}
