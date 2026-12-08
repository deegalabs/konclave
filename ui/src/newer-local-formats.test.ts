import 'fake-indexeddb/auto'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { formatProduces } from './wasm-pkg/konclave_wasm.js'
import { loadWasmForTest } from './test-wasm'
import { readSealed, writeSealed, unreadableKey, vaultKey, openEnvelopeGiven, vaultLocalUnlocked, vaultLocalLocked, sealAgain } from './vault-local'
import { changePassphrase, deleteVault, listVaults, loadVault, recordReceiversRefused, saveVault, type VaultData } from './storage'
import { hasPrfWrap, prfKey, readPrfWrap, savePrfWrap } from './prf-store'
import { unlockWithPasskeyUsing, type PasskeyUnlockDeps } from './passkey-unlock'
import { codeAt } from './source-scan'
import { failureOf, unlockFailKey } from './unlock'
import { OPEN_DENIAL_COPY } from './prf-denial-copy'

// #1205: three things this browser keeps carry a format version, and the registry in konclave-seal
// (#642, asked through the WASM) decides which versions this build opens. A value written by a NEWER
// build must be refused as "update Konclave" before anything is decrypted: never read as a wrong
// passphrase, as damaged (and moved aside), or as absent (and written over).
beforeAll(loadWasmForTest)
vi.setConfig({ testTimeout: 60_000 })
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./share-check', () => ({ assertShareIsThisSeats: async () => {} }))

const book = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => book.get(k) ?? null,
  setItem: (k: string, v: string) => { book.set(k, v) },
  removeItem: (k: string) => { book.delete(k) },
})
beforeEach(() => book.clear())

const ID = '0c'.repeat(32)
const S = new Uint8Array(32).fill(5)
const newest = (family: string) => { const p = formatProduces(family); return p[p.length - 1] }

describe('the local store (sealed lists of a protected vault)', () => {
  const NEWER = JSON.stringify({ v: 2, iv: 'AAAA', ct: 'AAAA' })

  it('a v:2 envelope reads as newer, with the key, and is neither moved aside nor written over', async () => {
    book.set(vaultKey('benef', ID), NEWER)
    expect(await readSealed(S, ID, 'benef')).toEqual({ s: 'newer' })
    expect(book.get(vaultKey('benef', ID))).toBe(NEWER)
    expect(book.get(unreadableKey('benef', ID))).toBeUndefined()
    expect(await writeSealed(S, ID, 'benef', [{ id: 'x' }])).toBe('newer')
    expect(book.get(vaultKey('benef', ID))).toBe(NEWER)
  })

  it('a v:2 envelope reads as newer without the key too (never as a clear value that is not a list)', async () => {
    book.set(vaultKey('benef', ID), NEWER)
    expect(await readSealed(null, ID, 'benef')).toEqual({ s: 'newer' })
    expect(book.get(unreadableKey('benef', ID))).toBeUndefined()
  })

  it('a v:2 envelope that arrives in a backup is not opened', async () => {
    expect(await openEnvelopeGiven(S, ID, 'benef', JSON.parse(NEWER))).toBeUndefined()
  })

  it('a v1 envelope and a clear list still open, and the writer stamps the version the registry produces', async () => {
    expect(await writeSealed(S, ID, 'benef', [{ id: 'a' }])).toBe('written')
    expect(JSON.parse(book.get(vaultKey('benef', ID))!).v).toBe(newest('local-store'))
    expect(await readSealed(S, ID, 'benef')).toEqual({ s: 'ok', value: [{ id: 'a' }] })
    book.set(vaultKey('recent', ID), JSON.stringify(['u1x']))
    expect(await readSealed(null, ID, 'recent')).toEqual({ s: 'ok', value: ['u1x'] })
  })

  it('the unlock pass that seals clear lists leaves a v:2 envelope where it is', async () => {
    book.set(vaultKey('benef', ID), NEWER)
    vaultLocalUnlocked(ID, S)
    await sealAgain(ID)
    vaultLocalLocked(ID)
    expect(book.get(vaultKey('benef', ID))).toBe(NEWER)
    expect(book.get(unreadableKey('benef', ID))).toBeUndefined()
  })

  it('an envelope of a version below the registry\'s is damaged, not newer', async () => {
    book.set(vaultKey('benef', ID), JSON.stringify({ v: 0, iv: 'AAAA', ct: 'AAAA' }))
    expect(await readSealed(S, ID, 'benef')).toEqual({ s: 'unreadable' })
  })
})

