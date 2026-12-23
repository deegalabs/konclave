// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { codeOf } from './source-scan'

// The door every per-vault value passes through (vault-local.ts). Envelopes are made and opened by
// hand with WebCrypto: a test that builds one with the function that reads it is consistent by
// construction and proves nothing.
vi.hoisted(() => { vi.stubEnv('VITE_HELPER_BASE', 'https://helper.test') })
vi.setConfig({ testTimeout: 60_000 })

import { saveVault, loadVault, deleteVault, type VaultData } from './storage'
import { setUnlockedShare, clearUnlockedShare, setReadSecret, clearReadSecret } from './session'
import { clearVaultTraces } from './remove-vault'
import { tracedVaultIds } from './sweep-removed'
import { stillInClear } from './vault-local'

// This suite is about what a protected vault keeps on the device, with a stand-in share. The share
// check (#965) has its own real-wasm tests in share-import-check.test.ts, so here it is let through.
vi.mock('./share-check', () => ({ assertShareIsThisSeats: async () => {} }))

const ID = 'c3'.repeat(32)
const OTHER = 'd4'.repeat(32)
const PASS = 'a long passphrase for tests'
const S = new Uint8Array(32).fill(0x5a)
const NAME = 'benef'
const PLAIN = JSON.stringify([{ id: 'p1', name: 'Marisol Quintana', address: 'u1abc', memo: '', is_public: false }])
const data = (accessSecret?: Uint8Array): VaultData => ({
  name: 'v', governance: 'quorum', myName: 'Alice', creatorName: 'Alice',
  groupKey: new Uint8Array(32).fill(0xc3), address: 'u1vault', roster: ['Alice', 'Bob'], sealedShare: new Uint8Array(32).fill(1), accessSecret,
})
async function handKey(s: Uint8Array) {
  const b = await crypto.subtle.importKey('raw', s as BufferSource, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('konclave-local-v1') }, b, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}
const unb = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const aadOf = (id: string, name: string) => new TextEncoder().encode(`konclave-local-v1|${id}|${name}`)
async function handOpen(id: string, name: string, raw: string, s = S): Promise<string> {
  const e = JSON.parse(raw) as { v: number; iv: string; ct: string }
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb(e.iv), additionalData: aadOf(id, name) }, await handKey(s), unb(e.ct)))
}
async function handSeal(id: string, name: string, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aadOf(id, name) }, await handKey(S), new TextEncoder().encode(text)))
  const b = (x: Uint8Array) => btoa(String.fromCharCode(...x))
  return JSON.stringify({ v: 1, iv: b(iv), ct: b(ct) })
}
const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 25)) }
const k = (id = ID) => `konclave.benef.${id}`

beforeEach(async () => {
  localStorage.clear()
  clearUnlockedShare(ID); clearReadSecret(ID)
  await deleteVault(ID).catch(() => undefined)
})
afterEach(() => vi.restoreAllMocks())

