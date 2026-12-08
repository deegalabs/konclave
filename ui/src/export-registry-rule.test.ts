import 'fake-indexeddb/auto'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadWasmForTest } from './test-wasm'

// #642: the export versions the app opens come ONLY from the registry. The registry is stood in here
// to say what the real one does not yet, so a second list inside the app shows as a disagreement.
const h = vi.hoisted(() => ({ answer: (_v: unknown) => 'open' as string }))
vi.mock('./wasm-pkg/konclave_wasm.js', async (orig) => ({
  ...(await orig<typeof import('./wasm-pkg/konclave_wasm.js')>()),
  formatSupport: (_f: string, v: unknown) => h.answer(v),
}))
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./share-check', () => ({ assertShareIsThisSeats: async () => {} }))
const { importVault, listVaults, parseVaultExport } = await import('./storage')

beforeAll(loadWasmForTest)
beforeEach(() => { h.answer = () => 'open' })

const v2 = (version: number) => ({ format: 'konclave-vault-export', version, exportedAt: 1, salt: 'aa', iv: 'bb', cipher: 'cc' })
const v1 = (version: number) => ({ format: 'konclave-vault-export', version, exportedAt: 1, vault: { id: 'x', groupKey: 'x', name: 'n', roster: ['a'], createdAt: 1, salt: 'aa', iv: 'bb', cipher: 'cc' } })

describe('the registry alone decides which export versions open (#642)', () => {
  it('a version the registry opens but the app has no decoder for is refused, never decoded as another', async () => {
    h.answer = (v) => (v === 4 ? 'open' : 'unknown')
    expect(() => parseVaultExport(JSON.stringify(v2(4)))).toThrowError(expect.objectContaining({ code: 'unsupported-version' }))
    await expect(importVault(v2(4) as never, 'pass')).rejects.toMatchObject({ code: 'unsupported-version' })
    await expect(importVault(v1(4) as never, 'pass')).rejects.toMatchObject({ code: 'unsupported-version' })
    expect(await listVaults()).toEqual([])
  })
  it('a version the app has a decoder for is refused when the registry does not open it', async () => {
    h.answer = () => 'newer'
    expect(() => parseVaultExport(JSON.stringify(v2(2)))).toThrowError(expect.objectContaining({ code: 'unsupported-version' }))
    expect(() => parseVaultExport(JSON.stringify(v1(1)))).toThrowError(expect.objectContaining({ code: 'unsupported-version' }))
    await expect(importVault(v2(2) as never, 'pass')).rejects.toMatchObject({ code: 'unsupported-version' })
    await expect(importVault(v1(1) as never, 'pass')).rejects.toMatchObject({ code: 'unsupported-version' })
  })
  it('a version the registry cannot read is "not a backup", never "from a newer Konclave"', async () => {
    h.answer = () => 'unknown'
    for (const version of ['2', 0, null, 2.7, undefined]) {
      const raw = JSON.stringify({ ...v2(2), version })
      expect(() => parseVaultExport(raw), String(version)).toThrowError(expect.objectContaining({ code: 'not-an-export' }))
      await expect(importVault({ ...v2(2), version } as never, 'pass'), String(version)).rejects.toMatchObject({ code: 'not-an-export' })
    }
    expect(() => parseVaultExport(JSON.stringify({ format: 'konclave-vault-export', exportedAt: 1, salt: 'aa', iv: 'bb', cipher: 'cc' }))).toThrowError(expect.objectContaining({ code: 'not-an-export' }))
  })
  it('the registry is asked with the version as found, untouched', () => {
    const seen: unknown[] = []
    h.answer = (v) => { seen.push(v); return 'unknown' }
    for (const version of ['2', 2.7, null]) {
      try { parseVaultExport(JSON.stringify({ ...v2(2), version })) } catch { /* refused */ }
    }
    expect(seen).toEqual(['2', 2.7, null])
  })
})
