// @vitest-environment jsdom
// The same rule through the local bridge (the desktop app): a read still on its way when its vault is
// removed from this device answers the screen, and leaves nothing for the vault list.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ID = 'd8'.repeat(32)
const h = vi.hoisted(() => {
  let open: () => void = () => {}
  const gate = () => new Promise<void>((r) => { open = r })
  return { gate, release: () => open(), held: false }
})
vi.mock('./helper', async (orig) => ({ ...(await orig<typeof import('./helper')>()), helperConfigured: () => false, NET_AT_LOAD: false }))
const body = (path: string) =>
  path.includes('/api/balance')
    ? { configured: true, total_zat: 5, total_zec: '0.00000005', spendable_zat: 5, spendable_zec: '0.00000005' }
    : { proposals: [] }
vi.stubGlobal('fetch', async (url: string) => {
  if (h.held) await h.gate()
  return new Response(JSON.stringify(body(String(url))), { status: 200 })
})
const api = await import('./api')
const { clearVaultTraces } = await import('./remove-vault')
const { statusKey } = await import('./vault-status')

const tick = () => new Promise((r) => setTimeout(r, 0))
beforeEach(() => { localStorage.clear(); h.held = false; api.setSelectedVault(ID) })

describe('a bridge read that ends after its vault was removed', () => {
  it('the balance read is still answered, and nothing is kept for the removed vault', async () => {
    h.held = true
    const read = api.readBalance()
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
    await api.readBalance()
    expect(localStorage.getItem(statusKey(ID)), 'balance').not.toBeNull()
    localStorage.clear()
    api.setSelectedVault(ID)
    await api.getProposals()
    expect(localStorage.getItem(statusKey(ID)), 'proposals').not.toBeNull()
  })
})