describe('the key and the migration follow S in the session', () => {
  it('(7) an open vault (no S) unlocked by its passphrase reports no list in the clear: its lists are clear by design', async () => {
    const m = await import('./vault-local')
    await saveVault(ID, data(), PASS)
    localStorage.setItem(k(), PLAIN)
    setUnlockedShare(ID, await loadVault(ID, PASS))
    expect(await m.stillInClear(ID)).toEqual([])
    expect(localStorage.getItem(k())).toBe(PLAIN)
  })
  it('(8) the passphrase path: setUnlockedShare seals what is in the clear, to the same bytes', async () => {
    await saveVault(ID, data(S), PASS)
    localStorage.setItem(k(), PLAIN)
    setUnlockedShare(ID, await loadVault(ID, PASS))
    await until(() => localStorage.getItem(k()) !== PLAIN)
    expect(await handOpen(ID, NAME, localStorage.getItem(k())!)).toBe(PLAIN)
    expect(localStorage.getItem(k())).not.toContain('Marisol')
  })

  it('(8) the passkey path: setReadSecret (S without the share) seals it too', async () => {
    localStorage.setItem(k(), PLAIN)
    setReadSecret(ID, S)
    await until(() => localStorage.getItem(k()) !== PLAIN)
    expect(await handOpen(ID, NAME, localStorage.getItem(k())!)).toBe(PLAIN)
  })

  it('(8) only session.ts starts it, and every way S enters goes through the setters', async () => {
    const { readdirSync, statSync } = await import('node:fs')
    const { join, relative, sep } = await import('node:path')
    const src = join(process.cwd(), 'src')
    const files: string[] = []
    const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (/\.tsx?$/.test(n) && !/\.test\.|\.d\.ts$/.test(n)) files.push(relative(src, p).split(sep).join('/')) } }
    walk(src)
    expect(files.filter((f) => f !== 'vault-local.ts' && /\bvaultLocalUnlocked\(/.test(codeOf(f)))).toEqual(['session.ts'])
    expect(codeOf('session.ts')).toMatch(/vaultLocalUnlocked\(/)
    expect(codeOf('unlock.ts')).toMatch(/setUnlockedShare\(/)
    expect(codeOf('passkey-unlock.ts')).toMatch(/setReadSecret\(/)
    expect(codeOf('screens/NetVault.tsx')).toMatch(/setUnlockedShare\(/)
  })

  it('(9) taking S out of the session locks the vault again', async () => {
    await saveVault(ID, data(S), PASS)
    localStorage.setItem(k(), await handSeal(ID, NAME, PLAIN))
    const { readLocal } = await import('./vault-local')
    setUnlockedShare(ID, await loadVault(ID, PASS))
    expect((await readLocal(ID, NAME)).s).toBe('ok')
    clearUnlockedShare(ID)
    expect((await readLocal(ID, NAME)).s).toBe('locked')
  })
})

describe('writes', () => {
  it('(5) two tabs (two copies of the module over one storage) adding alternately lose nothing', async () => {
    const mods = [await import('./vault-local'), await (async () => { vi.resetModules(); return import('./vault-local') })()]
    expect(mods[0]).not.toBe(mods[1])
    for (const m of mods) m.vaultLocalUnlocked(ID, S)
    const adds: Promise<unknown>[] = []
    for (let i = 0; i < 12; i++) adds.push(mods[i % 2]!.updateLocal(ID, 'benef', (cur) => [...((cur as number[] | undefined) ?? []), i]))
    expect(await Promise.all(adds)).toEqual(Array(12).fill('written'))
    const got = JSON.parse(await handOpen(ID, NAME, localStorage.getItem(k())!)) as number[]
    expect([...got].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
  })

  it('(6) many fast writes: the last one is what persists', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    const ws = Array.from({ length: 25 }, (_, i) => m.updateLocal(ID, 'benef', () => ['v', i]))
    await Promise.all(ws)
    expect(JSON.parse(await handOpen(ID, NAME, localStorage.getItem(k())!))).toEqual(['v', 24])
  })

  it('(6) a slow first write does not land after a later one', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await new Promise((r) => setTimeout(r, 100)) // let the migration pass go by
    const real = crypto.subtle.encrypt.bind(crypto.subtle)
    let first = true
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...a: Parameters<typeof real>) => {
      if (first) { first = false; await new Promise((r) => setTimeout(r, 80)) }
      return real(...a)
    })
    await Promise.all([m.updateLocal(ID, 'benef', () => ['first']), m.updateLocal(ID, 'benef', () => ['last'])])
    expect(JSON.parse(await handOpen(ID, NAME, localStorage.getItem(k())!))).toEqual(['last'])
  })

  it('(7) a write that fails leaves the clear copy, and the next unlock seals it', async () => {
    const m = await import('./vault-local')
    localStorage.setItem(k(), PLAIN)
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    m.vaultLocalUnlocked(ID, S)
    await new Promise((r) => setTimeout(r, 300))
    set.mockRestore()
    expect(localStorage.getItem(k())).toBe(PLAIN)
    m.vaultLocalUnlocked(ID, S)
    await until(() => localStorage.getItem(k()) !== PLAIN)
    expect(await handOpen(ID, NAME, localStorage.getItem(k())!)).toBe(PLAIN)
  })

  it('(7) a sealing pass that could not write says which lists it left in the clear, and stops saying it once they are sealed', async () => {
    const m = await import('./vault-local')
    localStorage.setItem(k(), PLAIN)
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    m.vaultLocalUnlocked(ID, S)
    expect(await m.stillInClear(ID)).toEqual(['benef'])
    set.mockRestore()
    m.vaultLocalUnlocked(ID, S)
    expect(await m.stillInClear(ID)).toEqual([])
    expect(await handOpen(ID, NAME, localStorage.getItem(k())!)).toBe(PLAIN)
  })

  it('(7) nothing is reported for a vault whose key is not in this session, nor once it locks', async () => {
    const m = await import('./vault-local')
    m.vaultLocalLocked(ID) // the module outlives a test: start with no key for this vault
    localStorage.setItem(k(), PLAIN)
    expect(await m.stillInClear(ID)).toEqual([])
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    m.vaultLocalUnlocked(ID, S)
    expect(await m.stillInClear(ID)).toEqual(['benef'])
    set.mockRestore()
    m.vaultLocalLocked(ID)
    expect(await m.stillInClear(ID)).toEqual([])
  })

  it('(7) a full storage on one list reports that list only, and sealAgain seals it once there is room', async () => {
    const m = await import('./vault-local')
    m.vaultLocalLocked(ID)
    const RECENT = `konclave.recentPayees.${ID}`
    localStorage.setItem(k(), PLAIN)
    localStorage.setItem(RECENT, '["u1x"]')
    const real = Storage.prototype.setItem
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, v: string) {
      if (key === RECENT) throw new DOMException('full', 'QuotaExceededError')
      return real.call(this, key, v)
    })
    m.vaultLocalUnlocked(ID, S)
    expect(await m.stillInClear(ID)).toEqual(['recent'])
    expect(await handOpen(ID, NAME, localStorage.getItem(k())!)).toBe(PLAIN)
    set.mockRestore()
    expect(await m.sealAgain(ID)).toEqual([])
    expect(await handOpen(ID, 'recent', localStorage.getItem(RECENT)!)).toBe('["u1x"]')
  })

  it('(7) sealAgain for a vault that locks while the pass runs says it did not try, not what is left', async () => {
    const m = await import('./vault-local')
    m.vaultLocalLocked(ID)
    localStorage.setItem(k(), PLAIN)
    m.vaultLocalUnlocked(ID, S)
    const pass = m.sealAgain(ID)
    m.vaultLocalLocked(ID)
    expect(await pass).toBeNull()
  })

  it('(7) a pass that starts after the vault locked touches nothing, the draft included', async () => {
    // sealAgain queues its pass behind the one already running; if the vault locks in between, that
    // pass must not move a clear draft from storage into memory the lock has just emptied.
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await m.stillInClear(ID)
    const DRAFT = `konclave.folha.rascunho.${ID}`
    localStorage.setItem(DRAFT, JSON.stringify({ rows: [] }))
    const pass = m.sealAgain(ID)
    m.vaultLocalLocked(ID)
    expect(await pass).toBeNull()
    await new Promise((r) => setTimeout(r, 50))
    expect(localStorage.getItem(DRAFT)).toBe(JSON.stringify({ rows: [] }))
  })

  it('(7) sealAgain does nothing for a vault whose key is not in this session, and says it did not try', async () => {
    const m = await import('./vault-local')
    m.vaultLocalLocked(ID)
    const RECENT = `konclave.recentPayees.${ID}`
    localStorage.setItem(k(), PLAIN)
    localStorage.setItem(RECENT, 'not json')
    expect(await m.sealAgain(ID)).toBeNull()
    expect(localStorage.getItem(k())).toBe(PLAIN)
    expect(localStorage.getItem(RECENT)).toBe('not json')
    expect(localStorage.getItem(`konclave.unreadable.recent.${ID}`)).toBeNull()
  })

  it('(7) the pass is said to have ended only once every list\'s pass has, the one that failed first included', async () => {
    const m = await import('./vault-local')
    m.vaultLocalLocked(ID)
    const RECENT = `konclave.recentPayees.${ID}`
    localStorage.setItem(k(), PLAIN)
    localStorage.setItem(RECENT, '["u1x"]')
    const real = Storage.prototype.setItem
    // The recent list's turn is held until the beneficiaries' write has failed and the next task has come.
    let release!: () => void
    const held = new Promise<void>((r) => { release = r })
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, v: string) {
      if (key === k()) { setTimeout(release, 0); throw new DOMException('full', 'QuotaExceededError') }
      return real.call(this, key, v)
    })
    Object.defineProperty(navigator, 'locks', { configurable: true, value: {
      request: (name: string, run: () => Promise<unknown>) => (name === `konclave-local:${RECENT}` ? held.then(run) : run()),
    } })
    try {
      m.vaultLocalUnlocked(ID, S)
      // An answer given when the first list failed would still count the recent list, its pass not yet run.
      expect(await m.stillInClear(ID)).toEqual(['benef'])
      expect(await handOpen(ID, 'recent', localStorage.getItem(RECENT)!)).toBe('["u1x"]')
    } finally {
      delete (navigator as { locks?: unknown }).locks
      set.mockRestore()
    }
  })

  it('(7) an envelope that does not open is moved aside, read as unreadable, and never overwritten', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    const bad = JSON.stringify({ v: 1, iv: btoa('x'.repeat(12)), ct: btoa('y'.repeat(40)) })
    localStorage.setItem(k(), bad)
    expect((await m.readLocal(ID, NAME)).s).toBe('unreadable')
    expect(localStorage.getItem(`konclave.unreadable.benef.${ID}`)).toBe(bad)
    expect(localStorage.getItem(k())).toBeNull()
    // a second bad value does not overwrite the first one kept aside, and stays where it is: no write over it
    const bad2 = JSON.stringify({ v: 1, iv: btoa('z'.repeat(12)), ct: btoa('q'.repeat(40)) })
    localStorage.setItem(k(), bad2)
    expect(await m.updateLocal(ID, 'benef', () => ['new'])).toBe('unreadable')
    expect(localStorage.getItem(k())).toBe(bad2)
    expect(localStorage.getItem(`konclave.unreadable.benef.${ID}`)).toBe(bad)
  })

  it('(7) an envelope of another vault (other AAD) does not open here', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    localStorage.setItem(k(), await handSeal(OTHER, NAME, PLAIN))
    expect((await m.readLocal(ID, NAME)).s).toBe('unreadable')
  })
})

