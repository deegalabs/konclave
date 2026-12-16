import 'fake-indexeddb/auto'
import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it, vi } from 'vitest'
// Opening a backup derives a key (PBKDF2, 600k rounds) in most tests here: the same allowance as
// open-export.test.ts, for this file only.
vi.setConfig({ testTimeout: 30_000 })

// @ts-expect-error - a plain .mjs script, deliberately not part of the app's TS build
import { openExport, examine } from '../../scripts/open-export.mjs'
import { checkBackup, type BackupHere } from './backup-check'
import { backupVerdict } from './backup-checked'
import { saveVault, exportVault, parseVaultExport, decodeVaultExport, type VaultData } from './storage'
import { codeOf } from './source-scan'
import { readdirSync } from 'node:fs'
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
// The fixture is seat 3 of the published test vault: its share as this device would hold it unlocked,
// and the other keys that vault's fixture publishes, for the viewing-key cases.
const crossing = JSON.parse(readFileSync(new URL('../../orchestrator/tests/fixtures/creation-crossing.json', import.meta.url), 'utf8'))
const SEAT3 = new TextEncoder().encode(JSON.stringify({ kp: crossing.seats[2].kp, pubkeys: crossing.seats[2].pubkeys, seat: 3, n: 3, t: 2 }))

/** The fixture's own share bytes, as this device would hold them unlocked. */
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))
const bundle = (kpFill: number, seat = 3, n = 3, t = 2) => new TextEncoder().encode(JSON.stringify({
  kp: b64(new Uint8Array(40).fill(kpFill)), pubkeys: b64(new Uint8Array(40).fill(2)), seat, n, t,
}))

const here = (vaultIds: string[], unlocked: Record<string, Uint8Array> = {}, secrets: Record<string, Uint8Array> = {}): BackupHere => ({
  vaultIds: async () => vaultIds,
  unlockedShare: (id) => unlocked[id],
  readSecret: (id) => secrets[id],
})

