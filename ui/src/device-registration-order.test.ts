import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { codeAt } from './source-scan'

// The vault's read key must be on the coordinator BEFORE anyone asks it for the viewing key: the
// coordinator refuses the viewing key to a vault with no read key, and the creation's backup asks
// for it right after registering. When the read key was registered without being waited for, the
// backup at creation came out without the viewing key (found on production, 2026-10-12).
const order: string[] = []
let releaseRead: () => void = () => {}
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./signing', () => ({ decodeBundle: () => ({ keyPackage: {}, seat: 1 }) }))
vi.mock('./device-key', () => ({ devicePubHex: () => 'aa', deviceWriteKeyHex: () => 'bb' }))
vi.mock('./vault-secret', () => ({ deriveReadKey: async () => new Uint8Array([1]) }))
vi.mock('./helper', () => ({
  DEVICE_REGISTRATION_TIMEOUT_MS: 30_000,
  registerReadKeyResult: () => new Promise((res) => { releaseRead = () => { order.push('read'); res({ ok: true }) } }),
  registerDeviceKeyResult: async () => { order.push('device'); return { ok: true } },
}))

describe('registering this device', () => {
  it('resolves only once the read key has been registered', async () => {
    const { registerThisDevice } = await import('./device-registration')
    const share = { groupKey: new Uint8Array([2]), accessSecret: new Uint8Array([3]), threshold: 2 } as never
    let done = false
    const p = registerThisDevice('ab'.repeat(32), share).then(() => { done = true })
    await new Promise((r) => setTimeout(r, 20))
    expect(done).toBe(false)
    releaseRead()
    await p
    expect(order).toContain('read')
  })

  it('the creation waits for it before it asks for the viewing key', () => {
    // The registration lives in the one function the creation awaits; the backup is built after it.
    const fn = codeAt(fileURLToPath(new URL('./conclude-registration.ts', import.meta.url)))
    expect(fn).toMatch(/await registerThisDevice\(/)
    expect(fn).not.toMatch(/void registerThisDevice\(/)
    const code = codeAt(fileURLToPath(new URL('./screens/NetVault.tsx', import.meta.url)))
    expect(code).toMatch(/await concludeRegistration\(/)
    expect(code.indexOf('await concludeRegistration(')).toBeLessThan(code.indexOf('buildVaultBackup(saved.vaultId'))
  })
})
