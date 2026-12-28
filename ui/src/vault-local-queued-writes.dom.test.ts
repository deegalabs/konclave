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
import { updateLocal, writeSealed, readLocal, clearLocal, keepAside, whileKept } from './vault-local'
import { rememberBalance, rememberProposals, statusKey } from './vault-status'
import { writeSeen, seenKey } from './seen-store'
import { savePrfWrap, prfKey } from './prf-store'
import { unlockWith, type UnlockDeps } from './unlock'
import { unlockWithPasskeyUsing, type PasskeyUnlockDeps } from './passkey-unlock'

vi.mock('./share-check', () => ({ assertShareIsThisSeats: async () => {} }))

const ID = 'e5'.repeat(32)
const PASS = 'a long passphrase for tests'
const S = new Uint8Array(32).fill(0x5a)
const data = (accessSecret?: Uint8Array): VaultData => ({
  name: 'v', governance: 'quorum', myName: 'Alice', creatorName: 'Alice',
  groupKey: new Uint8Array(32).fill(0xe5), address: 'u1vault', roster: ['Alice', 'Bob'], sealedShare: new Uint8Array(32).fill(1), accessSecret,
})
const benef = `konclave.benef.${ID}`
const lock = () => { clearUnlockedShare(ID); clearReadSecret(ID) }

beforeEach(async () => {
  localStorage.clear()
  lock()
  await deleteVault(ID).catch(() => undefined)
})
afterEach(() => vi.restoreAllMocks())

describe('a queued change does not land after the vault is locked', () => {
  it('(6) S set again without a lock (a second unlock) does not stop a change queued then', async () => {
    await saveVault(ID, data(S), PASS)
    const v = await loadVault(ID, PASS)
    setUnlockedShare(ID, v)
    expect(await updateLocal(ID, 'benef', () => ['before'])).toBe('written')
    const w = updateLocal(ID, 'benef', (cur) => [...(cur as string[]), 'added'])
    setUnlockedShare(ID, v)
    expect(await w).toBe('written')
    expect(await readLocal(ID, 'benef')).toEqual({ s: 'ok', value: ['before', 'added'] })
  })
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
    expect(await w).toBe('removed') // the removal answers, not the lock that comes with it
    expect(localStorage.getItem(benef)).toBeNull()
  })
  it('(3) open vault: a change queued at the removal leaves nothing behind', async () => {
    await saveVault(ID, data(), PASS)
    const w = updateLocal(ID, 'benef', () => ['after the removal'])
    clearVaultTraces(ID)
    expect(await w).toBe('removed')
    expect(localStorage.getItem(benef)).toBeNull()
  })
  it('(4) a write with S given explicitly (an import) queued at the removal leaves nothing behind', async () => {
    const w = writeSealed(S, ID, 'benef', ['imported'])
    clearVaultTraces(ID)
    expect(await w).toBe('removed')
    expect(localStorage.getItem(benef)).toBeNull()
  })
  it('(5) the removal stops only what was queued before it: a change made afterwards (the vault added back) lands', async () => {
    await saveVault(ID, data(), PASS)
    clearVaultTraces(ID)
    expect(await updateLocal(ID, 'benef', () => ['added back'])).toBe('written')
    expect(JSON.parse(localStorage.getItem(benef)!)).toEqual(['added back'])
  })
  it('(7) a copy from a backup being kept aside at the removal leaves nothing behind', async () => {
    const w = keepAside(S, ID, 'benef', JSON.stringify([{ id: 'p1', name: 'Marisol Quintana' }]))
    clearVaultTraces(ID)
    await w
    expect(localStorage.getItem(`konclave.unreadable.benef.${ID}`)).toBeNull()
  })
  it('(8) removing another vault does not stop a change to this one', async () => {
    await saveVault(ID, data(), PASS)
    const w = updateLocal(ID, 'benef', () => ['kept'])
    clearVaultTraces('f6'.repeat(32))
    expect(await w).toBe('written')
    expect(JSON.parse(localStorage.getItem(benef)!)).toEqual(['kept'])
  })
})

