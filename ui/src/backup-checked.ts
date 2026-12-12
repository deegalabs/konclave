// When a backup of a vault last passed a check on this device (#584), for #583 to read. A date and
// nothing else, kept in clear: the reminder must read it while the vault is locked. It is never sent
// anywhere, and removing the vault from the device removes it (VAULT_KEYS).
import type { BackupCheck } from './backup-check'
import { vaultKey } from './vault-local'

/** A check that passed: the file opens, is the vault shown, carries what a restore needs, holds the
 *  share this device holds, and has nothing to fix. Only this records a date. */
export function backupPassed(c: BackupCheck): boolean {
  return c.opens && c.thisVault && c.share === 'same' && c.viewingKey && c.scanFloor !== undefined
    && !c.oldDerivation && c.problems.length === 0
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