describe('one list of per-vault keys', () => {
  it('(12) removing a vault deletes the envelope and the quarantine; the sweep finds a vault by either', () => {
    localStorage.setItem(k(), '{"v":1}')
    localStorage.setItem(`konclave.unreadable.benef.${ID}`, 'x')
    localStorage.setItem(k(OTHER), '{"v":1}')
    expect([...tracedVaultIds([`konclave.unreadable.benef.${ID}`])]).toEqual([ID])
    clearVaultTraces(ID)
    expect(Object.keys(localStorage).filter((x) => x.includes(ID))).toEqual([])
    expect(localStorage.getItem(k(OTHER))).not.toBeNull()
  })

  it('(12) the files that touch localStorage are a list; shrinking it is what is left of #868', async () => {
    const { readdirSync, statSync } = await import('node:fs')
    const { join, relative, sep } = await import('node:path')
    const src = join(process.cwd(), 'src')
    const files: string[] = []
    const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (/\.tsx?$/.test(n) && !/\.test\.|\.d\.ts$/.test(n)) files.push(relative(src, p).split(sep).join('/')) } }
    walk(src)
    const touching = files.filter((f) => /\b(?:localStorage|sessionStorage)\b/.test(codeOf(f))).sort()
    expect(touching).toEqual([
      'backup-checked.ts', 'helper.ts', 'i18n/index.tsx', 'net.ts', 'prf-store.ts', 'price.ts',
      'remove-vault.ts', 'screens/Dashboard.tsx', 'seen-store.ts', 'service-url.ts', 'shown-vault.ts', 'signed-record.ts',
      'sweep-removed.ts', 'theme.ts', 'vault-local.ts', 'vault-status.ts',
    ])
    // The book is not reached around the door.
    for (const f of ['api.ts', 'storage.ts']) expect(codeOf(f), f).not.toMatch(/localStorage\.[a-zA-Z]+\([^)]*(?:benef|beneficiariesKey)/)
  })
})

