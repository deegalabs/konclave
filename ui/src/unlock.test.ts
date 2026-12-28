import { describe, expect, it, vi } from 'vitest'
import { isWrongPassphrase, openFailKey, unlockFailKey, unlockWith, type UnlockDeps } from './unlock'
import { codeOf } from './source-scan'
import { storageError } from './storage-errors'

const ID = 'a'.repeat(64)

function deps(over: Partial<UnlockDeps> = {}) {
  const calls: string[] = []
  const base = {
    calls,
    loadVault: async (id: string, pass: string) => {
      if (pass !== 'right') throw storageError('wrong-passphrase-saved', 'seal refused')
      calls.push(`loadVault:${id}`)
      return { share: 'S' } as never
    },
    setUnlockedShare: (id: string) => { calls.push(`setUnlockedShare:${id}`) },
    markVaultUnlocked: (id: string) => { calls.push(`markVaultUnlocked:${id}`) },
    unlockVault: async () => ({ ok: true }) as never,
    registerThisDevice: async (id: string) => { calls.push(`registerThisDevice:${id}`); return true },
  }
  return { ...base, ...over } as UnlockDeps & { calls: string[] }
}

describe('unlockOnDevice', () => {
  // The whole reason the helper's reads work after an unlock. A version that marked the vault
  // unlocked WITHOUT putting the share in the session would pass every "is it unlocked" check and
  // then 401 on every private read - the blank-screen failure #439 exists to prevent, arrived at
  // from the other direction.
  it('puts the share in the session, not just a flag', async () => {
    const d = deps()
    expect(await unlockWith(d, ID, 'net', 'right')).toEqual({ ok: true })
    expect(d.calls).toContain(`setUnlockedShare:${ID}`)
    expect(d.calls).toContain(`markVaultUnlocked:${ID}`)
  })

  it('does not call a storage fault a wrong passphrase', async () => {
    const d = deps({ loadVault: async () => { throw storageError('no-storage', 'no idb') } })
    expect(await unlockWith(d, ID, 'net', 'right')).toEqual({ ok: false, wrong: false })
    const e = deps({ loadVault: async () => { throw new Error('quota') } })
    expect(await unlockWith(e, ID, 'net', 'right')).toEqual({ ok: false, wrong: false })
  })

  it('reports a wrong passphrase as wrong', async () => {
    const d = deps()
    expect(await unlockWith(d, ID, 'net', 'nope')).toEqual({ ok: false, wrong: true })
    expect(d.calls).toEqual([]) // nothing entered the session on a failure
  })

  it('refuses an empty passphrase without touching storage', async () => {
    const d = deps()
    expect(await unlockWith(d, ID, 'net', '')).toEqual({ ok: false, wrong: true })
    expect(d.calls).toEqual([])
  })

  // The distinction that exists so the product does not blame the member for the bridge being down.
  // Collapsing this to `wrong: true` would send someone hunting for a passphrase mistake they did
  // not make - on a vault where the passphrase is the only key to their share.
  it('does not call a bridge failure a wrong passphrase', async () => {
    const d = deps({ unlockVault: async () => ({ ok: false, wrong: false }) as never })
    expect(await unlockWith(d, ID, 'local', 'anything')).toEqual({ ok: false, wrong: false })
  })

  it('passes a bridge rejection through as wrong', async () => {
    const d = deps({ unlockVault: async () => ({ ok: false, wrong: true }) as never })
    expect(await unlockWith(d, ID, 'local', 'anything')).toEqual({ ok: false, wrong: true })
  })

  // #288's write key decides whether this member can VOTE AT ALL, and it used to register inside
  // the background signer - which only runs while a proposal is OPEN. That is a deadlock, not a
  // delay: acting on a proposal is what the key is for, so a seat that had not registered before
  // the vault's write gate came on could never register and could never vote. A live 2-of-3 vault
  // spent a fortnight there, with one member's seat absent from the coordinator's key list and
  // nothing anywhere saying so.
  //
  // Unlocking is the moment the claim the registration makes - this device holds its share - is
  // actually true, so it belongs here and the test says so.
  it('registers this seat with the coordinator, because unlocking is when it can', async () => {
    const d = deps()
    await unlockWith(d, ID, 'net', 'right')
    expect(d.calls).toContain(`registerThisDevice:${ID}`)
  })

  it('does not wait on the network, and a failed registration does not fail the unlock', async () => {
    // The member can already read and sign locally; blocking on the coordinator would make an
    // offline moment look like a wrong passphrase.
    //
    // This test does DOUBLE DUTY, and the second job is the one worth naming: the rejection it
    // throws must not escape. A bare `void promise` leaves an unhandled rejection behind, which
    // vitest reports as an error ALONGSIDE a green "634 passed" - so it is invisible to anyone
    // grepping for failures. That is exactly how it shipped once; CI caught it, a local run had
    // not. Keep the throw.
    const d = deps({ registerThisDevice: async () => { throw new Error('offline') } })
    expect(await unlockWith(d, ID, 'net', 'right')).toEqual({ ok: true })
  })

  it('does not register on the desktop-bridge path, which holds no share here', async () => {
    const d = deps()
    await unlockWith(d, ID, 'local', 'anything')
    expect(d.calls.some((c) => c.startsWith('registerThisDevice'))).toBe(false)
  })

  it('a protocol 3 device checks its receivers only on a vault that finished', async () => {
    for (const [loaded, adopts] of [
      [{ cp: 3 }, true],
      [{ cp: 3, pending: true }, false],
      [{ cp: 3, abandoned: 'secretSplit' }, false],
      [{ cp: 2 }, false],
    ] as const) {
      let adopted = 0
      const d = deps({
        loadVault: (async () => ({ ...loaded })) as never,
        adoptVaultReceivers: (async () => { adopted++; return { state: 'unavailable' } }) as never,
      })
      await unlockWith(d, ID, 'net', 'right')
      await new Promise((r) => setTimeout(r, 0))
      expect(adopted, JSON.stringify(loaded)).toBe(adopts ? 1 : 0)
    }
  })
})

