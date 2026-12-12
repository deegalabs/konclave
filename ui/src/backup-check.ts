// Check a backup file on this device without importing it (#584). It opens the file with the same
// reading an import makes (`decodeVaultExport`), says what the file is and whether it would restore
// this seat, and writes nothing: no record, no session, no storage of any kind.
//
// It returns facts, not text; the screen that asks (Settings) words them. The share is compared with
// the copy unlocked in this session, never with the one sealed on disk, so a vault that is not
// unlocked here answers everything but that comparison.

import { decodeVaultExport, listVaults } from './storage'
import { StorageError, type StorageErrorCode } from './storage-errors'
import { getUnlockedShare } from './session'

/** What this device holds that a check compares with. Injected so the check reads nothing else. */
export interface BackupHere {
  /** The ids of the vaults saved on this device. */
  vaultIds: () => Promise<string[]>
  /** This session's unlocked share of a vault (the device bundle), if it is unlocked. */
  unlockedShare: (id: string) => Uint8Array | undefined
}

/** A disagreement inside a file that opened, the ones the offline script also reports. */
export type BackupProblem =
  | 'unfinished' // the vault's creation had not finished on the device that made it
  | 'roster-count' // the share's member count is not the roster's
  | 'seat-outside-roster' // the share's seat is not one of the roster's

export type BackupShare = 'same' | 'different' | 'not-unlocked' | 'not-on-device'

export type BackupCheck =
  | { opens: false; refusal: StorageErrorCode }
  | {
      opens: true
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

/**
 * Open `raw` with `passphrase` and say what it is. `selectedVaultId` is the vault the member is
 * looking at (Settings), or undefined. A file that does not open answers why, by the same codes an
 * import refuses with.
 */
export async function checkBackup(
  raw: string,
  passphrase: string,
  selectedVaultId: string | undefined,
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

  return {
    opens: true,
    vaultId: d.id,
    thisVault: selectedVaultId !== undefined && selectedVaultId === d.id,
    onThisDevice,
    ...(whole(facts.seat) ? { seat: facts.seat } : {}),
    ...(whole(facts.t) ? { threshold: facts.t } : {}),
    ...(whole(facts.n) ? { total: facts.n } : {}),
    members: d.roster.length,
    viewingKey: !!d.ufvk,
    ...(d.birthday !== undefined ? { scanFloor: d.birthday } : {}),
    readSecret: !!d.accessSecret,
    oldDerivation: d.belowCurrentCount,
    share,
    problems,
  }
}
