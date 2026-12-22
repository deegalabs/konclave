// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { describe, expect, it, vi } from 'vitest'

// A copy from a backup is sealed before it is set aside, and sealing waits on the key. A removal that
// happens during that wait must still stop it: what decides is read after the sealing, not before.
vi.hoisted(() => { vi.stubEnv('VITE_HELPER_BASE', 'https://helper.test') })
const gate = vi.hoisted(() => { let open!: () => void; const p = new Promise<void>((r) => { open = r }); return { p, open } })
vi.mock('./vault-secret', async (orig) => {
  const real = (await orig()) as typeof import('./vault-secret')
  return { ...real, deriveLocalKey: async (s: Uint8Array) => { await gate.p; return real.deriveLocalKey(s) } }
})
import { clearVaultTraces } from './remove-vault'
import { keepAside } from './vault-local'

const ID = 'e5'.repeat(32)
const S = new Uint8Array(32).fill(0x5a)
const aside = `konclave.unreadable.benef.${ID}`

describe('a copy kept aside from a backup', () => {
  it('is not kept when the vault is removed while it is being sealed', async () => {
    const w = keepAside(S, ID, 'benef', '[{"id":"p1"}]')
    await new Promise((r) => setTimeout(r, 20)) // inside its queue now, waiting on the key
    clearVaultTraces(ID)
    gate.open()
    await w
    expect(localStorage.getItem(aside)).toBeNull()
  })
  it('is kept, sealed, when nothing is removed', async () => {
    gate.open()
    await keepAside(S, ID, 'benef', '[{"id":"p1"}]')
    const kept = localStorage.getItem(aside)
    expect(kept).not.toBeNull()
    expect(kept).not.toContain('p1')
  })
})
