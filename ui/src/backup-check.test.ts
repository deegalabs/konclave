import 'fake-indexeddb/auto'
import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it, vi } from 'vitest'
// Opening a backup derives a key (PBKDF2, 600k rounds) in most tests here: the same allowance as
// open-export.test.ts, for this file only.
vi.setConfig({ testTimeout: 30_000 })

// @ts-expect-error - a plain .mjs script, deliberately not part of the app's TS build
import { openExport, examine } from '../../scripts/open-export.mjs'
import { checkBackup, type BackupHere } from './backup-check'
import { saveVault, exportVault, parseVaultExport, type VaultData } from './storage'
import { loadWasmForTest } from './test-wasm'

beforeAll(loadWasmForTest)
// The shares here are stand-ins (share-import-check.test.ts has the real-wasm share check).
vi.mock('./share-check', () => ({ assertShareIsThisSeats: async () => {} }))

// One synthetic backup that the app's check and the offline script both read (#584), so the two
// readers of a backup cannot drift apart.
const fixture = JSON.parse(readFileSync(new URL('../../scripts/fixtures/backup-check-v2.json', import.meta.url), 'utf8'))
const RAW = JSON.stringify(fixture.file)
const PASS: string = fixture.passphrase
const EXP = fixture.expected
const kpOf = (u: Uint8Array) => (JSON.parse(new TextDecoder().decode(u)) as { kp: string }).kp

/** The fixture's own share bytes, as this device would hold them unlocked. */
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))
const bundle = (kpFill: number, seat = 3, n = 3, t = 2) => new TextEncoder().encode(JSON.stringify({
  kp: b64(new Uint8Array(40).fill(kpFill)), pubkeys: b64(new Uint8Array(40).fill(2)), seat, n, t,
}))

const here = (vaultIds: string[], unlocked: Record<string, Uint8Array> = {}): BackupHere => ({
  vaultIds: async () => vaultIds,
  unlockedShare: (id) => unlocked[id],
})

