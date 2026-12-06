// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The discard of saved people through the api, on a protected vault, with the real storage.
vi.hoisted(() => { vi.stubEnv('VITE_HELPER_BASE', 'https://helper.test') })
vi.setConfig({ testTimeout: 60_000 })

import { saveVault, loadVault, exportVault, deleteVault, type VaultData } from './storage'
import { readPeople, discardUnreadablePeople, setSelectedVault, getSelectedVault } from './api'
import { setUnlockedShare, clearUnlockedShare } from './session'
import { loadWasmForTest } from './test-wasm'

// The export and the import ask the format registry, which lives in the WASM (#642).
beforeAll(loadWasmForTest)

vi.mock('./share-check', () => ({ assertShareIsThisSeats: async () => {} }))

const GK = 'c3'.repeat(32)
const PASS = 'a long passphrase for tests'
const S = new Uint8Array(32).fill(0x5a)
const BOOK = [{ id: 'p1', name: 'Marisol Quintana', address: 'u1' + 'q'.repeat(76), memo: '', is_public: false }]
const base = (): VaultData => ({
  name: 'v', governance: 'quorum', myName: 'Alice', creatorName: 'Alice', accessSecret: S,
  groupKey: new Uint8Array(32).fill(0xc3), address: 'u1vault', roster: ['Alice', 'Bob'], sealedShare: new TextEncoder().encode(JSON.stringify({ kp: 'x', pubkeys: 'y', seat: 1, n: 2, t: 2 })),
})
const bookKey = `konclave.benef.${GK}`
const asideKey = `konclave.unreadable.benef.${GK}`
async function handSeal(text: string): Promise<string> {
  const b = await crypto.subtle.importKey('raw', S as BufferSource, 'HKDF', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('konclave-local-v1') }, b, { name: 'AES-GCM', length: 256 }, false, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(`konclave-local-v1|${GK}|benef`) }, key, new TextEncoder().encode(text)))
  const e = (x: Uint8Array) => btoa(String.fromCharCode(...x))
  return JSON.stringify({ v: 1, iv: e(iv), ct: e(ct) })
}
// Rewrites the payload of a real export by hand (PBKDF2 + AES-GCM), to make a backup of another shape.
async function rewriteBundle(bundle: Awaited<ReturnType<typeof exportVault>>, edit: (p: Record<string, unknown>) => void) {
  const unh = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)))
  const hx = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(PASS), 'PBKDF2', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: unh(bundle.salt), iterations: bundle.kdfIters!, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const p = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unh(bundle.iv) }, key, unh(bundle.cipher)))) as Record<string, unknown>
  edit(p)
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: unh(bundle.iv) }, key, new TextEncoder().encode(JSON.stringify(p))))
  return { ...bundle, cipher: hx(ct) }
}
beforeEach(async () => {
  clearUnlockedShare(GK); localStorage.clear()
  await deleteVault(GK).catch(() => undefined)
  await saveVault(GK, base(), PASS)
  setSelectedVault(GK)
  setUnlockedShare(GK, await loadVault(GK, PASS))
})

describe('discarding saved people through the api', () => {
  it('a locked vault reads as locked, not as a list that cannot be opened, so no discard is offered', async () => {
    localStorage.setItem(bookKey, await handSeal(JSON.stringify(BOOK)))
    clearUnlockedShare(GK)
    expect(await readPeople(getSelectedVault())).toEqual({ unavailable: 'locked' })
    expect(localStorage.getItem(bookKey)).not.toBeNull()
  })
  it('a copy that does not open is let go of, and says it discarded', async () => {
    localStorage.setItem(asideKey, JSON.stringify({ v: 1, iv: btoa('x'.repeat(12)), ct: btoa('y'.repeat(40)) }))
    expect(await readPeople(getSelectedVault())).toEqual({ unavailable: 'unreadable' })
    expect(await discardUnreadablePeople(getSelectedVault())).toEqual({ ok: true, discarded: true })
    expect(await readPeople(getSelectedVault())).toEqual({ list: [] })
  })
  it('an import whose book could not be written keeps the copy aside; the discard brings the list back and says nothing was discarded', async () => {
    localStorage.setItem(bookKey, await handSeal(JSON.stringify(BOOK)))
    const bundle = await exportVault(GK, PASS)
    // Same backup, imported where the book cannot be written: the copy is kept aside.
    const { importVault } = await import('./storage')
    const b2 = await rewriteBundle(bundle, (p) => { p.beneficiaries = []; p.peopleUnreadable = localStorage.getItem(bookKey) })
    await deleteVault(GK); localStorage.clear(); clearUnlockedShare(GK)
    const real = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === bookKey) throw new DOMException('full', 'QuotaExceededError')
      return real.call(this, key, value)
    })
    try { expect((await importVault(b2, PASS)).peopleSaved).toBe(false) } finally { spy.mockRestore() }
    setSelectedVault(GK)
    setUnlockedShare(GK, await loadVault(GK, PASS))
    expect(await readPeople(getSelectedVault())).toEqual({ unavailable: 'unreadable' })
    expect(await discardUnreadablePeople(getSelectedVault())).toEqual({ ok: true, discarded: false, restored: true })
    expect(await readPeople(getSelectedVault())).toEqual({ list: BOOK })
  })
  it('with the storage still full during the discard, the list that opens is not removed and the answer is a failure', async () => {
    localStorage.setItem(bookKey, await handSeal(JSON.stringify(BOOK)))
    const bundle = await exportVault(GK, PASS)
    const { importVault } = await import('./storage')
    const b2 = await rewriteBundle(bundle, (p) => { p.beneficiaries = []; p.peopleUnreadable = localStorage.getItem(bookKey) })
    await deleteVault(GK); localStorage.clear(); clearUnlockedShare(GK)
    const real = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === bookKey) throw new DOMException('full', 'QuotaExceededError')
      return real.call(this, key, value)
    })
    try {
      expect((await importVault(b2, PASS)).peopleSaved).toBe(false)
      setSelectedVault(GK)
      setUnlockedShare(GK, await loadVault(GK, PASS))
      expect(await discardUnreadablePeople(getSelectedVault())).toEqual({ ok: false, error: 'storage failed' })
      expect(localStorage.getItem(asideKey)).not.toBeNull() // the list is still there
    } finally { spy.mockRestore() }
    expect(await discardUnreadablePeople(getSelectedVault())).toEqual({ ok: true, discarded: false, restored: true })
    expect(await readPeople(getSelectedVault())).toEqual({ list: BOOK })
  })
})
