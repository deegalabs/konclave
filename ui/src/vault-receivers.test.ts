// What a protocol-3 device holds as its vault's address and change receiver: only what the vault's
// own viewing key derives, against this device's own package. The derivation is tested in Rust; here
// is who writes the result and what follows from each answer.
import { readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { codeAt } from './source-scan'
import { storageError } from './storage-errors'

const h = vi.hoisted(() => ({
  ufvk: null as { ufvk: string; birthday?: number } | null,
  derive: vi.fn(),
  exact: vi.fn((ua: string, raw: string) => ua === `ua-of-${raw}`),
  record: vi.fn(),
  refuse: vi.fn(),
  rec: {} as Record<string, unknown>,
  load: vi.fn(),
  swap: vi.fn(),
  decode: vi.fn(),
  check: vi.fn(),
  groupKey: vi.fn(() => new Uint8Array(32)),
}))
vi.mock('./helper', async (orig) => ({ ...(await orig<typeof import('./helper')>()), getUfvk: async () => h.ufvk }))
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./signing', async (orig) => ({ ...(await orig<typeof import('./signing')>()), decodeBundle: (...a: unknown[]) => h.decode(...a), deviceGroupKey: () => h.groupKey() }))
vi.mock('./device-key', async (orig) => ({ ...(await orig<typeof import('./device-key')>()), deviceCommsKey: () => ({}), devicePubHex: () => 'aa' }))
vi.mock('./wasm-pkg/konclave_wasm.js', async (orig) => ({ ...(await orig<object>()), vaultReceivers: h.derive, uaIsExactly: h.exact, checkViewingKey: h.check, uaReceiver: (ua: string) => { if (ua === 'garbled') throw new Error('bad ua'); return `raw-${ua}` } }))
vi.mock('./storage', async (orig) => ({
  ...(await orig<typeof import('./storage')>()),
  listVaults: async () => [h.rec],
  recordVerifiedReceivers: h.record,
  recordReceiversRefused: h.refuse,
  loadVault: h.load,
  replaceRefusedReceivers: h.swap,
}))

const { adoptVaultReceivers, checkedViewingKey, repairVaultReceivers, vaultViewingKey } = await import('./vault-receivers')
const { setUnlockedShare, getUnlockedShare, clearUnlockedShare } = await import('./session')
const { OpenVaultError } = await import('./signing-refusal')
const { receiversFingerprint } = await import('./format')
const srcPath = (f: string) => join(dirname(fileURLToPath(import.meta.url)), f)
function sourceFiles(dir = srcPath('.')): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'wasm-pkg' ? [] : sourceFiles(path)
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
  })
}
const DERIVED = JSON.stringify({ external: 'ee', internal: 'dd', externalUa: 'ua-of-ee', internalUa: 'ua-of-dd' })
const share = {} as never

beforeEach(() => {
  vi.clearAllMocks()
  h.ufvk = { ufvk: 'uview' }
  h.derive.mockReturnValue(DERIVED)
  h.rec = { id: V, cp: 3 }
})

const V = 'ab'.repeat(32)

describe('adoptVaultReceivers', () => {
  it('an empty record takes what the key derives, never a served value', async () => {
    expect(await adoptVaultReceivers(V, share)).toEqual({ state: 'verified', address: 'ua-of-ee' })
    expect(h.record).toHaveBeenCalledWith(V, 'ua-of-ee', 'ua-of-dd', expect.any(String), { address: '', change: '' }, undefined)
  })
  it('a record that agrees is kept, in the spelling it has', async () => {
    h.rec = { id: V, cp: 3, address: 'ua-of-ee', changeReceiver: 'ua-of-dd' }
    expect(await adoptVaultReceivers(V, share)).toEqual({ state: 'verified', address: 'ua-of-ee' })
  })
  it('another address or change receiver on the record is refused', async () => {
    for (const rec of [{ address: 'foreign' }, { changeReceiver: 'foreign' }]) {
      h.rec = { id: V, cp: 3, ...rec }
      expect(await adoptVaultReceivers(V, share)).toEqual({ state: 'refused' })
    }
    expect(h.refuse).toHaveBeenCalledTimes(2)
    expect(h.record).not.toHaveBeenCalled()
  })
  it('a key that does not derive for this package is refused, and no answer is not', async () => {
    h.derive.mockImplementation(() => { throw new Error('NotThisVault') })
    expect(await adoptVaultReceivers(V, share)).toEqual({ state: 'refused' })
    expect(h.refuse).toHaveBeenCalledTimes(1)
    vi.clearAllMocks()
    h.ufvk = null
    expect(await adoptVaultReceivers(V, share)).toEqual({ state: 'unavailable' })
    expect(h.refuse).not.toHaveBeenCalled()
    expect(h.record).not.toHaveBeenCalled()
  })
})