describe('checking a backup on this device (#584)', () => {
  it('the fixture: opens, is this vault, this seat, complete, and holds the share this device has', async () => {
    const r = await checkBackup(RAW, PASS, EXP.vaultId, here([EXP.vaultId], { [EXP.vaultId]: SEAT3 }))
    expect(r).toEqual({
      opens: true, version: 2, vaultId: EXP.vaultId, thisVault: true, onThisDevice: true,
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
    expect((await decodeVaultExport(RAW, PASS)).kdfIters).toBe(EXP.kdfIters)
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
    expect(kpOf(bundle(7))).not.toBe(kpOf(SEAT3))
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

  // #1321: the read secret in the file against the one this device holds. Compared inside the check,
  // so the result says only whether they differ.
  describe('the read secret, against this device\'s (#1321)', () => {
    const own = async () => (await decodeVaultExport(RAW, PASS)).accessSecret!
    const held = (s: Uint8Array) => here([EXP.vaultId], { [EXP.vaultId]: SEAT3 }, { [EXP.vaultId]: s })

    it('a file whose secret is not this device\'s is reported, and does not pass', async () => {
      const other = (await own()).map((b) => b ^ 0xff)
      const r = await checkBackup(RAW, PASS, EXP.vaultId, held(other))
      expect(r).toMatchObject({ opens: true, readSecret: true, share: 'same', problems: ['read-secret-different'] })
      expect(backupVerdict(r as Extract<typeof r, { opens: true }>, true)).toBe('make-new')
    })

    it('the same secret, none held here, and none in the file each add nothing', async () => {
      expect(await checkBackup(RAW, PASS, EXP.vaultId, held(await own()))).toMatchObject({ problems: [] })
      expect(await checkBackup(RAW, PASS, EXP.vaultId, here([EXP.vaultId], { [EXP.vaultId]: SEAT3 }))).toMatchObject({ problems: [] })
      const without = await resealed((p) => { delete p.accessSecret })
      expect(await checkBackup(without, PASS, EXP.vaultId, held(await own()))).toMatchObject({ readSecret: false, problems: [] })
    })

    it('neither secret is in the result', async () => {
      const mine = await own()
      const r = await checkBackup(RAW, PASS, EXP.vaultId, held(mine.map((b) => b ^ 0xff)))
      const text = JSON.stringify(r)
      expect(Object.values(r).some((v) => v instanceof Uint8Array)).toBe(false)
      expect(text).not.toContain(hex(mine))
      expect(text).not.toContain(hex(mine.map((b) => b ^ 0xff)))
    })
  })

  it('a backup sealed at the old derivation count says so', async () => {
    const r = await checkBackup(await resealed(() => {}, 210_000), PASS, EXP.vaultId, here([EXP.vaultId]))
    expect(r).toMatchObject({ opens: true, oldDerivation: true })
  })

  // The viewing key and the scan floor are read by the rules the backup builder applies
  // (`viewingKeyFit`, `floorVerdict`), so a file the builder would not write is never called good.
  it('a viewing key of the same spending key with another viewing half, or of another vault, does not fit', async () => {
    for (const k of [crossing.ufvks.K2, crossing.ufvks.foreignAk]) {
      const r = await checkBackup(await resealed((p) => { p.ufvk = k }), PASS, EXP.vaultId, here([EXP.vaultId]))
      expect(r).toMatchObject({ opens: true, viewingKey: true, problems: ['viewing-key-not-this-vault'] })
    }
  })

  it('a viewing key with nothing in the file to check it against is unchecked, as is one beside half the receivers', async () => {
    for (const strip of [['address', 'changeReceiver'], ['changeReceiver']]) {
      const r = await checkBackup(await resealed((p) => { for (const f of strip) delete p[f] }), PASS, EXP.vaultId, here([EXP.vaultId]))
      expect(r).toMatchObject({ opens: true, problems: ['viewing-key-unchecked'] })
    }
  })

  it('an older-protocol file, with no receivers or with one, is read by the same rule', async () => {
    const older = (edit: (p: Record<string, unknown>) => void) => resealed((p) => { delete p.cp; edit(p) })
    const check = (raw: string) => checkBackup(raw, PASS, EXP.vaultId, here([EXP.vaultId]))
    // No receivers.
    const none = await check(await older((p) => { delete p.address; delete p.changeReceiver }))
    expect(none).toMatchObject({ opens: true, problems: ['viewing-key-unchecked'] })
    // One receiver, and a key that does not fit it.
    const wrong = await check(await older((p) => { delete p.changeReceiver; p.ufvk = crossing.ufvks.foreignAk }))
    expect(wrong).toMatchObject({ opens: true, problems: ['viewing-key-not-this-vault'] })
    // One receiver, and the key that fits it.
    const right = await check(await older((p) => { delete p.address }))
    expect(right).toMatchObject({ opens: true, problems: [] })
  })
  it('a scan floor above the vault\'s creation, and one with no creation time to bound it, say so', async () => {
    const above = await checkBackup(await resealed((p) => { p.birthday = 99_000_000 }), PASS, EXP.vaultId, here([EXP.vaultId]))
    expect(above).toMatchObject({ opens: true, scanFloor: 99_000_000, problems: ['scan-floor-above-creation'] })
    const unbounded = await checkBackup(await resealed((p) => { p.createdAt = 0 }), PASS, EXP.vaultId, here([EXP.vaultId]))
    expect(unbounded).toMatchObject({ opens: true, problems: ['scan-floor-unchecked'] })
  })

  it('a people book the exporting device could not open is reported, as the import reports it', async () => {
    const left = await checkBackup(await resealed((p) => { p.beneficiaries = []; p.peopleUnreadable = '{"set":"aside"}' }), PASS, EXP.vaultId, here([EXP.vaultId]))
    expect(left).toMatchObject({ opens: true, problems: ['people-left-out'] })
    const listed = await checkBackup(await resealed((p) => { p.beneficiaries = [{ label: 'Ana' }]; p.peopleUnreadable = '{"set":"aside"}' }), PASS, EXP.vaultId, here([EXP.vaultId]))
    expect(listed).toMatchObject({ opens: true, problems: [] })
  })
  it('a v1 file says so, at its implicit count, with no viewing key or scan floor', async () => {
    const r = await checkBackup(await v1Of(SEAT3), PASS, EXP.vaultId, here([EXP.vaultId], { [EXP.vaultId]: SEAT3 }))
    expect(r).toMatchObject({ opens: true, version: 1, oldDerivation: true, viewingKey: false, share: 'same', problems: [] })
    expect(r.opens && r.scanFloor).toBeUndefined()
  })

  it('a quorum of zero is never reported: the decoding refuses it today, and the check would drop it', async () => {
    const zero = new TextEncoder().encode(JSON.stringify({ kp: crossing.seats[2].kp, pubkeys: crossing.seats[2].pubkeys, seat: 3, n: 0, t: 0 }))
    const r = await checkBackup(await resealed((p) => { p.share = hex(zero) }), PASS, EXP.vaultId, here([EXP.vaultId]))
    expect(r.opens ? [r.threshold, r.total] : [undefined, undefined]).toEqual([undefined, undefined])
  })

  it('only the import and the check call the decoder that hands back the secrets in clear', () => {
    const root = new URL('.', import.meta.url)
    const files = (readdirSync(root, { recursive: true }) as string[]).map((f) => f.replaceAll('\\', '/'))
      .filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f) && !f.startsWith('wasm-pkg/'))
    expect(files.filter((f) => /\bdecodeVaultExport\b/.test(codeOf(f))).sort()).toEqual(['backup-check.ts', 'storage.ts'])
  })

  it('writes nothing: this device\'s database and web storage are the same before and after a check', async () => {
    const before = { db: await dumpDatabases(), web: webStorage() }
    await checkBackup(RAW, PASS, EXP.vaultId, here([EXP.vaultId], { [EXP.vaultId]: SEAT3 }))
    await checkBackup(RAW, 'not the passphrase', EXP.vaultId, here([EXP.vaultId]))
    // And through this device's own vault list and session, not an injected one.
    expect(await checkBackup(RAW, PASS, EXP.vaultId)).toMatchObject({ opens: true, onThisDevice: false, share: 'not-on-device' })
    expect({ db: await dumpDatabases(), web: webStorage() }).toEqual(before)
  })
})

const unhex = (h: string) => Uint8Array.from(h.match(/../g)!, (x) => parseInt(x, 16))
const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('')
const keyOf = async (salt: Uint8Array<ArrayBuffer>, iters: number) => crypto.subtle.deriveKey(
  { name: 'PBKDF2', salt, iterations: iters, hash: 'SHA-256' },
  await crypto.subtle.importKey('raw', new TextEncoder().encode(PASS), 'PBKDF2', false, ['deriveKey']),
  { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])

/** The fixture's payload, changed by `edit`, sealed again. At 210,000 rounds it carries no
 *  `kdfIters`, as before #435. */
async function resealed(edit: (p: Record<string, unknown>) => void, iters = 600_000): Promise<string> {
  const f = fixture.file as { salt: string; iv: string; cipher: string; kdfIters: number }
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unhex(f.iv) }, await keyOf(unhex(f.salt), f.kdfIters), unhex(f.cipher))
  const p = JSON.parse(new TextDecoder().decode(plain)) as Record<string, unknown>
  edit(p)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyOf(unhex(f.salt), iters), new TextEncoder().encode(JSON.stringify(p))))
  const { kdfIters: _dropped, ...rest } = fixture.file
  return JSON.stringify({ ...rest, ...(iters === 210_000 ? {} : { kdfIters: iters }), iv: hex(iv), cipher: hex(cipher) })
}

