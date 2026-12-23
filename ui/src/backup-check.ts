// Check a backup file on this device without importing it (#584). It opens the file with the same
// reading an import makes (`decodeVaultExport`), says what the file is and whether it would restore
// this seat, and writes nothing: no record, no session, no storage of any kind.
//
// It returns facts, not text; the screen that asks (Settings) words them. The share is compared with
// the copy unlocked in this session, never with the one sealed on disk, so a vault that is not
// unlocked here answers everything but that comparison.

import { decodeVaultExport, floorVerdict, listVaults } from './storage'
import { StorageError, type StorageErrorCode } from './storage-errors'
import { getUnlockedShare, readSecretFor } from './session'
import { viewingKeyFit } from './vault-receivers'

/** What this device holds that a check compares with. Injected so the check reads nothing else. */
export interface BackupHere {
  /** The ids of the vaults saved on this device. */
  vaultIds: () => Promise<string[]>
  /** This session's unlocked share of a vault (the device bundle), if it is unlocked. */
  unlockedShare: (id: string) => Uint8Array | undefined
  /** This device's read secret of a vault (#388), if it holds one in this session. */
  readSecret: (id: string) => Uint8Array | undefined
}

/** A disagreement inside a file that opened, the ones the offline script also reports. */
export type BackupProblem =
  | 'unfinished' // the vault's creation had not finished on the device that made it
  | 'roster-count' // the share's member count is not the roster's
  | 'seat-outside-roster' // the share's seat is not one of the roster's
  // The viewing key and the scan floor, read by the rules the backup builder applies, so the check
  // and the builder cannot disagree about a file:
  | 'viewing-key-not-this-vault' // the key does not fit the share and the receivers in the file (`viewingKeyFit`)
  | 'viewing-key-unchecked' // a key with no receiver beside it to check it against
  | 'scan-floor-above-creation' // a floor above the vault's own creation: a restore would miss its notes (`floorVerdict`)
  | 'scan-floor-unchecked' // no usable creation time to bound the floor by
  // The people book, read by the rule an import applies:
  | 'people-left-out' // the exporting device could not open its people book, and the file carries no list
  // The read secret, compared here so it never leaves the check (#1321):
  | 'read-secret-different' // the file's read secret is not the one this device holds

export type BackupShare = 'same' | 'different' | 'not-unlocked' | 'not-on-device'

export type BackupCheck =
  | { opens: false; refusal: StorageErrorCode }
  | {
      opens: true
      /** The file's format: a v1 file carries no viewing key, scan floor or receivers. */
      version: 1 | 2
      vaultId: string
      /** It is the vault selected on this device. */
      thisVault: boolean
      onThisDevice: boolean
      seat?: number
      threshold?: number
      total?: number
      members: number
      viewingKey: boolean
      scanFloor?: number
      /** The vault's read secret (#388), which a Private vault's backup carries. */
      readSecret: boolean
      /** Sealed at the older key-derivation count: a new backup is stronger. */
      oldDerivation: boolean
      share: BackupShare
      problems: BackupProblem[]
    }

const deviceHere: BackupHere = {
  vaultIds: async () => (await listVaults()).map((v) => v.id),
  unlockedShare: (id) => getUnlockedShare(id)?.sealedShare,
  readSecret: (id) => readSecretFor(id),
}

/** Whether two secrets are equal, in time that does not depend on where they differ. */
function sameSecret(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

interface ShareFacts { kp?: unknown; seat?: unknown; t?: unknown; n?: unknown }

function factsOf(bundle: Uint8Array | undefined): ShareFacts | undefined {
  if (!bundle) return undefined
  try {
    return JSON.parse(new TextDecoder().decode(bundle)) as ShareFacts
  } catch {
    return undefined
  }
}

const whole = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n)
const positive = (n: unknown): n is number => whole(n) && n > 0

/**
 * Open `raw` with `passphrase` and say what it is. `shownVaultId` is the vault the member is
 * looking at (Settings), or undefined. A file that does not open answers why, by the same codes an
 * import refuses with.
 */
export async function checkBackup(
  raw: string,
  passphrase: string,
  shownVaultId: string | undefined,
  here: BackupHere = deviceHere,
): Promise<BackupCheck> {
  let d
  try {
    d = await decodeVaultExport(raw, passphrase)
  } catch (e) {
    if (e instanceof StorageError) return { opens: false, refusal: e.code }
    throw e
  }
  const facts = factsOf(d.share) ?? {}
  const onThisDevice = (await here.vaultIds()).includes(d.id)
  const held = onThisDevice ? here.unlockedShare(d.id) : undefined
  const share: BackupShare = !onThisDevice
    ? 'not-on-device'
    : !held
      ? 'not-unlocked'
      : factsOf(held)?.kp === facts.kp ? 'same' : 'different'

  const problems: BackupProblem[] = []
  if (d.pending) problems.push('unfinished')
  if (whole(facts.n) && d.roster.length && facts.n !== d.roster.length) problems.push('roster-count')
  if (whole(facts.seat) && d.roster.length && !(facts.seat >= 1 && facts.seat <= d.roster.length)) {
    problems.push('seat-outside-roster')
  }
  if (d.ufvk) {
    const fit = viewingKeyFit(d.ufvk, d)
    if (fit === 'no-fit') problems.push('viewing-key-not-this-vault')
    if (fit === 'unchecked') problems.push('viewing-key-unchecked')
  }
  // The import's own condition for a book it may not restore (`importVault`): a set-aside copy and no list.
  if (d.peopleUnreadable && !(Array.isArray(d.beneficiaries) && d.beneficiaries.length > 0)) problems.push('people-left-out')
  // Only when both are there: a file without it is judged by the verdict (a Private vault's backup must
  // carry it), and a device that holds none in this session has nothing to compare with.
  const heldSecret = onThisDevice ? here.readSecret(d.id) : undefined
  if (heldSecret && d.accessSecret && !sameSecret(heldSecret, d.accessSecret)) problems.push('read-secret-different')
  if (d.birthday !== undefined) {
    const floor = floorVerdict(d.birthday, d.createdAt)
    if (floor === 'above') problems.push('scan-floor-above-creation')
    if (floor === 'unchecked') problems.push('scan-floor-unchecked')
  }

  return {
    opens: true,
    version: d.version,
    vaultId: d.id,
    thisVault: shownVaultId !== undefined && shownVaultId === d.id,
    onThisDevice,
    ...(whole(facts.seat) ? { seat: facts.seat } : {}),
    ...(positive(facts.t) ? { threshold: facts.t } : {}),
    ...(positive(facts.n) ? { total: facts.n } : {}),
    members: d.roster.length,
    viewingKey: !!d.ufvk,
    ...(d.birthday !== undefined ? { scanFloor: d.birthday } : {}),
    readSecret: !!d.accessSecret,
    oldDerivation: d.belowCurrentCount,
    share,
    problems,
  }
}