describe('the sentence for a vault that did not open', () => {
  it('names the passphrase only when the seal refused', () => {
    expect(openFailKey(true)).toBe('vaults.unlockWrong')
    expect(openFailKey(false)).toBe('vaults.openFailed')
    expect(openFailKey(false, 'local')).toBe('vaults.unlockFail')
    expect(isWrongPassphrase(new Error('x'))).toBe(false)
  })
  it('every screen asks this one decision', () => {
    for (const f of ['./LockOverlay.tsx', './screens/SigningPanel.tsx', './screens/Vaults.tsx', './PlainKeyNotice.tsx', './screens/Settings.tsx']) {
      expect(codeOf(f), f).toMatch(/(openFailKey|unlockFailKey)\(/)
      expect(codeOf(f), f).not.toMatch(/t\('vaults\.unlockWrong'\)/)
    }
  })
})

// #965: a failed unlock carries whether the saved share is another seat's. Passing `r.wrong` alone
// drops that, and the member is told to retry a passphrase that may be right (ProposerNotice did).
describe('the sentence for a failed unlock result', () => {
  it('reads the whole result, so another seat\'s share is named as such', () => {
    expect(unlockFailKey({ ok: false, wrong: false, notThisSeat: true })).toBe('vaults.openWrongSeat')
    expect(unlockFailKey({ ok: false, wrong: true })).toBe('vaults.unlockWrong')
    expect(unlockFailKey({ ok: false, wrong: false })).toBe('vaults.openFailed')
    expect(unlockFailKey({ ok: false, wrong: false }, 'local')).toBe('vaults.unlockFail')
  })
  it('no screen that unlocks reads the result\'s flag on its own', async () => {
    // Every source file that calls an unlock (tests aside), whatever its name: a new screen is covered too.
    const { readdirSync, statSync } = await import('node:fs')
    const { join, relative, sep } = await import('node:path')
    const src = join(process.cwd(), 'src')
    const files: string[] = []
    const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) { if (n !== 'wasm-pkg') walk(p) } else if (/\.tsx?$/.test(n) && !/\.test\.|\.d\.ts$/.test(n)) files.push(relative(src, p).split(sep).join('/')) } }
    walk(src)
    const callers = files.filter((f) => f !== 'unlock.ts' && /\b(?:unlockOnDevice|unlockWith|importAndUnlock)\(/.test(codeOf(f)))
    expect(callers.length).toBeGreaterThan(3)
    for (const f of callers) expect(codeOf(f), f).not.toMatch(/\.wrong\b/)
  })
})

// A vault's id is its group key; the console is read by extensions and copied into bug reports.
describe('the unlock logs', () => {
  it('name the vault by its first 8 characters only', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await unlockWith(deps({ loadVault: async () => { throw new Error('quota') } }), ID.replace(/^a{8}/, 'b'.repeat(8)), 'net', 'right')
    await unlockWith(deps({ registerThisDevice: async () => { throw new Error('offline') } }), ID.replace(/^a{8}/, 'b'.repeat(8)), 'net', 'right')
    await new Promise((r) => setTimeout(r, 0))
    const logged = JSON.stringify(err.mock.calls)
    err.mockRestore()
    const id = ID.replace(/^a{8}/, 'b'.repeat(8))
    expect(logged).toContain('did not open')
    expect(logged).toContain('could not register')
    expect(logged).toContain(id.slice(0, 8))
    expect(logged).not.toContain(id)
  })
})

describe('what an unlock records about this device', () => {
  it('a refusal is recorded, and a later success clears it', async () => {
    const { deviceRefusal } = await import('./session')
    const id = 'ab'.repeat(32)
    const base = { loadVault: vi.fn(async () => ({})), setUnlockedShare: vi.fn(), markVaultUnlocked: vi.fn(), unlockVault: vi.fn(), adoptVaultReceivers: vi.fn() }
    await unlockWith({ ...base, registerThisDevice: vi.fn(async () => ({ refused: 'seat_bound' })) } as never, id, 'net', 'p')
    await vi.waitFor(() => expect(deviceRefusal(id)).toBe('seat_bound'))
    await unlockWith({ ...base, registerThisDevice: vi.fn(async () => true) } as never, id, 'net', 'p')
    await vi.waitFor(() => expect(deviceRefusal(id)).toBeFalsy())
  })
})

describe('an unlock a removal stopped says so', () => {
  it('names the removal, not a vault that does not open', () => {
    expect(unlockFailKey({ ok: false, wrong: false, removed: true })).toBe('vaults.openRemoved')
    expect(unlockFailKey({ ok: false, wrong: false })).toBe('vaults.openFailed')
  })
})
