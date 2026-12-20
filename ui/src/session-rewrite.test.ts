import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { codeAt } from './source-scan'

// What the session holds for a vault follows the vault. The session here is the real one; only the
// network and the record are stood in for.
const h = vi.hoisted(() => {
  const held = () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    return { gate, release: () => release() }
  }
  return {
    held,
    hold: null as null | { gate: Promise<void>; release: () => void },
    served: null as unknown,
    listVaults: vi.fn(),
    updateVaultMeta: vi.fn(async () => {}),
    adopt: vi.fn(),
    getUfvk: vi.fn(),
  }
})
const waitHold = async () => { if (h.hold) await h.hold.gate }
vi.mock('./helper', async (orig) => ({
  ...(await orig<typeof import('./helper')>()),
  helperConfigured: () => true,
  registerVaultResult: async () => ({ ok: h.served }),
  getVaultResult: async () => ({ ok: h.served }),
  setMembersResult: async () => { await waitHold(); return { ok: ['Ana', 'Bo'] } },
  getUfvk: h.getUfvk,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: h.listVaults, updateVaultMeta: h.updateVaultMeta }))
vi.mock('./vault-receivers', async (orig) => ({ ...(await orig<typeof import('./vault-receivers')>()), adoptVaultReceivers: h.adopt }))
vi.mock('./pin-digest', () => ({ ownPkpDigest: async () => 'd1' }))
vi.mock('./device-registration', () => ({ registerThisDevice: async () => true }))

const { concludeRegistration } = await import('./conclude-registration')
const { getUnlockedShare, setUnlockedShare, clearUnlockedShare, clearReadSecret, unlockedHere, readSecretFor } = await import('./session')
const { vaultLocalForgotten } = await import('./vault-local')
const { unlockWith } = await import('./unlock')
const { unlockWithPasskeyUsing } = await import('./passkey-unlock')

const GK = 'ab'.repeat(32)
const BUNDLE = JSON.stringify({ pkp: 'aa', proofs: [] })
const rec = (over: Record<string, unknown> = {}) => ({
  id: GK, name: 'Team fund', groupKey: GK, address: '', roster: ['Ana', 'Bo'], createdAt: 1,
  pending: true, threshold: 2, total: 2, cp: 2, ...over,
})
const share = () => ({ groupKey: new Uint8Array(32), sealedShare: new Uint8Array(1), accessSecret: new Uint8Array(32).fill(3), address: '', roster: ['Ana', 'Bo'], createdAt: 0 }) as never
/** What `clearVaultTraces` does to the session and to vault-local. */
const remove = (id: string) => { vaultLocalForgotten(id); clearUnlockedShare(id); clearReadSecret(id) }
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

beforeEach(() => {
  vi.clearAllMocks()
  remove(GK)
  h.hold = null
  h.served = { vault_id: GK, address: 'u1served', threshold: 2, total: 2, state: 'pinned', pkp_digest: 'd1' }
  h.listVaults.mockResolvedValue([rec()])
  h.adopt.mockImplementation(async () => { await waitHold(); return { state: 'verified', address: 'u1served' } })
})

describe('the session follows the vault (registration)', () => {
  it('protocol 3', async () => {
    h.listVaults.mockResolvedValue([rec({ cp: 3, pinBundle: BUNDLE })])
    setUnlockedShare(GK, share())
    h.hold = h.held()
    const done = concludeRegistration(GK)
    await settle()
    remove(GK)
    h.hold.release()
    await done
    expect(unlockedHere(GK)).toBe(false)
    expect(readSecretFor(GK)).toBeUndefined()
  })

  it('protocol 2', async () => {
    setUnlockedShare(GK, share())
    h.hold = h.held()
    const done = concludeRegistration(GK)
    await settle()
    remove(GK)
    h.hold.release()
    await done
    expect(unlockedHere(GK)).toBe(false)
    expect(readSecretFor(GK)).toBeUndefined()
  })

  it('still records the address when the vault stays', async () => {
    h.listVaults.mockResolvedValue([rec({ cp: 3, pinBundle: BUNDLE })])
    setUnlockedShare(GK, share())
    expect(await concludeRegistration(GK)).toEqual({ address: 'u1served' })
    expect(getUnlockedShare(GK)?.address).toBe('u1served')
  })

  it('keeps a change made to the session while it ran', async () => {
    h.listVaults.mockResolvedValue([rec({ cp: 3, pinBundle: BUNDLE })])
    setUnlockedShare(GK, share())
    h.hold = h.held()
    const done = concludeRegistration(GK)
    await settle()
    setUnlockedShare(GK, { ...getUnlockedShare(GK)!, myName: 'Ana B' }) // a rename, as api.ts writes it
    h.hold.release()
    await done
    expect(getUnlockedShare(GK)).toMatchObject({ address: 'u1served', myName: 'Ana B' })
  })
})

