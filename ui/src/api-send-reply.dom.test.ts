// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

// What the Proposal screen is told when a send does not come back clean. A real send with no answer
// has its own wording, and the coordinator's and the bridge's own words reach the screen as they are.
const fetched = vi.fn(async (..._a: unknown[]): Promise<Response> => new Response('{}', { status: 200 }))
vi.stubGlobal('fetch', fetched)
const api = await import('./api')
const { translateStatic } = await import('./i18n')
const tk = ((key: string) => key) as Parameters<typeof api.humanError>[0]

const BROADCAST_TEXT = "the payment may or may not have reached the network; do not retry yet, check the vault's history first"
const UNSETTLED_TEXT = 'an earlier attempt to send this payment is not settled; it may already be on the network, do not retry yet'

beforeEach(() => fetched.mockReset())

describe('a send that does not come back clean', () => {
  it('a real send with no answer gets the careful wording', async () => {
    fetched.mockRejectedValueOnce(new TypeError('NetworkError when attempting to fetch resource.'))
    const r = await api.sendProposal('p1', false)
    expect(r).toMatchObject({ ok: false, error: api.SEND_UNCLEAR })
    if (r.ok) throw new Error('unreachable')
    expect(api.humanError(tk, r.error, r.detail)).toBe('error.sendUnclear')
  })
  it('pair: a dry run with no answer keeps its own wording', async () => {
    fetched.mockRejectedValueOnce(new TypeError('NetworkError when attempting to fetch resource.'))
    const r = await api.sendProposal('p1', true)
    if (r.ok) throw new Error('unreachable')
    expect(r.error).toBe('send failed')
    expect(api.humanError(tk, r.error, r.detail)).toBe('error.ceremony')
  })
  it('the careful wording wins over the detail text', () => {
    expect(api.humanError(tk, api.SEND_UNCLEAR, 'TypeError: Failed to fetch')).toBe('error.sendUnclear')
    expect(api.humanError(tk, api.SEND_UNCLEAR, 'connection refused, timed out')).toBe('error.sendUnclear')
  })
  it.each([[502, BROADCAST_TEXT], [409, UNSETTLED_TEXT]])('pair: a %i shows its own words, as it did before', async (status, text) => {
    fetched.mockResolvedValueOnce(new Response(JSON.stringify({ error: text, txid: 'ab'.repeat(32), state: 'ready' }), { status }))
    const r = await api.sendProposal('p1', false)
    if (r.ok) throw new Error('unreachable')
    expect(api.humanError(tk, r.error, r.detail)).toBe(text)
  })
  it('both languages carry the careful wording', () => {
    for (const lang of ['en', 'pt-BR'] as const) {
      const s = translateStatic('error.sendUnclear', undefined, lang)
      expect(s).not.toBe('error.sendUnclear')
      expect(s.toLowerCase()).not.toMatch(/nothing was sent|nada foi enviado/)
    }
  })
})
