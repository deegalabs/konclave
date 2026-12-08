import 'fake-indexeddb/auto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { formatSupport, formatProduces } from './wasm-pkg/konclave_wasm.js'
import { bytesToHex as hex } from './bytes'
import { exportVault, importVault, listVaults, parseVaultExport, saveVault, deleteVault, type VaultData } from './storage'
// @ts-expect-error - a plain .mjs script, deliberately not part of the app's TS build
import { envelopeOf, Refusal } from '../../scripts/open-export.mjs'
import { loadWasmForTest } from './test-wasm'

// The export parse and the import ask the format registry, which lives in the WASM (#642).
beforeAll(loadWasmForTest)


// #642: which export versions this build opens is decided by the registry in konclave-seal, asked
// through the WASM (`formatSupport`). The app reads it in `parseVaultExport` and `importVault`; the
// standalone script (`scripts/open-export.mjs`) cannot load the WASM and keeps its own list, so a
// probe here holds the two to the same set. A backup from a newer Konclave is reported as such, never
// as a wrong passphrase.
vi.setConfig({ testTimeout: 60_000 })
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./share-check', () => ({ assertShareIsThisSeats: async () => {} }))

const book = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => book.get(k) ?? null,
  setItem: (k: string, v: string) => { book.set(k, v) },
  removeItem: (k: string) => { book.delete(k) },
})


const PASS = 'correct horse battery staple'
const ID = '0b'.repeat(32)
const share = new TextEncoder().encode(JSON.stringify({ kp: 'x', pubkeys: 'y', seat: 1, n: 3, t: 2 }))
const data: VaultData = {
  name: 'Family', governance: 'quorum', myName: 'Alice', creatorName: 'Alice',
  groupKey: new Uint8Array(32).fill(0x0b), address: 'u1familyaddress', roster: ['Alice', 'Bob', 'Carol'],
  sealedShare: share, accessSecret: new Uint8Array(32).fill(9),
}

async function aesKey(iters: number, salt: Uint8Array) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(PASS), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: salt as BufferSource, iterations: iters, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt'])
}

/** A v2 export as a build of its time wrote it, with the fields given. */
async function v2File(opts: { iters: number | undefined; ufvk?: string; cp?: number }) {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const payload = {
    id: ID, name: 'Family', governance: 'quorum', myName: 'Alice', creatorName: 'Alice', groupKey: ID,
    address: 'u1familyaddress', roster: data.roster, createdAt: 1, share: hex(share), accessSecret: null,
    ...(opts.ufvk ? { ufvk: opts.ufvk } : {}), ...(opts.cp !== undefined ? { cp: opts.cp } : {}),
  }
  const key = await aesKey(opts.iters ?? 210_000, salt)
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(payload))))
  return {
    format: 'konclave-vault-export', version: 2, ...(opts.iters !== undefined ? { kdfIters: opts.iters } : {}),
    exportedAt: 1, salt: hex(salt), iv: hex(iv), cipher: hex(cipher),
  }
}

async function v1File() {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await aesKey(210_000, salt)
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, share))
  return { format: 'konclave-vault-export', version: 1, exportedAt: 1, vault: {
    id: ID, groupKey: ID, name: 'Family', roster: data.roster, createdAt: 1, salt: hex(salt), iv: hex(iv), cipher: hex(cipher),
  } }
}

const reset = async () => { await deleteVault(ID).catch(() => {}) }

describe('every export shape this build opens still opens (#642)', () => {
  const shapes: [string, () => Promise<unknown>][] = [
    ['v1', v1File],
    ['v2 at 210,000, no kdfIters field', () => v2File({ iters: undefined })],
    ['v2 at 210,000', () => v2File({ iters: 210_000 })],
    ['v2 at 600,000', () => v2File({ iters: 600_000 })],
    ['v2 with a viewing key', () => v2File({ iters: 210_000, ufvk: 'uview1example' })],
    ['v2 without a viewing key', () => v2File({ iters: 210_000 })],
    ['v2 with cp absent', () => v2File({ iters: 210_000 })],
    ['v2 with cp 4', () => v2File({ iters: 210_000, cp: 4 })],
  ]
  for (const [name, make] of shapes) {
    it(`${name}: parses, imports, and the script opens its envelope`, async () => {
      await reset()
      const raw = JSON.stringify(await make())
      expect(() => envelopeOf(JSON.parse(raw))).not.toThrow()
      await importVault(parseVaultExport(raw), PASS)
      expect((await listVaults()).map((v) => v.id)).toContain(ID)
    })
  }
})