describe('what is set aside, and what a seal is made of', () => {
  it('(1) while a set-aside copy exists, a read answers unreadable and a write is refused: never absent', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    localStorage.setItem(k(), JSON.stringify({ v: 1, iv: btoa('x'.repeat(12)), ct: btoa('y'.repeat(40)) }))
    expect((await m.readLocal(ID, NAME)).s).toBe('unreadable')
    expect((await m.readLocal(ID, NAME)).s).toBe('unreadable')
    expect(await m.updateLocal(ID, 'benef', () => ['x'])).toBe('unreadable')
    expect((await m.readSealed(S, ID, NAME)).s).toBe('unreadable')
  })

  it('(2) any object that is not a v1 envelope is unreadable on a protected vault, and kept aside', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    const v2 = JSON.stringify({ v: 2, iv: 'a', ct: 'b' })
    localStorage.setItem(k(), v2)
    expect((await m.readLocal(ID, NAME)).s).toBe('unreadable')
    expect(await handOpen(ID, NAME, localStorage.getItem(`konclave.unreadable.benef.${ID}`)!)).toBe(v2)
    localStorage.removeItem(`konclave.unreadable.benef.${ID}`)
    const damaged = JSON.stringify({ v: 1, iv: 7, ct: 'b' })
    localStorage.setItem(k(), damaged)
    expect((await m.readLocal(ID, NAME)).s).toBe('unreadable')
  })

  it('(2) the migration does not seal an object that is not a list as if it were the book', async () => {
    const odd = JSON.stringify({ v: 2, note: 'not a list' })
    localStorage.setItem(k(), odd)
    setReadSecret(ID, S)
    await until(() => localStorage.getItem(k()) === null)
    expect(await handOpen(ID, NAME, localStorage.getItem(`konclave.unreadable.benef.${ID}`)!)).toBe(odd)
  })

  it('(10) two writes of the same value use different IVs', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await m.updateLocal(ID, 'benef', () => ['same'])
    const a = JSON.parse(localStorage.getItem(k())!) as { iv: string; ct: string }
    await m.updateLocal(ID, 'benef', () => ['same'])
    const b = JSON.parse(localStorage.getItem(k())!) as { iv: string; ct: string }
    expect(a.iv).not.toBe(b.iv)
    expect(a.ct).not.toBe(b.ct)
  })

  it('(10) a clear value that is not JSON is set aside by the migration, not deleted', async () => {
    localStorage.setItem(k(), 'not json at all')
    setReadSecret(ID, S)
    await until(() => localStorage.getItem(k()) === null)
    expect(await handOpen(ID, NAME, localStorage.getItem(`konclave.unreadable.benef.${ID}`)!)).toBe('not json at all')
  })

  it('(8) the sealed keys are named only in vault-local.ts', async () => {
    const { readdirSync, statSync } = await import('node:fs')
    const { join, relative, sep } = await import('node:path')
    const src = join(process.cwd(), 'src')
    const files: string[] = []
    const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (/\.tsx?$/.test(n) && !/\.test\.|\.d\.ts$/.test(n)) files.push(relative(src, p).split(sep).join('/')) } }
    walk(src)
    const named = files.filter((f) => /vaultKey\(\s*'benef'|unreadableKey\(|beneficiariesKey/.test(codeOf(f))).sort()
    expect(named).toEqual(['vault-local.ts'])
  })
})

describe('what counts as sealed', () => {
  const aside = `konclave.unreadable.benef.${ID}`
  const b64 = (x: Uint8Array) => btoa(String.fromCharCode(...x))
  const shaped = (extra: Record<string, unknown> = {}, ivLen = 12) => JSON.stringify({ v: 1, iv: b64(new Uint8Array(ivLen).fill(7)), ct: b64(new Uint8Array(40).fill(9)), ...extra })

  it('(11) a value with more than v, iv and ct is not taken as sealed: the unlock does not leave it in the clear', async () => {
    const raw = shaped({ book: JSON.parse(PLAIN) as unknown })
    localStorage.setItem(k(), raw)
    setReadSecret(ID, S)
    await until(() => localStorage.getItem(k()) === null)
    expect(localStorage.getItem(aside)).not.toContain('Marisol')
    expect(await handOpen(ID, NAME, localStorage.getItem(aside)!)).toBe(raw)
  })

  it.each([11, 13, 16])('(11) an iv of %i bytes is not taken as sealed', async (ivLen) => {
    const m = await import('./vault-local')
    const raw = shaped({}, ivLen)
    localStorage.setItem(k(), raw)
    m.vaultLocalUnlocked(ID, S)
    await until(() => localStorage.getItem(k()) === null)
    expect(await handOpen(ID, NAME, localStorage.getItem(aside)!)).toBe(raw)
  })

  it('(11) a ct too short to hold the tag is not taken as sealed', async () => {
    const m = await import('./vault-local')
    const raw = JSON.stringify({ v: 1, iv: b64(new Uint8Array(12).fill(7)), ct: 'Marisol Quintana u1abc' })
    localStorage.setItem(k(), raw)
    m.vaultLocalUnlocked(ID, S)
    await until(() => localStorage.getItem(k()) === null)
    expect(localStorage.getItem(aside)).not.toContain('Marisol')
    expect(await handOpen(ID, NAME, localStorage.getItem(aside)!)).toBe(raw)
  })

  const iv12 = b64(new Uint8Array(12).fill(7))
  const ct40 = b64(new Uint8Array(40).fill(9))
  it.each([
    ['v as a string', { v: '1', iv: iv12, ct: ct40 }],
    ['v as true', { v: true, iv: iv12, ct: ct40 }],
    ['iv as a list', { v: 1, iv: [iv12], ct: ct40 }],
    ['ct as a list', { v: 1, iv: iv12, ct: [ct40] }],
    ['ct not base64', { v: 1, iv: iv12, ct: ct40.replace(/.$/, '_') + '-_-_' }],
  ])('(11) %s is not taken as sealed', async (_label, shape) => {
    const m = await import('./vault-local')
    const raw = JSON.stringify(shape)
    localStorage.setItem(k(), raw)
    m.vaultLocalUnlocked(ID, S)
    await until(() => localStorage.getItem(k()) === null)
    expect(await handOpen(ID, NAME, localStorage.getItem(aside)!)).toBe(raw)
  })

  it('(11) a sealed empty value, the shortest one there is, is still taken as sealed', async () => {
    const m = await import('./vault-local')
    const e = await handSeal(ID, NAME, '')
    expect(atob((JSON.parse(e) as { ct: string }).ct).length).toBe(16)
    localStorage.setItem(aside, e)
    m.vaultLocalUnlocked(ID, S)
    expect(await m.stillInClear(ID)).toEqual([])
    expect(localStorage.getItem(aside)).toBe(e)
  })

  it('(11) a sealed value that opens is still read: the shape check does not refuse a good one', async () => {
    const m = await import('./vault-local')
    localStorage.setItem(k(), await handSeal(ID, NAME, PLAIN))
    m.vaultLocalUnlocked(ID, S)
    expect(await m.readLocal(ID, NAME)).toEqual({ s: 'ok', value: JSON.parse(PLAIN) as unknown })
  })

  it('(12) a backup copy kept aside is sealed under its S unless it opens under it', async () => {
    const m = await import('./vault-local')
    const raw = shaped({ book: JSON.parse(PLAIN) as unknown })
    await m.keepAside(S, ID, NAME, raw)
    expect(localStorage.getItem(aside)).not.toContain('Marisol')
    expect(await handOpen(ID, NAME, localStorage.getItem(aside)!)).toBe(raw)
    localStorage.removeItem(aside)
    const foreign = shaped()
    await m.keepAside(S, ID, NAME, foreign)
    expect(await handOpen(ID, NAME, localStorage.getItem(aside)!)).toBe(foreign)
  })

  it('(12) a backup copy that opens under its S is kept as it is', async () => {
    const m = await import('./vault-local')
    const good = await handSeal(ID, NAME, 'not the book')
    await m.keepAside(S, ID, NAME, good)
    expect(localStorage.getItem(aside)).toBe(good)
  })
})

