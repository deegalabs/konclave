import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { unlockOnDevice, unlockFailKey, openFailKey } from './unlock'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'

// #1084: a saved vault record that names a setting Konclave does not write (here, a key-derivation
// count past the ceiling) is refused before anything is derived, as a backup is since #1075. The
// backup says it is damaged; the saved record said only "did not open". The unlock now says so.

const put = (rec: object) => new Promise<void>((resolve, reject) => {
  const req = indexedDB.open('konclave', 1)
  req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('vaults')) req.result.createObjectStore('vaults', { keyPath: 'id' }) }
  req.onerror = () => reject(req.error)
  req.onsuccess = () => {
    const tx = req.result.transaction('vaults', 'readwrite')
    tx.objectStore('vaults').put(rec)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  }
})

describe('unlocking a saved record whose settings were altered (#1084)', () => {
  it('is refused as damaged, not as a generic failure and not as a wrong passphrase', async () => {
    await put({
      id: 'kdf-altered', name: 'Altered', groupKey: 'ef'.repeat(32), address: 'u1x', roster: ['A'], createdAt: 1,
      salt: new Uint8Array(16), iv: new Uint8Array(12), cipher: new Uint8Array(48), kdfIters: 2 ** 31,
    })
    const r = await unlockOnDevice('kdf-altered', 'net', 'pass phrase here')
    expect(r).toMatchObject({ ok: false, wrong: false, damaged: true })
    if (r.ok) throw new Error('opened')
    expect(unlockFailKey(r)).toBe('vaults.openDamaged')
  })

  it('a seat mismatch still wins, and a plain failure is unchanged', () => {
    expect(openFailKey(false, 'net', true, true)).toBe('vaults.openWrongSeat')
    expect(unlockFailKey({ ok: false, wrong: false })).toBe('vaults.openFailed')
  })

  it('says the record on this device is damaged, in both locales, without the backup wording', () => {
    for (const d of [en, ptBR]) {
      expect(d['vaults.openDamaged']).toBeTruthy()
      expect(d['vaults.openDamaged']).not.toBe(d['storage.err.corrupt'])
    }
    expect(en['vaults.openDamaged']).toMatch(/damaged/)
    expect(en['vaults.openDamaged']).not.toMatch(/imported/)
  })
})

describe('screens that open a record themselves read a thrown failure through one function (#1084)', () => {
  it('no screen builds the sentence from the error on its own', async () => {
    const { codeOf } = await import('./source-scan')
    // Counted per site: a file with two catches passes a "matches once" check with one of them reverted.
    const sites: Array<[string, number]> = [['./screens/Vaults.tsx', 2], ['./screens/Settings.tsx', 1], ['./PlainKeyNotice.tsx', 1]]
    for (const [f, n] of sites) {
      expect(codeOf(f), f).not.toMatch(/openFailKey\(/)
      expect(codeOf(f).match(/unlockFailKey\(failureOf\(e\)/g) ?? [], f).toHaveLength(n)
    }
    // The export (Settings) and the receivers repair read it the same way, not from the error code.
    expect(codeOf('./screens/Settings.tsx')).toMatch(/const f = failureOf\(e\)\s+setXpErr\(f\.damaged \|\| f\.notThisSeat \? t\(unlockFailKey\(f\)\)/)
    const repair = codeOf('./vault-receivers.ts')
    expect(repair).toMatch(/const f = failureOf\(e\)/)
    expect(repair).not.toMatch(/e\.code === '(wrong-seat|corrupt)'/)
  })
})
