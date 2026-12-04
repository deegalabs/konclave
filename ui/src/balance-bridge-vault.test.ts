import { describe, expect, it, vi } from 'vitest'

// The local bridge reads the balance of the vault it is GIVEN, not of whatever another tab selected
// meanwhile: the proposal page and the signing panel pin their vault, and the figure is also kept as
// that vault's in the vault list's cache.
const mem = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, String(v)),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
})
const urls: string[] = []
vi.stubGlobal('fetch', async (url: string) => {
  urls.push(String(url))
  return new Response(JSON.stringify({ configured: true, spendable_zat: 1, total_zat: 1 }), { status: 200 })
})
const { readBalance, IS_NET } = await import('./api')

describe('the bridge balance read names the vault it is given', () => {
  it('runs on the bridge path', () => expect(IS_NET).toBe(false))

  it('a pinned id is the vault asked for, even when the selection moved', async () => {
    mem.set('konclave.selectedVault', 'vOther')
    urls.length = 0
    await readBalance('vPinned')
    expect(urls).toHaveLength(1)
    expect(urls[0]).toContain('/api/balance?vault=vPinned')
  })

  it('no id: the selection, as before', async () => {
    mem.set('konclave.selectedVault', 'vSel')
    urls.length = 0
    await readBalance()
    expect(urls[0]).toContain('/api/balance?vault=vSel')
  })
})