describe('the vault record (the sealed share in IndexedDB)', () => {
  const PASS = 'correct horse battery staple'
  const share = new TextEncoder().encode(JSON.stringify({ kp: 'x', pubkeys: 'y', seat: 1, n: 3, t: 2 }))
  const data: VaultData = {
    name: 'Family', governance: 'quorum', myName: 'Alice', creatorName: 'Alice',
    groupKey: new Uint8Array(32).fill(0x0c), address: 'u1familyaddress', roster: ['Alice', 'Bob', 'Carol'],
    sealedShare: share, accessSecret: new Uint8Array(32).fill(9),
  }
  function db(): Promise<IDBDatabase> {
    return new Promise((res, rej) => { const r = indexedDB.open('konclave', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
  }
  async function patchRecord(fn: (r: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
    const d = await db()
    const tx = d.transaction('vaults', 'readwrite')
    const st = tx.objectStore('vaults')
    const g = st.get(ID)
    g.onsuccess = () => st.put(fn(g.result as Record<string, unknown>))
    await new Promise((res) => { tx.oncomplete = res })
    d.close()
  }
  async function rawRecord(): Promise<Record<string, unknown>> {
    const d = await db()
    const g = d.transaction('vaults', 'readonly').objectStore('vaults').get(ID)
    const r = await new Promise<Record<string, unknown>>((res) => { g.onsuccess = () => res(g.result) })
    d.close()
    return r
  }
  beforeEach(async () => { await deleteVault(ID).catch(() => {}); await saveVault(ID, data, PASS) })

  it('the writer stamps the version the registry produces', async () => {
    expect((await rawRecord()).v).toBe(newest('vault-record'))
  })

  it('a v:2 record asks for an update, with the right passphrase and with a wrong one', async () => {
    await patchRecord((r) => ({ ...r, v: 2 }))
    await expect(loadVault(ID, PASS)).rejects.toMatchObject({ code: 'newer-format' })
    await expect(loadVault(ID, 'not the passphrase')).rejects.toMatchObject({ code: 'newer-format' })
  })

  it('and the unlock screens say so: update, never retype, never damaged', async () => {
    await patchRecord((r) => ({ ...r, v: 2 }))
    const e = await loadVault(ID, 'not the passphrase').catch((x: unknown) => x)
    expect(unlockFailKey(failureOf(e))).toBe('vaults.openNewer')
  })

  it('a v:2 record is not re-sealed by a passphrase change', async () => {
    await patchRecord((r) => ({ ...r, v: 2 }))
    const before = await rawRecord()
    await expect(changePassphrase(ID, PASS, 'a different long passphrase 42')).rejects.toMatchObject({ code: 'newer-format' })
    expect(await rawRecord()).toEqual(before)
  })

  it('a v:2 record is not rewritten by a metadata write', async () => {
    await patchRecord((r) => ({ ...r, v: 2 }))
    const before = await rawRecord()
    await recordReceiversRefused(ID, 'served')
    expect(await rawRecord()).toEqual(before)
  })

  it('a v:2 record counts as protected in the vault list, even without the sealed secret this build knows', async () => {
    await patchRecord(({ secretCipher: _s, ...r }) => ({ ...r, v: 2 }))
    expect((await listVaults()).find((x) => x.id === ID)?.secured).toBe(true)
    await patchRecord((r) => ({ ...r, v: 1 }))
    expect((await listVaults()).find((x) => x.id === ID)?.secured).toBe(false)
  })

  it('a record with no `v` (every record before this) and one with v:1 still open', async () => {
    await patchRecord(({ v: _v, ...r }) => r)
    expect((await loadVault(ID, PASS)).sealedShare).toEqual(share)
    await patchRecord((r) => ({ ...r, v: 1 }))
    expect((await loadVault(ID, PASS)).sealedShare).toEqual(share)
  })
})

describe('the passkey wrap', () => {
  const WRAP = { credentialId: 'AQID', salt: 'aa', iv: 'bb', cipher: 'cc' }
  const deps = (opened: string[]): PasskeyUnlockDeps => ({
    readPrfWrap,
    openPrf: async () => { opened.push('openPrf'); return new Uint8Array(32).fill(7) },
    setReadSecret: () => {},
    markVaultUnlocked: () => {},
  })

  it('a v:2 wrap asks for an update and the authenticator is never asked', async () => {
    book.set(prfKey(ID), JSON.stringify({ v: 2, ...WRAP }))
    expect(hasPrfWrap(ID), 'the button is still offered, so the member is told why').toBe(true)
    expect(await readPrfWrap(ID)).toEqual({ s: 'newer' })
    const opened: string[] = []
    expect(await unlockWithPasskeyUsing(deps(opened), ID, 'konclave.xyz', {} as never)).toBe('newer-format')
    expect(opened).toEqual([])
  })

  it('the lock screen has a sentence for it', () => {
    expect(OPEN_DENIAL_COPY['newer-format']).toBe('lock.passkeyNewer')
  })

  it('a v:2 wrap whose fields changed shape is still newer, never absent', async () => {
    book.set(prfKey(ID), JSON.stringify({ v: 2, something: 'else' }))
    expect(hasPrfWrap(ID)).toBe(true)
    expect(await readPrfWrap(ID)).toEqual({ s: 'newer' })
  })

  it('a wrap with no `v` and one with v:1 still open; the writer stamps the produced version', async () => {
    book.set(prfKey(ID), JSON.stringify(WRAP))
    expect(await readPrfWrap(ID)).toEqual({ s: 'ok', wrap: WRAP })
    book.set(prfKey(ID), JSON.stringify({ v: 1, ...WRAP }))
    expect(await readPrfWrap(ID)).toMatchObject({ s: 'ok', wrap: WRAP })
    await savePrfWrap(ID, WRAP)
    expect(JSON.parse(book.get(prfKey(ID))!).v).toBe(newest('prf-wrap'))
    const opened: string[] = []
    expect(await unlockWithPasskeyUsing(deps(opened), ID, 'konclave.xyz', {} as never)).toBe('unlocked')
  })

  it('the button is shown exactly when the read finds a wrap to use or one to update for', async () => {
    const { credentialId: _c, ...partial } = WRAP
    const cases: unknown[] = [WRAP, { v: 1, ...WRAP }, { v: 2 }, { v: 2, ...WRAP }, { v: 0, ...WRAP }, { v: '1', ...WRAP }, { v: 1, ...partial }, partial, { v: null, ...WRAP }]
    for (const c of cases) {
      book.set(prfKey(ID), JSON.stringify(c))
      expect(hasPrfWrap(ID), JSON.stringify(c)).toBe((await readPrfWrap(ID)).s !== 'absent')
    }
  })

  it('nothing stored, or not an object, is absent', async () => {
    expect(hasPrfWrap(ID)).toBe(false)
    expect(await readPrfWrap(ID)).toEqual({ s: 'absent' })
    book.set(prfKey(ID), '"x"')
    expect(hasPrfWrap(ID)).toBe(false)
    expect(await readPrfWrap(ID)).toEqual({ s: 'absent' })
  })
})

describe('the three readers ask the registry, and keep no version table of their own', () => {
  const read = (f: string) => codeAt(fileURLToPath(new URL(f, import.meta.url)))
  for (const f of ['vault-local.ts', 'prf-store.ts', 'storage.ts']) {
    it(`${f} reads its version through local-formats.ts`, () => {
      const code = read(f)
      expect(code).toMatch(/from '\.\/local-formats'/)
      // A literal version compared or written here would be a second copy of the registry.
      expect(code).not.toMatch(/\bv\s*[!=]==?\s*\d/)
      expect(code).not.toMatch(/\d\s*[!=]==?\s*\S*\bv\b/)
      expect(code).not.toMatch(/\bv\s*[<>]=?\s*\d/)
      expect(code).not.toMatch(/[{,]\s*v\s*:\s*\d/)
    })
  }
  it('only local-formats.ts asks the registry for these families, and it loads the WASM before it does', () => {
    // The tests load the WASM for every file (test-setup/wasm-loaded.ts), so a caller that forgot
    // ensureWasm() would pass here and fail in the browser (#483). This scan is what holds it.
    const lf = read('local-formats.ts')
    for (const fn of ['localChecker', 'localVersion']) {
      const body = lf.slice(lf.indexOf(`function ${fn}(`)).split('\n}')[0]!
      expect(body, fn).toMatch(/await ensureWasm\(\)/)
    }
    // localSupport goes through localChecker; the only unloaded-safe answer catches the failure.
    expect(lf.slice(lf.indexOf('function localSupport(')).split('\n}')[0]).toMatch(/await localChecker\(/)
    expect(lf.slice(lf.indexOf('function localSupportIfLoaded(')).split('\n}')[0]).toMatch(/try \{[^}]*check\(/)
    // The registry call itself is private to this file: nothing else can reach it without the load.
    expect(lf).not.toMatch(/export\s+(async\s+)?function\s+check\b/)
    for (const f of ['vault-local.ts', 'prf-store.ts', 'storage.ts']) {
      const code = read(f)
      // #1204's backup family is asked directly in storage.ts, always by its literal name; nothing else is.
      for (const m of code.matchAll(/\bformat(?:Support|Produces)\(\s*([^,)]*)/g)) expect(m[1], f).toBe("'vault-export'")
    }
  })

  it('local-formats.ts asks formatSupport and formatProduces, and holds no number but the absent-means-1 rule', () => {
    const code = read('local-formats.ts')
    expect(code).toMatch(/formatSupport\(/)
    expect(code).toMatch(/formatProduces\(/)
    expect(code.match(/\b\d+\b/g) ?? []).toEqual(['1'])
  })
})