describe('checking a backup on this device (#584)', () => {
  it('the fixture: opens, is this vault, this seat, complete, and holds the share this device has', async () => {
    const r = await checkBackup(RAW, PASS, EXP.vaultId, here([EXP.vaultId], { [EXP.vaultId]: bundle(1) }))
    expect(r).toEqual({
      opens: true, vaultId: EXP.vaultId, thisVault: true, onThisDevice: true,
      seat: EXP.seat, threshold: EXP.threshold, total: EXP.total, members: EXP.members,
      viewingKey: EXP.viewingKey, scanFloor: EXP.scanFloor, readSecret: EXP.readSecret,
      oldDerivation: false, share: 'same', problems: [],
    })
  })

  it('the offline script reads the same facts from the same file', async () => {
    const { payload } = await openExport(parseVaultExport(RAW), PASS)
    const { share, quorum, problems } = examine(payload)
    expect({ seat: share.seat, t: quorum.t, n: quorum.n, members: payload.roster.length, problems: problems.length })
      .toEqual({ seat: EXP.seat, t: EXP.threshold, n: EXP.total, members: EXP.members, problems: EXP.problems })
    expect(!!payload.ufvk).toBe(EXP.viewingKey)
    expect(payload.birthday).toBe(EXP.scanFloor)
    expect(!!payload.accessSecret).toBe(EXP.readSecret)
  })

  it('a wrong passphrase, and a file that is not a backup, each get their own answer', async () => {
    expect(await checkBackup(RAW, 'not the passphrase', EXP.vaultId, here([EXP.vaultId])))
      .toEqual({ opens: false, refusal: 'wrong-passphrase' })
    expect(await checkBackup('{"hello":1}', PASS, EXP.vaultId, here([EXP.vaultId])))
      .toEqual({ opens: false, refusal: 'not-an-export' })
  })

  it('another vault\'s backup says it is not this vault', async () => {
    const other = 'ab'.repeat(32)
    const r = await checkBackup(RAW, PASS, other, here([other, EXP.vaultId]))
    expect(r).toMatchObject({ opens: true, thisVault: false, onThisDevice: true })
  })

  it('a share that is not the one this device holds says so', async () => {
    const r = await checkBackup(RAW, PASS, EXP.vaultId, here([EXP.vaultId], { [EXP.vaultId]: bundle(7) }))
    expect(r).toMatchObject({ opens: true, share: 'different' })
    expect(kpOf(bundle(7))).not.toBe(kpOf(bundle(1)))
  })

  it('a vault not unlocked in this session answers without comparing the share', async () => {
    const r = await checkBackup(RAW, PASS, EXP.vaultId, here([EXP.vaultId]))
    expect(r).toMatchObject({ opens: true, thisVault: true, seat: EXP.seat, viewingKey: true, share: 'not-unlocked' })
  })

  it('a vault not on this device answers what the file is, without comparing', async () => {
    const r = await checkBackup(RAW, PASS, undefined, here([]))
    expect(r).toMatchObject({ opens: true, vaultId: EXP.vaultId, onThisDevice: false, thisVault: false, seat: EXP.seat, share: 'not-on-device' })
  })

  it('a backup without the viewing key, and one whose roster disagrees with its share, say so', async () => {
    const groupKey = Uint8Array.from({ length: 32 }, (_, i) => (i * 5 + 11) & 0xff)
    const id = Array.from(groupKey, (b) => b.toString(16).padStart(2, '0')).join('')
    const data: VaultData = {
      name: 'Four names', governance: 'quorum', myName: 'Ana', creatorName: 'Ana', groupKey, address: 'u1x',
      roster: ['Ana', 'Bia', 'Caio', 'Duda'], sealedShare: bundle(1, 1, 3, 2),
    }
    await saveVault(id, data, PASS)
    const raw = JSON.stringify(await exportVault(id, PASS))
    const r = await checkBackup(raw, PASS, id, here([id]))
    expect(r).toMatchObject({ opens: true, viewingKey: false, readSecret: false, problems: ['roster-count'] })
  })

  it('a backup sealed at the old derivation count says so', async () => {
    const r = await checkBackup(await resealedAtOldCount(), PASS, EXP.vaultId, here([EXP.vaultId]))
    expect(r).toMatchObject({ opens: true, oldDerivation: true })
  })

  it('writes nothing: this device\'s database is the same before and after a check', async () => {
    const before = await dumpDatabases()
    await checkBackup(RAW, PASS, EXP.vaultId, here([EXP.vaultId], { [EXP.vaultId]: bundle(1) }))
    await checkBackup(RAW, 'not the passphrase', EXP.vaultId, here([EXP.vaultId]))
    expect(await dumpDatabases()).toEqual(before)
  })
})

/** The fixture's payload sealed again at 210,000 rounds with no `kdfIters`, as before #435. */
async function resealedAtOldCount(): Promise<string> {
  const f = fixture.file as { salt: string; iv: string; cipher: string; kdfIters: number }
  const unhex = (h: string) => Uint8Array.from(h.match(/../g)!, (x) => parseInt(x, 16))
  const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('')
  const keyOf = async (iters: number) => crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: unhex(f.salt), iterations: iters, hash: 'SHA-256' },
    await crypto.subtle.importKey('raw', new TextEncoder().encode(PASS), 'PBKDF2', false, ['deriveKey']),
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unhex(f.iv) }, await keyOf(f.kdfIters), unhex(f.cipher))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyOf(210_000), plain))
  const { kdfIters: _dropped, ...rest } = fixture.file
  return JSON.stringify({ ...rest, iv: hex(iv), cipher: hex(cipher) })
}

/** Every record of every IndexedDB database in this test's browser, as plain values. */
async function dumpDatabases(): Promise<unknown> {
  const out: Record<string, unknown> = {}
  for (const { name } of await indexedDB.databases()) {
    if (!name) continue
    const db = await new Promise<IDBDatabase>((ok, ko) => { const q = indexedDB.open(name); q.onsuccess = () => ok(q.result); q.onerror = () => ko(q.error) })
    for (const store of Array.from(db.objectStoreNames)) {
      out[`${name}/${store}`] = await new Promise((ok, ko) => {
        const q = db.transaction(store).objectStore(store).getAll(); q.onsuccess = () => ok(q.result); q.onerror = () => ko(q.error)
      })
    }
    db.close()
  }
  return out
}
