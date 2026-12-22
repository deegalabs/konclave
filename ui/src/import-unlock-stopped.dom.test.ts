// @vitest-environment jsdom
// An import is two steps in one function: the vault is written, then opened. When the second step
// is stopped by a removal in another tab, the caller is told, so the screen does not say "imported"
// over a vault that stayed locked without a word.
import 'fake-indexeddb/auto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
vi.hoisted(() => { vi.stubEnv('VITE_HELPER_BASE', 'https://helper.test') })
vi.setConfig({ testTimeout: 60_000 })

const h = vi.hoisted(() => {
  let open: () => void = () => {}
  let armed = false
  let entered: () => void = () => {}
  const inside = new Promise<void>((r) => { entered = r })
  return { arm: () => { armed = true }, isArmed: () => armed, gate: () => new Promise<void>((r) => { open = r }), release: () => open(), inside, entered: () => entered() }
})
vi.mock('./storage', async (orig) => {
  const real = await orig<typeof import('./storage')>()
  return { ...real, loadVault: async (...a: Parameters<typeof real.loadVault>) => { if (h.isArmed()) { const g = h.gate(); h.entered(); await g } return real.loadVault(...a) } }
})
vi.mock('./share-check', () => ({ assertShareIsThisSeats: async () => {} }))

import { saveVault, exportVault, deleteVault, type VaultData } from './storage'
import { importAndUnlock } from './unlock'
import { getUnlockedShare, clearUnlockedShare } from './session'
import { loadWasmForTest } from './test-wasm'
beforeAll(loadWasmForTest)

const GK = 'c3'.repeat(32)
const PASS = 'a long passphrase for tests'
const base = (): VaultData => ({
  name: 'v', governance: 'quorum', myName: 'Alice', creatorName: 'Alice', accessSecret: new Uint8Array(32).fill(0x5a),
  groupKey: new Uint8Array(32).fill(0xc3), address: 'u1vault', roster: ['Alice', 'Bob'],
  sealedShare: new TextEncoder().encode(JSON.stringify({ kp: 'x', pubkeys: 'y', seat: 1, n: 2, t: 2 })),
})

describe('an import whose opening a removal stopped', () => {
  it('returns the stopped opening with the vault, and leaves nothing in the session', async () => {
    await saveVault(GK, base(), PASS)
    const bundle = await exportVault(GK, PASS)
    await deleteVault(GK); clearUnlockedShare(GK)
    h.arm()
    const done = importAndUnlock(bundle, PASS)
    await h.inside
    localStorage.setItem('konclave.removed', JSON.stringify(['from-another-tab']))
    h.release()
    const meta = await done
    expect(meta.id).toBe(GK)
    expect(meta.unlock).toEqual({ ok: false, wrong: false, removed: true })
    expect(getUnlockedShare(GK)).toBeFalsy()
  })
})
