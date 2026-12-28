// @vitest-environment jsdom
// A read of a vault's balance or proposals takes time. When the vault is removed from this device
// while the read is on its way, its answer is still returned to the screen, but what the vault list
// keeps for that vault is not written back: whether the vault is still here is decided when the read
// began, not when it ends. Each case holds the read open, removes the vault, then lets it answer.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ID = 'c7'.repeat(32)
const h = vi.hoisted(() => {
  let open: () => void = () => {}
  const gate = () => new Promise<void>((r) => { open = r })
  return { gate, release: () => open(), held: false }
})
vi.mock('./helper', async (orig) => ({
  ...(await orig<typeof import('./helper')>()),
  helperConfigured: () => true, NET_AT_LOAD: true,
  vaultBalance: async () => {
    if (h.held) await h.gate()
    return { total_zat: 5, orchard_spendable_zat: 5, shielded_spendable_zat: 5, chain_tip_height: 1 }
  },
  listProposals: async () => {
    if (h.held) await h.gate()
    return [{ id: 'p1', vault_id: ID, kind: 'payment', state: 'open', proposer: 'Ana', amount_zat: 1, to: 'u1abc', created_at_unix: 1, expiry_unix: 9e9, approvals: [], refusals: [] }]
  },
}))
const api = await import('./api')
const { clearVaultTraces } = await import('./remove-vault')
const { statusKey } = await import('./vault-status')

const tick = () => new Promise((r) => setTimeout(r, 0))
beforeEach(() => { localStorage.clear(); h.held = false; api.setSelectedVault(ID) })

describe('a read that ends after its vault was removed', () => {
  it('the balance read is still answered, and nothing is kept for the removed vault', async () => {
    h.held = true
    const read = api.readBalance(ID)
    await tick()
    clearVaultTraces(ID)
    h.release()
    expect(await read).not.toBeNull()
    expect(localStorage.getItem(statusKey(ID))).toBeNull()
  })
  it('the proposals read likewise', async () => {
    h.held = true
    const read = api.getProposals()
    await tick()
    clearVaultTraces(ID)
    h.release()
    expect(await read).not.toBeNull()
    expect(localStorage.getItem(statusKey(ID))).toBeNull()
  })
  it('with nothing removed, both reads are kept for the vault list', async () => {
    await api.readBalance(ID)
    expect(localStorage.getItem(statusKey(ID)), 'balance').not.toBeNull()
    localStorage.clear()
    api.setSelectedVault(ID)
    await api.getProposals()
    expect(localStorage.getItem(statusKey(ID)), 'proposals').not.toBeNull()
  })
})