const DECODED = ({ keyPackage: new Uint8Array(1), pubkeys: new Uint8Array(2) })
beforeEach(() => { h.decode.mockReset(); h.decode.mockReturnValue(DECODED) })

describe('repairing a device that pinned a key the vault does not answer with', () => {
  const refused = { id: V, cp: 3, receiversState: 'refused', viewingFingerprint: 'OLD', address: 'ua-of-old' }
  const agreedCode = async () => receiversFingerprint(V, 'ee', 'dd')
  const repair = (typed: string, pass = 'right') => repairVaultReceivers(V, pass, typed)
  beforeEach(() => { h.rec = refused; h.load.mockResolvedValue({}) })

  it('the passphrase comes first, and nothing is touched without it', async () => {
    h.load.mockRejectedValueOnce(new Error('wrong passphrase'))
    expect(await repair(await agreedCode(), 'nope')).toEqual({ state: 'wrongPassphrase' })
    expect(h.swap).not.toHaveBeenCalled()
  })
  it('a share that is not this seat\'s is not called a wrong passphrase (#965)', async () => {
    h.load.mockRejectedValueOnce(storageError('wrong-seat', 'not this seat'))
    expect(await repair(await agreedCode())).toEqual({ state: 'wrongSeat' })
    expect(h.swap).not.toHaveBeenCalled()
  })
  it('a damaged record is not called a wrong passphrase either (#1084)', async () => {
    h.load.mockRejectedValueOnce(storageError('corrupt', 'kdf'))
    expect(await repair(await agreedCode())).toEqual({ state: 'damaged' })
    expect(h.swap).not.toHaveBeenCalled()
  })
  it('only the key whose code the member typed is taken, whatever the coordinator answers at that click', async () => {
    h.derive.mockReturnValue(JSON.stringify({ external: 'e2', internal: 'd2', externalUa: 'ua-e2', internalUa: 'ua-d2' }))
    expect(await repair(await agreedCode())).toEqual({ state: 'notConfirmed' })
    expect(h.swap).not.toHaveBeenCalled()
  })
  it('the record is untouched while there is no answer, or the key does not derive', async () => {
    h.ufvk = null
    expect(await repair(await agreedCode())).toEqual({ state: 'unavailable' })
    h.ufvk = { ufvk: 'uview' }
    h.derive.mockImplementation(() => { throw new Error('NotThisVault') })
    expect(await repair(await agreedCode())).toEqual({ state: 'refused' })
    expect(h.swap).not.toHaveBeenCalled()
    expect(h.refuse).not.toHaveBeenCalled()
  })
  it('the agreed key replaces the pin in one write', async () => {
    h.swap.mockResolvedValue(true)
    const code = await agreedCode()
    expect(await repair(code.toLowerCase())).toEqual({ state: 'verified', address: 'ua-of-ee' })
    expect(h.swap).toHaveBeenCalledWith(V, 'ua-of-ee', 'ua-of-dd', code)
  })
  it('a record that is not refused is not repaired, and one a later answer already fixed stays', async () => {
    h.rec = { ...refused, receiversState: 'verified' }
    expect(await repair(await agreedCode())).toEqual({ state: 'notConfirmed' })
    h.rec = refused
    h.swap.mockResolvedValue(false)
    expect(await repair(await agreedCode())).toEqual({ state: 'notConfirmed' })
  })
  it('a code written without its dashes, or with the letters people confuse, is the same code', async () => {
    h.swap.mockResolvedValue(true)
    const typed = (await agreedCode()).replace(/-/g, ' ').toLowerCase().replace(/1/g, 'l').replace(/0/g, 'o')
    expect(await repair(typed)).toEqual({ state: 'verified', address: 'ua-of-ee' })
  })
  it('the code is long enough that it cannot be ground, and covers what is pinned', async () => {
    const code = await agreedCode()
    expect(code.replace(/-/g, '')).toHaveLength(25)
    expect(await receiversFingerprint(V, 'ee', '12')).not.toBe(code)
    const group = 'ab'.repeat(32)
    expect(await receiversFingerprint(group, 'ee', 'dd')).not.toBe(await receiversFingerprint('cd'.repeat(32), 'ee', 'dd'))
    expect(await receiversFingerprint(V, 'e2', 'dd')).not.toBe(code)
  })
  it('one caller, a member\'s form in Settings, behind a control of its own', () => {
    const callers = sourceFiles().filter((f) => codeAt(f).includes('repairVaultReceivers('))
    expect(callers.map((f) => f.split('/').pop()).sort()).toEqual(['ReceiversRepair.tsx', 'vault-receivers.ts'])
    expect(codeAt(srcPath('api.ts'))).not.toContain('repairVaultReceivers')
  })
})

