// When a backup of a vault last passed a check on this device (#584), for #583 to read. A date and
// nothing else, kept in clear: the reminder must read it while the vault is locked. It is never sent
// anywhere, and removing the vault from the device removes it (VAULT_KEYS).
import type { BackupCheck, BackupProblem } from './backup-check'
import { vaultKey, type Kept } from './vault-local'

type Opened = Extract<BackupCheck, { opens: true }>

/** What a check that opened means, decided once. The screen says it first, and only 'passed' records
 *  a date, so the two cannot disagree. `secured`: this device holds the vault as Private, so its
 *  backup must carry the read secret. 'seat-only': the export of an Open vault never carries the
 *  viewing key (RECOVERY.md), so a new one could not pass either; it restores the seat, not the vault. */
export type BackupVerdict = 'passed' | 'other-vault' | 'not-on-device' | 'not-this-share' | 'make-new' | 'unlock-to-compare' | 'seat-only'

export function backupVerdict(c: Opened, secured: boolean): BackupVerdict {
  if (!c.thisVault) return c.onThisDevice ? 'other-vault' : 'not-on-device'
  if (c.share === 'different') return 'not-this-share'
  const seatOnly = !secured && !c.viewingKey
  if ((!seatOnly && (!c.viewingKey || c.scanFloor === undefined)) || c.oldDerivation || c.problems.length > 0
    || (secured && !c.readSecret)) return 'make-new'
  if (c.share !== 'same') return 'unlock-to-compare'
  return seatOnly ? 'seat-only' : 'passed'
}

/** A check that passed: the verdict is 'passed'. Only this records a date. */
export function backupPassed(c: BackupCheck, secured: boolean): boolean {
  return c.opens && backupVerdict(c, secured) === 'passed'
}

/** `kept` is taken before the check began: a vault removed meanwhile gets no date back (#1358).
 *  True only when the date was stored, so the screen never says it was kept when it was not. */
export function recordBackupChecked(vaultId: string, kept: Kept, at: number = Date.now()): boolean {
  if (!kept()) return false
  try { localStorage.setItem(vaultKey('checked', vaultId), String(at)); return true } catch { return false }
}

/** The time of the last check that passed, in ms, or undefined. */
export function backupCheckedAt(vaultId: string): number | undefined {
  try {
    const n = Number(localStorage.getItem(vaultKey('checked', vaultId)))
    return Number.isFinite(n) && n > 0 ? n : undefined
  } catch { return undefined }
}

// The sentence key for each problem code and each verdict, read by the dialog (screens/BackupCheck.tsx).
// Typed, so a problem code without a key here does not build; a test checks that each key has its sentence.
export const PROBLEM_KEY: Record<BackupProblem, string> = {
  'unfinished': 'bcheck.problem.unfinished',
  'roster-count': 'bcheck.problem.roster-count',
  'seat-outside-roster': 'bcheck.problem.seat-outside-roster',
  'viewing-key-not-this-vault': 'bcheck.problem.viewing-key-not-this-vault',
  'viewing-key-unchecked': 'bcheck.problem.viewing-key-unchecked',
  'scan-floor-above-creation': 'bcheck.problem.scan-floor-above-creation',
  'scan-floor-unchecked': 'bcheck.problem.scan-floor-unchecked',
  'people-left-out': 'bcheck.problem.people-left-out',
  'read-secret-different': 'bcheck.problem.read-secret-different',
}

export const VERDICT_KEY: Record<BackupVerdict, string> = {
  'passed': 'bcheck.good',
  'other-vault': 'bcheck.otherVault',
  'not-on-device': 'bcheck.notOnDevice',
  'not-this-share': 'bcheck.shareDifferent',
  'make-new': 'bcheck.makeNew',
  'unlock-to-compare': 'bcheck.shareNotUnlocked',
  'seat-only': 'bcheck.seatOnly',
}