/** A v1 file of the fixture's vault: only the share is sealed, at the implicit 210,000 rounds. */
async function v1Of(share: Uint8Array<ArrayBuffer>): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12))
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyOf(salt, 210_000), share))
  return JSON.stringify({ format: 'konclave-vault-export', version: 1, exportedAt: 1, vault: {
    id: EXP.vaultId, groupKey: EXP.vaultId, name: 'Fixture vault', roster: ['Ana', 'Bia', 'Caio'], createdAt: 1,
    salt: hex(salt), iv: hex(iv), cipher: hex(cipher),
  } })
}

/** localStorage and sessionStorage, as plain values: an in-memory stand-in where the runtime has none,
 *  so a write would land somewhere this test sees. */
function webStorage(): unknown {
  const g = globalThis as Record<string, unknown>
  for (const k of ['localStorage', 'sessionStorage']) if (!g[k]) g[k] = memoryStorage()
  const all = (st: Storage) => Object.fromEntries(Array.from({ length: st.length }, (_, i) => st.key(i)!).map((k) => [k, st.getItem(k)]))
  return { local: all(localStorage), session: all(sessionStorage) }
}
function memoryStorage(): Storage {
  const m = new Map<string, string>()
  return {
    get length() { return m.size }, key: (i) => [...m.keys()][i] ?? null, getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => { m.set(k, String(v)) }, removeItem: (k) => { m.delete(k) }, clear: () => m.clear(),
  }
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