describe('the viewing key a backup carries', () => {
  // One rule with the payment (#1225): the reading's own check, given this device's group key and
  // the receivers the record holds. `h.check` stands in for it: it throws for a key it refuses.
  const refuse = (...bad: string[]) => h.check.mockImplementation((k: string) => { if (bad.includes(k)) throw new Error('[viewingkeywrong]') })
  beforeEach(() => { h.check.mockReset() })

  it('is carried only when the reading accepts it for the receivers the record holds', async () => {
    h.rec = { id: V, cp: 3, address: 'ua-of-ee', changeReceiver: 'ua-of-dd', receiversState: 'verified' }
    expect(await checkedViewingKey(V, share)).toEqual({ ufvk: 'uview' })
    expect(h.check).toHaveBeenCalledWith('uview', expect.any(Uint8Array), ['raw-ua-of-ee', 'raw-ua-of-dd'])
    refuse('uview')
    expect(await checkedViewingKey(V, share)).toBe(null)
  })
  it('an older vault is held to the same rule: a served key of another vault is not carried', async () => {
    h.rec = { id: V, cp: 2, address: 'ua-of-ee', changeReceiver: 'ua-of-dd' }
    h.ufvk = { ufvk: 'foreign', birthday: 1 }
    refuse('foreign')
    expect(await checkedViewingKey(V, share)).toBe(null)
    // The key this device sealed, when it fits, is what goes, with its own scan floor.
    expect(await checkedViewingKey(V, { ...(share as object), ufvk: 'stored', birthday: 7 } as never)).toEqual({ ufvk: 'stored', birthday: 7 })
  })
  it('an older vault whose record holds no receivers carries no key: neither a served one nor the one this device sealed', async () => {
    // With no receiver recorded, a key of this vault's `ak` with another `nk` cannot be told from its
    // own, so nothing goes, even a sealed key that derives this vault's `ak`.
    h.rec = { id: V, cp: 2 }
    h.ufvk = { ufvk: 'foreign', birthday: 1 }
    expect(await checkedViewingKey(V, share)).toBe(null)
    expect(await checkedViewingKey(V, { ...(share as object), ufvk: 'stored', birthday: 7 } as never)).toBe(null)
    expect(h.check).not.toHaveBeenCalled()
    // With one receiver recorded, the sealed key goes when it derives it, checked against this package.
    h.rec = { id: V, cp: 2, address: 'ua-of-ee' }
    h.derive.mockReturnValue(JSON.stringify({ external: 'raw-ua-of-ee', internal: 'raw-ua-of-dd', externalUa: 'ua-of-ee', internalUa: 'ua-of-dd' }))
    expect(await checkedViewingKey(V, { ...(share as object), ufvk: 'stored', birthday: 7 } as never)).toEqual({ ufvk: 'stored', birthday: 7 })
    expect(h.derive).toHaveBeenLastCalledWith('stored', DECODED.pubkeys)
    // ...and only when that key is this vault's: another vault's sealed key stays out.
    h.derive.mockImplementationOnce(() => { throw new Error('NotThisVault') })
    expect(await checkedViewingKey(V, { ...(share as object), ufvk: 'other', birthday: 7 } as never)).toBe(null)
  })
  it('an older vault whose record’s group key is not the package’s carries no key, whichever receiver it records', async () => {
    // The derived receivers equal the recorded ones (the mock decodes 'ua-of-ee' to 'raw-ua-of-ee'), so
    // only the group key decides each case.
    h.derive.mockReturnValue(JSON.stringify({ external: 'raw-ua-of-ee', internal: 'raw-ua-of-dd', externalUa: 'ua-of-ee', internalUa: 'ua-of-dd' }))
    const records = [{ id: V, cp: 2, address: 'ua-of-ee' }, { id: V, cp: 2, changeReceiver: 'ua-of-dd' }]
    const stored = { ...(share as object), ufvk: 'stored', birthday: 7 } as never
    for (const r of records) { h.rec = r; expect(await checkedViewingKey(V, stored)).toEqual({ ufvk: 'stored', birthday: 7 }) }
    h.groupKey.mockImplementation(() => { throw new Error('[vaultkey] not the package key') })
    try {
      for (const r of records) { h.rec = r; expect(await checkedViewingKey(V, stored)).toBe(null) }
    } finally {
      h.groupKey.mockImplementation(() => new Uint8Array(32))
    }
  })
  it('a recorded address that does not decode makes a backup without a key, never a throw', async () => {
    h.rec = { id: V, cp: 2, address: 'garbled', changeReceiver: 'ua-of-dd' }
    expect(await checkedViewingKey(V, { ...(share as object), ufvk: 'stored', birthday: 7 } as never)).toBe(null)
  })
  it('a protocol-3 vault with no receivers on record carries no key, not even a sealed one', async () => {
    h.rec = { id: V, cp: 3 }
    refuse() // the check is not what refuses here: there is nothing to check against
    expect(await checkedViewingKey(V, { ...(share as object), ufvk: 'stored', birthday: 7 } as never)).toBe(null)
  })
  it('the sealed key wins over a served one, and the scan floor is the lower of the two that fit', async () => {
    h.rec = { id: V, cp: 2, address: 'ua-of-ee', changeReceiver: 'ua-of-dd' }
    h.ufvk = { ufvk: 'served', birthday: 3 }
    expect(await checkedViewingKey(V, { ...(share as object), ufvk: 'stored', birthday: 7 } as never)).toEqual({ ufvk: 'stored', birthday: 3 })
    refuse('served')
    expect(await checkedViewingKey(V, { ...(share as object), ufvk: 'stored', birthday: 7 } as never)).toEqual({ ufvk: 'stored', birthday: 7 })
  })
  it('a sealed key the reading refuses is not carried either: the served one goes if it fits, else none', async () => {
    h.rec = { id: V, cp: 2, address: 'ua-of-ee', changeReceiver: 'ua-of-dd' }
    refuse('stored')
    h.ufvk = null
    expect(await checkedViewingKey(V, { ...(share as object), ufvk: 'stored', birthday: 7 } as never)).toBe(null)
    h.ufvk = { ufvk: 'served', birthday: 9 }
    expect(await checkedViewingKey(V, { ...(share as object), ufvk: 'stored', birthday: 7 } as never)).toEqual({ ufvk: 'served', birthday: 7 })
    // A served floor below the held one is the floor that goes.
    h.ufvk = { ufvk: 'served', birthday: 3 }
    expect(await checkedViewingKey(V, { ...(share as object), ufvk: 'stored', birthday: 7 } as never)).toEqual({ ufvk: 'served', birthday: 3 })
  })
})