describe('each slot is sealed on its own', () => {
  it('(13) when the value in place cannot be written, the copy set aside is still sealed', async () => {
    const aside = `konclave.unreadable.benef.${ID}`
    localStorage.setItem(k(), PLAIN)
    localStorage.setItem(aside, PLAIN)
    const real = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === k()) throw new DOMException('full', 'QuotaExceededError')
      real.call(this, key, value)
    })
    setReadSecret(ID, S)
    await until(() => localStorage.getItem(aside) !== PLAIN)
    expect(localStorage.getItem(aside)).not.toContain('Marisol')
    expect(await handOpen(ID, NAME, localStorage.getItem(aside)!)).toBe(PLAIN)
    expect(localStorage.getItem(k())).toBe(PLAIN) // the full quota leaves the one in place, as before
    expect(await stillInClear(ID)).toEqual(['benef']) // and it is still said
  })

  // Keeps the order of the two slots: the copy set aside is written after the one in place, and its refusal does not undo it.
  it('(14) when the copy set aside cannot be written, the value in place is still sealed', async () => {
    const aside = `konclave.unreadable.benef.${ID}`
    const other = JSON.stringify([{ id: 'p2', name: 'Teodoro Aside', address: 'u1def', memo: '', is_public: false }])
    localStorage.setItem(k(), PLAIN)
    localStorage.setItem(aside, other)
    const real = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === aside) throw new DOMException('full', 'QuotaExceededError')
      real.call(this, key, value)
    })
    setReadSecret(ID, S)
    await until(() => localStorage.getItem(k()) !== PLAIN)
    expect(await handOpen(ID, NAME, localStorage.getItem(k())!)).toBe(PLAIN)
    expect(localStorage.getItem(aside)).toBe(other) // the full quota leaves the copy aside as it was
    expect(await stillInClear(ID)).toEqual(['benef'])
  })
})