describe('an export from a newer Konclave is reported as that (#642)', () => {
  it('version 3 is unsupported-version in the app, never wrong-passphrase, and writes no record', async () => {
    await reset()
    const f = { ...(await v2File({ iters: 210_000 })), version: 3 }
    expect(() => parseVaultExport(JSON.stringify(f))).toThrowError(expect.objectContaining({ code: 'unsupported-version' }))
    // Handed straight to the import, past the parser: the same answer, and nothing written.
    await expect(importVault(f as never, 'not the passphrase')).rejects.toMatchObject({ code: 'unsupported-version' })
    await expect(importVault(f as never, PASS)).rejects.toMatchObject({ code: 'unsupported-version' })
    expect((await listVaults()).map((v) => v.id)).not.toContain(ID)
  })

  it('version 3 in the v1 shape (an object `vault`) is refused too, and writes no record', async () => {
    await reset()
    // Before the registry decided, anything that was not a 2 went to the v1 decoder: this one imported.
    const f = { ...(await v1File()), version: 3 }
    expect(() => parseVaultExport(JSON.stringify(f))).toThrowError(expect.objectContaining({ code: 'unsupported-version' }))
    await expect(importVault(f as never, PASS)).rejects.toMatchObject({ code: 'unsupported-version' })
    expect((await listVaults()).map((v) => v.id)).not.toContain(ID)
  })

  it('the script says "made by a newer Konclave" for version 3, and not for a version it does not know at all', async () => {
    const f = { ...(await v2File({ iters: 210_000 })), version: 3 }
    expect(() => envelopeOf(f)).toThrowError(/made by a newer Konclave/)
    for (const odd of [0, 1.5, '2', null]) {
      expect(() => envelopeOf({ ...f, version: odd })).toThrowError(/Unsupported export version/)
    }
    // Outside the registry's range (a u32) a version is unknown to the registry, so the script does not
    // call it newer either.
    for (const big of [2 ** 32, Number.MAX_SAFE_INTEGER]) {
      expect(formatSupport('vault-export', big)).toBe('unknown')
      expect(() => envelopeOf({ ...f, version: big })).toThrowError(/Unsupported export version/)
    }
    expect(formatSupport('vault-export', 2 ** 32 - 1)).toBe('newer')
    expect(() => envelopeOf({ ...f, version: 2 ** 32 - 1 })).toThrowError(/made by a newer Konclave/)
  })
})

describe('what the writers produce, read back by the registry (#642)', () => {
  it('exportVault writes a version the registry opens, and the script opens it', async () => {
    await reset()
    await saveVault(ID, data, PASS)
    const out = await exportVault(ID, PASS)
    // What the writer wrote is what the registry says this family produces, and it opens.
    expect([...formatProduces('vault-export')]).toEqual([out.version])
    expect(formatSupport('vault-export', out.version)).toBe('open')
    expect(() => envelopeOf(JSON.parse(JSON.stringify(out)))).not.toThrow()
  })

  it('importVault writes a record of the version the registry says its family produces', async () => {
    await reset()
    await importVault(parseVaultExport(JSON.stringify(await v2File({ iters: 210_000 }))), PASS)
    const rec = await new Promise<Record<string, unknown>>((res, rej) => {
      const open = indexedDB.open('konclave', 1)
      open.onerror = () => rej(open.error)
      open.onsuccess = () => {
        const get = open.result.transaction('vaults').objectStore('vaults').get(ID)
        get.onsuccess = () => { open.result.close(); res(get.result) }
        get.onerror = () => rej(get.error)
      }
    })
    const v = rec.v === undefined ? 1 : (rec.v as number)
    expect([...formatProduces('vault-record')]).toEqual([v])
    expect(formatSupport('vault-record', v)).toBe('open')
  })
})

describe('the script and the registry open the same export versions (#642)', () => {
  it('probe: the script opens exactly what formatSupport opens, and the first version above is "newer"', async () => {
    const f = await v2File({ iters: 210_000 })
    const v1 = await v1File()
    let firstNewer = -1
    for (let version = 0; version <= 12; version++) {
      const open = formatSupport('vault-export', version) === 'open'
      if (formatSupport('vault-export', version) === 'newer' && firstNewer < 0) firstNewer = version
      const file = version === 1 ? v1 : { ...f, version }
      let said = ''
      try { envelopeOf(file) } catch (e) { said = e instanceof Refusal ? (e as Error).message : String(e) }
      expect(said === '', `version ${version}: registry says ${formatSupport('vault-export', version)}, script said "${said}"`).toBe(open)
      if (version === firstNewer) expect(said).toMatch(/made by a newer Konclave/)
    }
    expect(firstNewer).toBe(3)
  })
})