describe('a queued change does not bring back a vault removed in another tab of this browser', () => {
  // Another tab runs its own copy of the app over the same storage.
  const otherTab = async () => { vi.resetModules(); return import('./remove-vault') }
  it('(9) a change queued here when another tab removes the vault leaves nothing behind', async () => {
    await saveVault(ID, data(), PASS)
    const other = await otherTab()
    const w = updateLocal(ID, 'benef', () => ['after the removal'])
    other.clearVaultTraces(ID)
    expect(await w).toBe('removed')
    expect(localStorage.getItem(benef)).toBeNull()
    expect(Object.values(localStorage).join(' ')).not.toContain(ID.slice(0, 16)) // what tells the tabs names no vault
  })
  it('(12) a removal here of another vault does not hide one made in another tab', async () => {
    await saveVault(ID, data(), PASS)
    const other = await otherTab()
    const w = updateLocal(ID, 'benef', () => ['after the removal'])
    other.clearVaultTraces(ID)
    clearVaultTraces('f6'.repeat(32))
    expect(await w).toBe('removed')
    expect(localStorage.getItem(benef)).toBeNull()
  })
  it('(13) when the storage of this browser was cleared meanwhile, a change queued here does not land', async () => {
    await saveVault(ID, data(), PASS)
    clearVaultTraces('f6'.repeat(32))
    const w = updateLocal(ID, 'benef', () => ['after the clearing'])
    localStorage.clear()
    clearVaultTraces('f7'.repeat(32))
    expect(await w).toBe('removed')
    expect(localStorage.getItem(benef)).toBeNull()
  })
  it('(14) only what another tab removed after the change was made stops it', async () => {
    await saveVault(ID, data(), PASS)
    ;(await otherTab()).clearVaultTraces('f8'.repeat(32))
    const w = updateLocal(ID, 'benef', () => ['kept'])
    clearVaultTraces('f6'.repeat(32))
    expect(await w).toBe('written')
    expect(JSON.parse(localStorage.getItem(benef)!)).toEqual(['kept'])
  })
  it('(10) a write with S given explicitly queued here when another tab removes the vault leaves nothing behind', async () => {
    const other = await otherTab()
    const w = writeSealed(S, ID, 'benef', ['imported'])
    other.clearVaultTraces(ID)
    expect(await w).toBe('removed')
    expect(localStorage.getItem(benef)).toBeNull()
  })
  it('(11) a change made here after another tab removed the vault (added back) lands', async () => {
    await saveVault(ID, data(), PASS)
    ;(await otherTab()).clearVaultTraces(ID)
    expect(await updateLocal(ID, 'benef', () => ['added back'])).toBe('written')
    expect(JSON.parse(localStorage.getItem(benef)!)).toEqual(['added back'])
  })
})

describe('a queued change does not bring back a value cleared after it was made', () => {
  const draft = `konclave.folha.rascunho.${ID}`
  const recent = `konclave.recentPayees.${ID}`
  it('(7) open vault: a draft save queued at the clear leaves no draft behind', async () => {
    await saveVault(ID, data(), PASS)
    const w = updateLocal(ID, 'draft', () => ({ rows: ['typed'] }))
    clearLocal(ID, 'draft')
    expect(await w).toBe('failed')
    expect(localStorage.getItem(draft)).toBeNull()
  })
  it('(8) protected vault: a recent payee queued at the clear leaves nothing behind', async () => {
    await saveVault(ID, data(S), PASS)
    setUnlockedShare(ID, await loadVault(ID, PASS))
    const w = updateLocal(ID, 'recent', () => ['u1payee'])
    clearLocal(ID, 'recent')
    expect(await w).toBe('failed')
    expect(localStorage.getItem(recent)).toBeNull()
  })
  it('(9) the clear stops only what was queued before it: a save made afterwards lands', async () => {
    await saveVault(ID, data(), PASS)
    clearLocal(ID, 'draft')
    expect(await updateLocal(ID, 'draft', () => ({ rows: ['new'] }))).toBe('written')
    expect(JSON.parse(localStorage.getItem(draft)!)).toEqual({ rows: ['new'] })
  })
  it('(11) a write made with S in hand, queued at the clear, leaves nothing behind', async () => {
    await saveVault(ID, data(S), PASS)
    const w = writeSealed(S, ID, 'recent', ['u1payee'])
    clearLocal(ID, 'recent')
    expect(await w).toBe('failed')
    expect(localStorage.getItem(recent)).toBeNull()
  })
  it('(12) open vault: a clear made while the change is being worked out stops its write', async () => {
    await saveVault(ID, data(), PASS)
    const w = updateLocal(ID, 'draft', () => { clearLocal(ID, 'draft'); return { rows: ['typed'] } })
    expect(await w).toBe('failed')
    expect(localStorage.getItem(draft)).toBeNull()
  })
  it('(10) a clear of one name does not stop a change queued under another', async () => {
    await saveVault(ID, data(), PASS)
    const w = updateLocal(ID, 'benef', () => ['kept'])
    clearLocal(ID, 'draft')
    expect(await w).toBe('written')
  })
})