describe('the sealing helper', () => {
  const ASIDE = `konclave.unreadable.benef.${ID}`
  it('(11) a value whose aside slot is taken is not reported after the pass', async () => {
    const m = await import('./vault-local')
    m.vaultLocalLocked(ID)
    localStorage.setItem(ASIDE, 'earlier')
    localStorage.setItem(k(), 'not json at all') // its aside slot is taken, so it stays where it is
    m.vaultLocalUnlocked(ID, S)
    expect(await m.stillInClear(ID)).toEqual([])
    expect(await m.sealAgain(ID)).toEqual([])
    expect(await handOpen(ID, NAME, localStorage.getItem(ASIDE)!)).toBe('earlier')
    expect(await handOpen(ID, NAME, localStorage.getItem(k())!)).toBe('not json at all')
  })
  it('(11) a value the storage had no room to seal is reported, and stays', async () => {
    const m = await import('./vault-local')
    m.vaultLocalLocked(ID)
    localStorage.setItem(ASIDE, 'not json at all')
    const real = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === ASIDE) throw new DOMException('full', 'QuotaExceededError')
      return real.call(this, key, value)
    })
    try {
      m.vaultLocalUnlocked(ID, S)
      expect(await m.stillInClear(ID)).toEqual(['benef'])
      expect(localStorage.getItem(ASIDE)).toBe('not json at all')
    } finally { spy.mockRestore() }
    expect(await m.sealAgain(ID)).toEqual([])
  })
  it('(11) a value set aside reads back to the same bytes', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    const odd = JSON.stringify({ v: 2, note: 'not a list' })
    localStorage.setItem(k(), odd)
    expect((await m.readLocal(ID, NAME)).s).toBe('unreadable')
    const kept = localStorage.getItem(ASIDE)!
    expect(kept).not.toBe(odd)
    expect(await handOpen(ID, NAME, kept)).toBe(odd)
    expect((await m.readLocal(ID, NAME)).s).toBe('unreadable')
  })
  it('(11) a value set aside before the unlock reads back after it', async () => {
    localStorage.setItem(ASIDE, 'not json at all')
    setReadSecret(ID, S)
    await until(() => localStorage.getItem(ASIDE) !== 'not json at all')
    const kept = localStorage.getItem(ASIDE)!
    expect(await handOpen(ID, NAME, kept)).toBe('not json at all')
  })
  it('(11) an envelope that did not open is kept as it came, not wrapped again', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    const bad = JSON.stringify({ v: 1, iv: btoa('x'.repeat(12)), ct: btoa('y'.repeat(40)) })
    localStorage.setItem(k(), bad)
    expect((await m.readLocal(ID, NAME)).s).toBe('unreadable')
    expect(localStorage.getItem(ASIDE)).toBe(bad)
    await m.sealAgain(ID)
    expect(localStorage.getItem(ASIDE)).toBe(bad)
  })
  it('(11) a value left in place when the aside slot is taken reads back', async () => {
    const m = await import('./vault-local')
    m.vaultLocalLocked(ID)
    localStorage.setItem(ASIDE, await handSeal(ID, NAME, 'earlier'))
    localStorage.setItem(k(), 'not json at all')
    m.vaultLocalUnlocked(ID, S)
    expect(await m.sealAgain(ID)).toEqual([])
    const here = localStorage.getItem(k())!
    expect(here).not.toBe('not json at all')
    expect(await handOpen(ID, NAME, here)).toBe('not json at all')
    expect(await m.stillInClear(ID)).toEqual([])
    expect((await m.readLocal(ID, NAME)).s).toBe('unreadable')
  })
  const holdingEncrypt = () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const real = crypto.subtle.encrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...a: Parameters<typeof real>) => { await gate; return real(...a) })
    return release
  }
  const odd = JSON.stringify({ v: 2, note: 'not a list' })
  it('(11) a value rewritten while the seal is awaited is not moved, and the new value is not overwritten', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await m.stillInClear(ID) // the unlock's own pass has ended
    const release = holdingEncrypt()
    localStorage.setItem(k(), odd)
    const reading = m.readLocal(ID, NAME)
    await new Promise((r) => setTimeout(r, 30))
    localStorage.setItem(k(), 'rewritten meanwhile') // another tab, during the wait
    release()
    await reading
    expect(localStorage.getItem(k())).toBe('rewritten meanwhile')
    expect(localStorage.getItem(ASIDE)).toBeNull()
  })
  it('(11) a value let go of while the seal is awaited does not come back', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await m.stillInClear(ID)
    const release = holdingEncrypt()
    localStorage.setItem(k(), odd)
    const reading = m.readLocal(ID, NAME)
    await new Promise((r) => setTimeout(r, 30))
    localStorage.removeItem(k())
    release()
    await reading
    expect([localStorage.getItem(k()), localStorage.getItem(ASIDE)]).toEqual([null, null])
  })
  it('(11) the copy a backup carries reads back under the vault key', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    localStorage.setItem(k(), 'not json at all')
    await m.readLocal(ID, NAME)
    const held = m.heldAside(ID, NAME)!
    expect(held).not.toContain('not json at all')
    expect(await handOpen(ID, NAME, held)).toBe('not json at all')
  })
  it('(11) a seal that does not open back to the same bytes is not written: the clear copy stays and is reported', async () => {
    const m = await import('./vault-local')
    m.vaultLocalLocked(ID)
    localStorage.setItem(k(), PLAIN)
    const real = crypto.subtle.decrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...a: Parameters<typeof real>) => {
      await real(...a)
      return new TextEncoder().encode('not what was sealed').buffer // the check back reads another text
    })
    m.vaultLocalUnlocked(ID, S)
    expect(await m.stillInClear(ID)).toEqual(['benef'])
    expect(localStorage.getItem(k())).toBe(PLAIN)
  })
  it('(11) a value set aside that is let go of while its seal is awaited does not come back sealed', async () => {
    const m = await import('./vault-local')
    m.vaultLocalLocked(ID)
    localStorage.setItem(ASIDE, 'not json at all')
    const release = holdingEncrypt()
    m.vaultLocalUnlocked(ID, S)
    await new Promise((r) => setTimeout(r, 30))
    localStorage.removeItem(ASIDE) // another tab lets it go, during the wait
    release()
    expect(await m.stillInClear(ID)).toEqual([])
    expect(localStorage.getItem(ASIDE)).toBeNull()
  })
})

describe('the refusal a change function can make', () => {
  it('(2) REFUSE over a valid list writes nothing and answers unreadable', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await m.updateLocal(ID, 'benef', () => ['keep'])
    const before = localStorage.getItem(k())
    expect(await m.updateLocal(ID, 'benef', () => m.REFUSE)).toBe('unreadable')
    expect(localStorage.getItem(k())).toBe(before)
  })
})

describe('order of writes', () => {
  it('two writes made in order land in order even when the first one is slower to learn the vault is open', async () => {
    const ID2 = 'e5'.repeat(32)
    await saveVault(ID2, { ...data(), groupKey: new Uint8Array(32).fill(0xe5) }, PASS) // an open vault: no key in the session, the record decides
    const storage = await import('./storage')
    const real = storage.readVaults
    let first = true
    vi.spyOn(storage, 'readVaults').mockImplementation(async () => {
      if (first) { first = false; await new Promise((r) => setTimeout(r, 80)) }
      return real()
    })
    const m = await import('./vault-local')
    const a = m.updateLocal(ID2, 'recent', () => ['first'])
    const b = m.updateLocal(ID2, 'recent', () => ['last'])
    expect(await Promise.all([a, b])).toEqual(['written', 'written'])
    expect(JSON.parse(localStorage.getItem(`konclave.recentPayees.${ID2}`)!)).toEqual(['last'])
  })
})

