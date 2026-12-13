// When a backup of a vault last passed a check on this device (#584), for #583 to read. A date and
// nothing else, kept in clear: the reminder must read it while the vault is locked. It is never sent
// anywhere, and removing the vault from the device removes it (VAULT_KEYS).
import type { BackupCheck } from './backup-check'
import { vaultKey } from './vault-local'

type Opened = Extract<BackupCheck, { opens: true }>

/** What a check that opened means, decided once. The screen says it first, and only 'passed' records
 *  a date, so the two cannot disagree. `secured`: this device holds the vault as Private, so its
 *  backup must carry the read secret. */
export type BackupVerdict = 'passed' | 'other-vault' | 'not-on-device' | 'not-this-share' | 'make-new' | 'unlock-to-compare'

export function backupVerdict(c: Opened, secured: boolean): BackupVerdict {
  if (!c.thisVault) return c.onThisDevice ? 'other-vault' : 'not-on-device'
  if (c.share === 'different') return 'not-this-share'
  if (!c.viewingKey || c.scanFloor === undefined || c.oldDerivation || c.problems.length > 0
    || (secured && !c.readSecret)) return 'make-new'
  return c.share === 'same' ? 'passed' : 'unlock-to-compare'
}

/** A check that passed: the verdict is 'passed'. Only this records a date. */
export function backupPassed(c: BackupCheck, secured: boolean): boolean {
  return c.opens && backupVerdict(c, secured) === 'passed'
}

export function recordBackupChecked(vaultId: string, at: number = Date.now()): void {
  try { localStorage.setItem(vaultKey('checked', vaultId), String(at)) } catch { /* storage unavailable */ }
}

/** The time of the last check that passed, in ms, or undefined. */
export function backupCheckedAt(vaultId: string): number | undefined {
  try {
    const n = Number(localStorage.getItem(vaultKey('checked', vaultId)))
    return Number.isFinite(n) && n > 0 ? n : undefined
  } catch { return undefined }
}
