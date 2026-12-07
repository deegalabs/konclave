// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A change to a vault's local values waits in a queue (one per key) before it lands. Locking the vault
// and removing it from this device both happen while such a change may still be waiting. Neither may be
// undone by it: a change that lands after the lock writes under a key the session no longer holds, and
// one that lands after the removal puts the vault's data back on a device it was just removed from.
// Each case starts the change and, in the same synchronous step, locks or removes, so the change is
// still queued when that happens. Letting go of an unreadable copy needs no case here: it compares both
// slots with what it read just before it writes, so after a removal it finds them changed and writes nothing.
vi.hoisted(() => { vi.stubEnv('VITE_HELPER_BASE', 'https://helper.test') })
vi.setConfig({ testTimeout: 60_000 })

import { saveVault, loadVault, deleteVault, type VaultData } from './storage'
import { setUnlockedShare, clearUnlockedShare, clearReadSecret } from './session'
import { clearVaultTraces } from './remove-vault'
import { updateLocal, writeSealed } from './vault-local'

vi.mock('./share-check', () => ({ assertShareIsThisSeats: async () => {} }))

const ID = 'e5'.repeat(32)
const PASS = 'a long passphrase for tests'
const S = new Uint8Array(32).fill(0x5a)
const data = (accessSecret?: Uint8Array): VaultData => ({
  name: 'v', governance: 'quorum', myName: 'Alice', creatorName: 'Alice',
  groupKey: new Uint8Array(32).fill(0xe5), address: 'u1vault', roster: ['Alice', 'Bob'], sealedShare: new Uint8Array(32).fill(1), accessSecret,
})
const benef = `konclave.benef.${ID}`
const seen = `konclave.seen.${ID}`
const lock = () => { clearUnlockedShare(ID); clearReadSecret(ID) }

beforeEach(async () => {
  localStorage.clear()
  lock()
  await deleteVault(ID).catch(() => undefined)
})
afterEach(() => vi.restoreAllMocks())

describe('a queued change does not land after the vault is locked', () => {
  it('(1) a change started while unlocked and still queued at the lock writes nothing and answers locked', async () => {
    await saveVault(ID, data(S), PASS)
    setUnlockedShare(ID, await loadVault(ID, PASS))
    const w = updateLocal(ID, 'benef', () => ['after the lock'])
    lock()
    expect(await w).toBe('locked')
    expect(localStorage.getItem(benef)).toBeNull()
  })
})

describe('a queued change does not bring back a vault removed from this device', () => {
  it('(2) protected vault: a change queued at the removal leaves no saved people behind', async () => {
    await saveVault(ID, data(S), PASS)
    setUnlockedShare(ID, await loadVault(ID, PASS))
    expect(await updateLocal(ID, 'benef', () => ['before'])).toBe('written')
    const w = updateLocal(ID, 'benef', () => ['after the removal'])
    clearVaultTraces(ID)
    expect(await w).not.toBe('written')
    expect(localStorage.getItem(benef)).toBeNull()
  })
  it('(3) open vault: a change queued at the removal leaves nothing behind, in a sealed name or a plain one', async () => {
    await saveVault(ID, data(), PASS)
    const a = updateLocal(ID, 'benef', () => ['after the removal'])
    const b = updateLocal(ID, 'seen', () => ({ at: 1 }))
    clearVaultTraces(ID)
    expect(await a).not.toBe('written')
    expect(await b).not.toBe('written')
    expect(localStorage.getItem(benef)).toBeNull()
    expect(localStorage.getItem(seen)).toBeNull()
  })
  it('(4) a write with S given explicitly (an import) queued at the removal leaves nothing behind', async () => {
    const w = writeSealed(S, ID, 'benef', ['imported'])
    clearVaultTraces(ID)
    expect(await w).not.toBe('written')
    expect(localStorage.getItem(benef)).toBeNull()
  })
  it('(5) the removal stops only what was queued before it: a change made afterwards (the vault added back) lands', async () => {
    await saveVault(ID, data(), PASS)
    clearVaultTraces(ID)
    expect(await updateLocal(ID, 'benef', () => ['added back'])).toBe('written')
    expect(JSON.parse(localStorage.getItem(benef)!)).toEqual(['added back'])
  })
})