describe('letting go of what does not open, at the member\'s word', () => {
  const ASIDE = `konclave.unreadable.benef.${ID}`
  it('(12) the copy set aside goes, the next read is empty and an add is written', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    localStorage.setItem(ASIDE, JSON.stringify({ v: 1, iv: btoa('x'.repeat(12)), ct: btoa('y'.repeat(40)) }))
    expect((await m.readLocal(ID, NAME)).s).toBe('unreadable')
    expect(await m.discardUnreadable(ID, NAME)).toBe('discarded')
    expect(localStorage.getItem(ASIDE)).toBeNull()
    expect((await m.readLocal(ID, NAME)).s).toBe('absent')
    expect(await m.updateLocal(ID, NAME, () => ['one'])).toBe('written')
  })
  it('(12) with the aside slot taken, the value in place that does not open goes too, and nothing comes back', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    localStorage.setItem(ASIDE, await handSeal(ID, NAME, 'earlier'))
    localStorage.setItem(k(), await handSeal(ID, NAME, JSON.stringify({ v: 2, note: 'later' })))
    expect(await m.discardUnreadable(ID, NAME)).toBe('discarded')
    expect([localStorage.getItem(ASIDE), localStorage.getItem(k())]).toEqual([null, null])
    expect((await m.readLocal(ID, NAME)).s).toBe('absent')
  })
  it('(12) a book that opens is never let go of, and a copy beside it is not touched', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await m.updateLocal(ID, NAME, () => ['kept'])
    const book = localStorage.getItem(k())
    localStorage.setItem(ASIDE, 'earlier')
    expect(await m.discardUnreadable(ID, NAME)).toBe('nothing')
    expect(localStorage.getItem(k())).toBe(book)
    expect(localStorage.getItem(ASIDE)).not.toBeNull()
    expect((await m.readLocal(ID, NAME)).s).toBe('ok')
  })
  it('(12) a copy set aside that opens to a list is not let go of', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    const list = await handSeal(ID, NAME, JSON.stringify(['p']))
    localStorage.setItem(ASIDE, list)
    expect(await m.discardUnreadable(ID, NAME)).toBe('restored')
    expect(await handOpen(ID, NAME, localStorage.getItem(k())!)).toBe(JSON.stringify(['p'])) // back in place
  })
  it('(12) a copy set aside that opens to something other than a list is let go of, sealed or in the clear', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    localStorage.setItem(ASIDE, await handSeal(ID, NAME, JSON.stringify({ v: 2, list: ['p'] })))
    expect(await m.discardUnreadable(ID, NAME)).toBe('discarded')
    expect(localStorage.getItem(ASIDE)).toBeNull()
    localStorage.setItem(ASIDE, JSON.stringify({ list: ['p'] }))
    expect(await m.discardUnreadable(ID, NAME)).toBe('discarded')
    expect(localStorage.getItem(ASIDE)).toBeNull()
  })
  it('(12) with nothing in place, a copy that opens to a list goes back in place, and the list opens', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await m.stillInClear(ID)
    localStorage.setItem(ASIDE, await handSeal(ID, NAME, JSON.stringify(['p'])))
    expect((await m.readLocal(ID, NAME)).s).toBe('unreadable')
    expect(await m.discardUnreadable(ID, NAME)).toBe('restored')
    expect(localStorage.getItem(ASIDE)).toBeNull()
    expect(await m.readLocal(ID, NAME)).toEqual({ s: 'ok', value: ['p'] })
    expect(await m.updateLocal(ID, NAME, (cur) => [...(cur as string[]), 'q'])).toBe('written')
  })
  it('(12) a value in place that does not open, beside a copy that opens to a list, gives way to the list', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await m.stillInClear(ID)
    const bad = JSON.stringify({ v: 1, iv: btoa('x'.repeat(12)), ct: btoa('y'.repeat(40)) })
    localStorage.setItem(ASIDE, await handSeal(ID, NAME, JSON.stringify(['p']))); localStorage.setItem(k(), bad)
    expect(await m.discardUnreadable(ID, NAME)).toBe('restored')
    expect(localStorage.getItem(ASIDE)).toBeNull()
    expect(await m.readLocal(ID, NAME)).toEqual({ s: 'ok', value: ['p'] })
  })
  it('(12) a list that would replace the value in place touches nothing when that value changed since it was read', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await m.stillInClear(ID)
    const bad = JSON.stringify({ v: 1, iv: btoa('x'.repeat(12)), ct: btoa('y'.repeat(40)) })
    const list = await handSeal(ID, NAME, JSON.stringify(['p']))
    localStorage.setItem(ASIDE, list); localStorage.setItem(k(), bad)
    const real = crypto.subtle.decrypt.bind(crypto.subtle)
    let calls = 0
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...a: Parameters<typeof real>) => {
      if (++calls === 2) localStorage.setItem(k(), 'written by another tab') // while the copy is tried
      return real(...a)
    })
    expect(await m.discardUnreadable(ID, NAME)).toBe('nothing')
    expect([localStorage.getItem(k()), localStorage.getItem(ASIDE)]).toEqual(['written by another tab', list])
  })
  it('(12) a put-back the storage refuses answers failed and leaves the copy set aside where it is', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await m.stillInClear(ID)
    const list = await handSeal(ID, NAME, JSON.stringify(['p']))
    localStorage.setItem(ASIDE, list)
    const real = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === k()) throw new DOMException('full', 'QuotaExceededError')
      return real.call(this, key, value)
    })
    try { expect(await m.discardUnreadable(ID, NAME)).toBe('failed') } finally { spy.mockRestore() }
    expect([localStorage.getItem(ASIDE), localStorage.getItem(k())]).toEqual([list, null])
    expect(await m.discardUnreadable(ID, NAME)).toBe('restored') // once there is room, the list comes back
    expect(await m.readLocal(ID, NAME)).toEqual({ s: 'ok', value: ['p'] })
  })
  it('(12) the aside slot that changed while the copy was tried is not moved', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await m.stillInClear(ID)
    const list = await handSeal(ID, NAME, JSON.stringify(['p']))
    localStorage.setItem(ASIDE, list)
    const real = crypto.subtle.decrypt.bind(crypto.subtle)
    let calls = 0
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...a: Parameters<typeof real>) => {
      if (++calls === 1) localStorage.setItem(ASIDE, 'changed by another tab') // while the copy is tried
      return real(...a)
    })
    await m.discardUnreadable(ID, NAME)
    expect([localStorage.getItem(k()), localStorage.getItem(ASIDE)]).toEqual([null, 'changed by another tab'])
  })
  it('(12) a copy set aside that reads as a list goes back in place and the pass has nothing left to do', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await m.stillInClear(ID)
    localStorage.setItem(ASIDE, JSON.stringify(['p']))
    expect(await m.discardUnreadable(ID, NAME)).toBe('restored')
    expect(localStorage.getItem(ASIDE)).toBeNull()
    expect(await handOpen(ID, NAME, localStorage.getItem(k())!)).toBe(JSON.stringify(['p']))
    expect(await m.stillInClear(ID)).toEqual([])
    expect(await m.readLocal(ID, NAME)).toEqual({ s: 'ok', value: ['p'] })
  })
  it('(12) a sealing step that does not check out answers failed, the copy stays aside and nothing is put in place', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await m.stillInClear(ID)
    localStorage.setItem(ASIDE, JSON.stringify(['p']))
    const real = crypto.subtle.decrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...a: Parameters<typeof real>) => {
      await real(...a)
      return new TextEncoder().encode('not what was sealed').buffer // the check back reads another text
    })
    expect(await m.discardUnreadable(ID, NAME)).toBe('failed')
    expect([localStorage.getItem(ASIDE), localStorage.getItem(k())]).toEqual([JSON.stringify(['p']), null])
  })
  it('(12) a list set aside that the storage refuses to put back answers failed and stays aside', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await m.stillInClear(ID)
    localStorage.setItem(ASIDE, JSON.stringify(['p']))
    const real = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === k()) throw new DOMException('full', 'QuotaExceededError')
      return real.call(this, key, value)
    })
    try { expect(await m.discardUnreadable(ID, NAME)).toBe('failed') } finally { spy.mockRestore() }
    expect([localStorage.getItem(ASIDE), localStorage.getItem(k())]).toEqual([JSON.stringify(['p']), null])
  })
  it('(12) on an open vault a list set aside goes back as it lies, and one the storage refuses stays aside', async () => {
    const m = await import('./vault-local')
    const ID2 = 'e5'.repeat(32) // a vault with no key in this module's session
    await saveVault(ID2, { ...data(), groupKey: new Uint8Array(32).fill(0xe5) }, PASS) // an open vault: the record decides
    const A2 = `konclave.unreadable.benef.${ID2}`
    const K2 = k(ID2)
    localStorage.setItem(A2, JSON.stringify(['p']))
    const real = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === K2) throw new DOMException('full', 'QuotaExceededError')
      return real.call(this, key, value)
    })
    try { expect(await m.discardUnreadable(ID2, NAME)).toBe('failed') } finally { spy.mockRestore() }
    expect([localStorage.getItem(A2), localStorage.getItem(K2)]).toEqual([JSON.stringify(['p']), null])
    expect(await m.discardUnreadable(ID2, NAME)).toBe('restored')
    expect([localStorage.getItem(A2), localStorage.getItem(K2)]).toEqual([null, JSON.stringify(['p'])])
  })
  it('(12) a value in place that changed since it was read is not removed', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    await m.stillInClear(ID)
    const bad = JSON.stringify({ v: 1, iv: btoa('x'.repeat(12)), ct: btoa('y'.repeat(40)) })
    localStorage.setItem(ASIDE, bad); localStorage.setItem(k(), bad)
    const real = crypto.subtle.decrypt.bind(crypto.subtle)
    let calls = 0
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...a: Parameters<typeof real>) => {
      if (++calls === 2) localStorage.setItem(k(), 'written by another tab') // while the copy is tried
      return real(...a)
    })
    await m.discardUnreadable(ID, NAME)
    expect(localStorage.getItem(k())).toBe('written by another tab')
  })
  it('(12) a slot that changed since it was read is not removed', async () => {
    const m = await import('./vault-local')
    m.vaultLocalUnlocked(ID, S)
    const bad = JSON.stringify({ v: 1, iv: btoa('x'.repeat(12)), ct: btoa('y'.repeat(40)) })
    localStorage.setItem(ASIDE, bad)
    await m.stillInClear(ID)
    const real = crypto.subtle.decrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...a: Parameters<typeof real>) => {
      localStorage.setItem(ASIDE, 'changed by another tab') // another tab, while the copy is tried
      return real(...a)
    })
    await m.discardUnreadable(ID, NAME)
    expect(localStorage.getItem(ASIDE)).toBe('changed by another tab')
  })
  it('(12) locked: nothing is let go of and nothing is touched', async () => {
    const m = await import('./vault-local')
    await saveVault(ID, data(S), PASS)
    m.vaultLocalLocked(ID)
    const aside = JSON.stringify({ v: 1, iv: btoa('x'.repeat(12)), ct: btoa('y'.repeat(40)) })
    localStorage.setItem(ASIDE, aside)
    localStorage.setItem(k(), 'not json at all')
    expect(await m.discardUnreadable(ID, NAME)).toBe('locked')
    expect([localStorage.getItem(ASIDE), localStorage.getItem(k())]).toEqual([aside, 'not json at all'])
  })
})