describe('the session follows the vault (unlock)', () => {
  const deps = (over: Record<string, unknown> = {}) => ({
    loadVault: async () => { await waitHold(); return share() },
    setUnlockedShare,
    markVaultUnlocked: vi.fn(),
    unlockVault: async () => ({ ok: true }),
    registerThisDevice: async () => true,
    adoptVaultReceivers: async () => ({ state: 'verified', address: 'u1served' }),
    ...over,
  }) as never

  it('passphrase', async () => {
    h.hold = h.held()
    const d = deps()
    const done = unlockWith(d, GK, 'net', 'right')
    await settle()
    remove(GK)
    h.hold.release()
    const r = await done
    expect(r.ok).toBe(false)
    expect(unlockedHere(GK)).toBe(false)
    expect(readSecretFor(GK)).toBeUndefined()
    expect((d as unknown as { markVaultUnlocked: ReturnType<typeof vi.fn> }).markVaultUnlocked).not.toHaveBeenCalled()
  })

  it('with the passphrase, opens when the session is cleared but the vault stays', async () => {
    h.hold = h.held()
    const done = unlockWith(deps(), GK, 'net', 'right')
    await settle()
    clearUnlockedShare(GK)
    h.hold.release()
    expect(await done).toEqual({ ok: true })
    expect(unlockedHere(GK)).toBe(true)
  })

  it('with the passphrase, opens as before when the vault stays', async () => {
    expect(await unlockWith(deps(), GK, 'net', 'right')).toEqual({ ok: true })
    expect(unlockedHere(GK)).toBe(true)
  })

  it('passkey', async () => {
    h.hold = h.held()
    const markVaultUnlocked = vi.fn()
    const { setReadSecret } = await import('./session')
    const done = unlockWithPasskeyUsing({
      loadPrfWrap: () => ({ credentialId: 'AQID', salt: 'aa', iv: 'bb', cipher: 'cc' }),
      openPrf: async () => { await waitHold(); return new Uint8Array(32).fill(7) },
      setReadSecret,
      markVaultUnlocked,
    } as never, GK, 'localhost', {} as never)
    await settle()
    remove(GK)
    h.hold.release()
    expect(await done).toBe('removed')
    expect(readSecretFor(GK)).toBeUndefined()
    expect(markVaultUnlocked).not.toHaveBeenCalled()
  })
})

describe('what puts a share in the session', () => {
  // Opening a vault (unlock.ts) and creating one (NetVault) seat a share; everything else rewrites the
  // one already held, through `rewriteUnlockedShare`.
  const SRC = fileURLToPath(new URL('.', import.meta.url))
  const files = (dir: string, out: string[] = []): string[] => {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e)
      if (statSync(p).isDirectory()) { files(p, out); continue }
      if (/\.tsx?$/.test(e) && !/\.test\.tsx?$/.test(e)) out.push(p)
    }
    return out
  }
  it('is the unlock and the creation, and nothing else', () => {
    const callers = files(SRC)
      .filter((p) => /\bsetUnlockedShare\s*\(/.test(codeAt(p)))
      .map((p) => relative(SRC, p).split('\\').join('/'))
      .sort()
    expect(callers).toEqual(['acting-test-support.ts', 'screens/NetVault.tsx', 'session.ts', 'unlock.ts'])
  })
})