describe('what adoption records', () => {
  it('a mismatch records the served code beside the held one', async () => {
    h.rec = { id: V, cp: 3, address: 'foreign', changeReceiver: 'ua-of-dd' }
    expect(await adoptVaultReceivers(V, share)).toEqual({ state: 'refused' })
    expect(h.refuse).toHaveBeenCalledWith(V, await receiversFingerprint(V, 'ee', 'dd'))
  })
  it('a change receiver that differs is a mismatch too', async () => {
    h.rec = { id: V, cp: 3, address: 'ua-of-ee', changeReceiver: 'foreign' }
    expect(await adoptVaultReceivers(V, share)).toEqual({ state: 'refused' })
  })
  it('loses to a repair that landed since it read: the write says so', async () => {
    h.rec = { id: V, cp: 3, address: 'ua-of-ee', changeReceiver: 'ua-of-dd' }
    h.record.mockResolvedValueOnce(false)
    expect(await adoptVaultReceivers(V, share)).toEqual({ state: 'unavailable' })
    expect(h.record).toHaveBeenCalledWith(V, 'ua-of-ee', 'ua-of-dd', expect.any(String), { address: 'ua-of-ee', change: 'ua-of-dd' }, undefined)
  })
})

describe('the backup key, further', () => {
  beforeEach(() => { h.check.mockReset() })
  it('a key the reading refuses for this record stays out', async () => {
    h.rec = { id: V, cp: 3, address: 'ua-of-ee', changeReceiver: 'foreign', receiversState: 'verified' }
    h.check.mockImplementation(() => { throw new Error('[viewingkeywrong]') })
    expect(await checkedViewingKey(V, share)).toBe(null)
  })
  it('falls back to the served key only if it fits, and a served scan floor cannot rise', async () => {
    h.rec = { id: V, cp: 3, address: 'ua-of-ee', changeReceiver: 'ua-of-dd', receiversState: 'verified' }
    h.ufvk = { ufvk: 'uview', birthday: 900 }
    expect(await checkedViewingKey(V, { ...(share as object), birthday: 7 } as never)).toEqual({ ufvk: 'uview', birthday: 7 })
    h.ufvk = { ufvk: 'uview' }
    expect(await checkedViewingKey(V, { ...(share as object), birthday: 7 } as never)).toEqual({ ufvk: 'uview', birthday: 7 })
    h.ufvk = null
    expect(await checkedViewingKey(V, { ...(share as object), birthday: 7 } as never)).toBe(null)
  })
  it('has no copy of the fit rule: it asks the reading\u2019s own check, for every protocol', () => {
    const mine = codeAt(srcPath('vault-receivers.ts')).split('export async function checkedViewingKey')[1]?.split('export async function')[0] ?? ''
    // The pair is compared by the reading's check alone, inside keyFits; an older vault's partial
    // record is compared inside olderKeyFits, never here.
    expect(mine).not.toMatch(/uaIsExactly\(/)
    expect(mine.match(/vaultReceivers\(/g) ?? []).toHaveLength(1)
    expect(mine).not.toMatch(/return keys\b/)
  })
  it('the payment cannot reach the older vaults’ partial rule', () => {
    const all = codeAt(srcPath('vault-receivers.ts'))
    const payment = all.split('export async function vaultViewingKey')[1] ?? ''
    expect(payment).toMatch(/\bkeyFits\(/)
    expect(payment).not.toMatch(/\bolderKeyFits\b/)
    expect(all.match(/\bolderKeyFits\b/g) ?? []).toHaveLength(3) // its definition, the backup's call and the backup check's (`viewingKeyFit`), no alias
    expect(all).not.toMatch(/export\s+function\s+olderKeyFits/)
    // Only the backup check asks `viewingKeyFit`: the payment does not, and no other file imports it.
    expect(payment).not.toMatch(/\bviewingKeyFit\b/)
    const importers = sourceFiles().filter((f) => !f.endsWith('vault-receivers.ts') && /\bviewingKeyFit\b/.test(codeAt(f)))
    expect(importers.map((f) => f.split(/[\\/]/).pop())).toEqual(['backup-check.ts'])
  })
  it('an unreadable part on an older vault gives no key, not a throw', async () => {
    h.rec = { id: V, cp: 2 }
    h.decode.mockImplementationOnce(() => { throw new SyntaxError('x') })
    expect(await checkedViewingKey(V, share)).toBe(null)
  })
  it('an unreadable part in a repair says that, not that the coordinator is silent', async () => {
    h.rec = { id: V, cp: 3, receiversState: 'refused', address: 'a' }
    h.load.mockResolvedValue({})
    h.decode.mockImplementationOnce(() => { throw new SyntaxError('x') })
    expect(await repairVaultReceivers(V, 'pw', 'CODE')).toEqual({ state: 'unreadable' })
  })
})


describe('the viewing key a device signs a payment with', () => {
  beforeEach(() => {
    clearUnlockedShare(V)
    h.check.mockReset()
    h.rec = { id: V, cp: 3, secured: true, address: 'ua-of-ee', changeReceiver: 'ua-of-dd', receiversState: 'verified' }
  })

  it('is the one the device holds, with nothing fetched', async () => {
    h.ufvk = { ufvk: 'served' }
    expect(await vaultViewingKey(V, { ...(share as object), ufvk: 'held' } as never)).toBe('held')
    setUnlockedShare(V, { ...(share as object), ufvk: 'kept' } as never)
    expect(await vaultViewingKey(V, share)).toBe('kept')
  })
  it('is fetched when the device holds none, and kept in the session, not written anywhere', async () => {
    setUnlockedShare(V, share)
    expect(await vaultViewingKey(V, share)).toBe('uview')
    expect(getUnlockedShare(V)?.ufvk).toBe('uview')
    expect(h.record).not.toHaveBeenCalled()
  })
  it('fits by the reading\u2019s own check, given this device\u2019s group key and recorded receivers', async () => {
    setUnlockedShare(V, share)
    h.groupKey.mockReturnValue(new Uint8Array(32).fill(7))
    await vaultViewingKey(V, share)
    expect(h.check).toHaveBeenCalledWith('uview', new Uint8Array(32).fill(7), expect.any(Array))
    // The receivers are the record's own, decoded: the same list the money gate decides change by.
    const list = h.check.mock.calls[0]![2] as string[]
    expect(list).toHaveLength(2)
  })
  it('a served key the reading would refuse is passed on as it came and never kept', async () => {
    setUnlockedShare(V, share)
    h.check.mockImplementation(() => { throw new Error('[viewingkeywrong]') })
    expect(await vaultViewingKey(V, share)).toBe('uview')
    expect(getUnlockedShare(V)?.ufvk).toBeUndefined()
    // ...and the next payment asks again rather than finding it there.
    expect(await vaultViewingKey(V, share)).toBe('uview')
  })
  it('a key with the right ak that derives other receivers is no better than a wrong one', async () => {
    // What a hostile answer looks like to the rule: `ak` is right, the receivers are not. The old fit
    // looked at `ak` only and kept it; the reading's check refuses it, and so does the cache.
    setUnlockedShare(V, share)
    h.derive.mockReturnValue(DERIVED) // the ak-only check would pass
    h.check.mockImplementation(() => { throw new Error('[viewingkeywrong] does not derive the receivers this device recorded') })
    await vaultViewingKey(V, share)
    expect(getUnlockedShare(V)?.ufvk).toBeUndefined()
  })
  it('a held key that does not fit is not used: the device asks again', async () => {
    h.check.mockImplementationOnce(() => { throw new Error('[viewingkeywrong]') })
    expect(await vaultViewingKey(V, { ...(share as object), ufvk: 'stale' } as never)).toBe('uview')
  })
  it('is null when a protected vault serves none, and when the package cannot be read', async () => {
    h.ufvk = null
    expect(await vaultViewingKey(V, share)).toBe(null)
    h.decode.mockImplementationOnce(() => { throw new SyntaxError('x') })
    expect(await vaultViewingKey(V, share)).toBe(null)
  })
  it('says so, and not that the vault is out of reach, when a vault with no read key serves none', async () => {
    h.ufvk = null
    h.rec = { id: V, cp: 3, secured: false }
    await expect(vaultViewingKey(V, share)).rejects.toBeInstanceOf(OpenVaultError)
    // A key the device already holds is still used there.
    expect(await vaultViewingKey(V, { ...(share as object), ufvk: 'held' } as never)).toBe('held')
  })
  it('is read in one place and handed to one caller, which hands it a real accessor; the key is never logged', () => {
    const callers = sourceFiles().filter((f) => codeAt(f).includes('vaultViewingKey('))
    expect(callers.map((f) => f.split('/').pop()).sort()).toEqual(['useBackgroundSigner.ts', 'vault-receivers.ts'])
    // The one wiring, exactly: an accessor that asks `vaultViewingKey` for this vault and share, not
    // one that returns null while the call sits elsewhere in the file.
    expect(codeAt(srcPath('useBackgroundSigner.ts'))).toMatch(/viewingKey: \(\) => vaultViewingKey\(id, loaded\),/)
    const readers = sourceFiles().filter((f) => /readForSigning\(/.test(codeAt(f)))
    expect(readers.map((f) => f.split('/').pop())).toEqual(['signing-machine.ts'])
    expect(codeAt(srcPath('vault-receivers.ts')).match(/vaultViewingKey[\s\S]*$/)?.[0] ?? '').not.toMatch(/console\.|onLog|log\(/)
  })
  it('has no copy of the fit rule: it asks the reading\u2019s own check', () => {
    const code = codeAt(srcPath('vault-receivers.ts'))
    const mine = code.split('export async function vaultViewingKey')[1] ?? ''
    expect(mine).toMatch(/keyFits\(/)
    expect(mine).not.toMatch(/vaultReceivers\(/)
    // ...and the one fit rule is that check, asked in one place.
    expect(code.match(/function keyFits[\s\S]*?\n}/)?.[0] ?? '').toMatch(/checkViewingKey\(/)
    expect(code.match(/checkViewingKey\(/g)).toHaveLength(1)
  })
})
