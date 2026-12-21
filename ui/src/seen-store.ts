// What "What changed" last showed for a vault (#151, #125): the proposals' states by id when the
// member last marked them as seen on this device. One module for the key, so the screen that writes
// it and the removal that clears it (`clearVaultTraces`) cannot name it differently.
import type { Snapshot } from './since-last'
import { vaultKey, type Kept } from './vault-local'

export type Seen = { at: number; states: Snapshot }

export const seenKey = (id: string) => vaultKey('seen', id)

export function readSeen(id: string): Seen | null {
  try {
    const raw = localStorage.getItem(seenKey(id))
    if (!raw) return null
    const d = JSON.parse(raw) as Partial<Seen>
    return typeof d.at === 'number' && d.states && typeof d.states === 'object' ? { at: d.at, states: d.states } : null
  } catch { return null }
}

/** `kept` is taken when the list being marked was read: a vault removed since is not written back. */
export function writeSeen(id: string, seen: Seen, kept: Kept): boolean {
  if (!kept()) return false
  try { localStorage.setItem(seenKey(id), JSON.stringify(seen)) } catch { /* a device that cannot keep it compares nothing */ }
  return true
}

export function clearSeen(id: string): void {
  try { localStorage.removeItem(seenKey(id)) } catch { /* storage unavailable */ }
}