describe('the removal list itself', () => {
  const otherTab = async () => { vi.resetModules(); return import('./remove-vault') }
  const REMOVED = 'konclave.removed'
  it('(15) a removal in another tab is seen when the list already held removals', async () => {
    await saveVault(ID, data(), PASS)
    clearVaultTraces('f6'.repeat(32))
    const other = await otherTab()
    const w = updateLocal(ID, 'benef', () => ['after the removal'])
    other.clearVaultTraces(ID)
    expect(await w).toBe('removed')
    expect(localStorage.getItem(benef)).toBeNull()
  })
  it('(16) more removals in another tab than the list keeps stop a queued change, and the list stays at its size', async () => {
    await saveVault(ID, data(), PASS)
    clearVaultTraces('f6'.repeat(32))
    const other = await otherTab()
    const w = updateLocal(ID, 'benef', () => ['x'])
    for (let i = 0; i < 65; i++) other.clearVaultTraces(i.toString(16).padStart(64, 'a'))
    expect(await w).toBe('removed')
    expect(JSON.parse(localStorage.getItem(REMOVED)!)).toHaveLength(64)
  })
  it('(17) as many removals here as the list keeps do not hide that the change was made before them', async () => {
    await saveVault(ID, data(), PASS)
    clearVaultTraces('f6'.repeat(32))
    const w = updateLocal(ID, 'benef', () => ['kept'])
    for (let i = 0; i < 63; i++) clearVaultTraces(i.toString(16).padStart(64, 'a'))
    expect(await w).toBe('written')
  })
  it('(18) a list that is not a list of removals stops nothing for good', async () => {
    await saveVault(ID, data(), PASS)
    for (const g of ['[{}]', '[1,2]', '"str"', '{"a":1}', 'not json', '[null]', '[["x"]]']) {
      localStorage.setItem(REMOVED, g)
      expect(await updateLocal(ID, 'benef', () => [g]), g).toBe('written')
    }
  })
  it('(19) storage full when another tab removes the vault: the removal is told once its clearing made room', async () => {
    await saveVault(ID, data(), PASS)
    expect(await updateLocal(ID, 'benef', () => ['before'])).toBe('written')
    const other = await otherTab()
    const w = updateLocal(ID, 'benef', () => ['written back'])
    const real = Storage.prototype.setItem
    // Full until the vault's own values are cleared.
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === REMOVED && localStorage.getItem(benef) !== null) throw new DOMException('full', 'QuotaExceededError')
      return real.call(this, k, v)
    })
    other.clearVaultTraces(ID)
    vi.restoreAllMocks()
    expect(await w).toBe('removed')
    expect(localStorage.getItem(benef)).toBeNull()
  })
})

describe('what a screen writes straight to storage after a wait does not bring back a removed vault', () => {
  const otherTab = async () => { vi.resetModules(); return import('./remove-vault') }
  const wrap = { credentialId: 'c', salt: 's', iv: 'i', cipher: 'x' }
  const seen = { at: 1, states: {} }
  const writeAll = (kept: () => boolean) => {
    rememberBalance(ID, { total_zat: 5, spendable_zat: 5 }, kept)
    rememberProposals(ID, [], kept)
    writeSeen(ID, seen, kept)
    savePrfWrap(ID, wrap, kept)
  }
  const keys = () => [statusKey(ID), seenKey(ID), prfKey(ID)].map((k) => localStorage.getItem(k))
  it('(20) removed here during the wait: the balance, the proposals, what was seen and the passkey wrap are not written', async () => {
    await saveVault(ID, data(), PASS)
    const kept = whileKept(ID)
    clearVaultTraces(ID)
    writeAll(kept)
    expect(keys()).toEqual([null, null, null])
  })
  it('(21) removed in another tab during the wait: none of them is written', async () => {
    await saveVault(ID, data(), PASS)
    const other = await otherTab()
    const kept = whileKept(ID)
    other.clearVaultTraces(ID)
    writeAll(kept)
    expect(keys()).toEqual([null, null, null])
  })
  it('(22) nothing removed during the wait, or the wait began after the removal: all of them are written', async () => {
    await saveVault(ID, data(), PASS)
    writeAll(whileKept(ID))
    expect(keys().every((v) => v !== null)).toBe(true)
    clearVaultTraces(ID)
    writeAll(whileKept(ID))
    expect(keys().every((v) => v !== null)).toBe(true)
  })
})

describe('an unlock under way when another tab removes the vault does not open it', () => {
  const otherTab = async () => { vi.resetModules(); return import('./remove-vault') }
  const held = () => { let release = () => {}; const gate = new Promise<void>((r) => { release = r }); return { gate, release: () => release() } }
  it('(23) with the passphrase', async () => {
    const other = await otherTab()
    const h = held()
    const opened: string[] = []
    const deps = {
      loadVault: async () => { await h.gate; return { share: 'x' } },
      setUnlockedShare: () => { opened.push('share') },
      markVaultUnlocked: () => { opened.push('mark') },
      unlockVault: async () => ({ ok: true }),
      registerThisDevice: async () => true,
    } as unknown as UnlockDeps
    const done = unlockWith(deps, ID, 'net', 'right')
    other.clearVaultTraces(ID)
    h.release()
    expect(await done).toEqual({ ok: false, wrong: false, removed: true })
    expect(opened).toEqual([])
  })
  it('(24) with the passkey', async () => {
    const other = await otherTab()
    const h = held()
    const opened: string[] = []
    const deps = {
      loadPrfWrap: () => ({ credentialId: 'AQID', salt: 'aa', iv: 'bb', cipher: 'cc' }),
      openPrf: async () => { await h.gate; return new Uint8Array(32).fill(7) },
      setReadSecret: () => { opened.push('secret') },
      markVaultUnlocked: () => { opened.push('mark') },
    } as unknown as PasskeyUnlockDeps
    const done = unlockWithPasskeyUsing(deps, ID, 'localhost', {} as never)
    other.clearVaultTraces(ID)
    h.release()
    expect(await done).toBe('removed')
    expect(opened).toEqual([])
  })
})
