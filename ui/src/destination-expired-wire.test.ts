import { describe, expect, it, vi } from 'vitest'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { destinationExpiredOf, destinationExpiredText, expiredOnScreen, expiredWithin } from './destination-expired'

// #1053 item 1, from the wire to the words. The wallet library refuses an address for its ZIP 316
// expiry; the coordinator and the bridge answer `{error, reason:"destination_expired", expiry, line?}`
// (`destination_expired_body` in the orchestrator). Every path a member meets it on is driven through
// the real clients over a stubbed fetch, so a path that dropped the case would show the raw sentence.
const mem = new Map<string, string>()
if (typeof globalThis.localStorage === 'undefined' || !globalThis.localStorage?.setItem) {
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    clear: () => mem.clear(),
  })
}
localStorage.setItem('konclave.coord.mode', 'custom')
localStorage.setItem('konclave.coord.url', 'https://coordinator.invalid')
localStorage.setItem('konclave.selectedVault', 'a'.repeat(64))

// The coordinator's answer, as `destination_expired_body` writes it.
const PAY = 'the address you are paying has expired; ask the recipient for a current one'
const refusal = (expiry: 'expired' | 'expires_too_soon', line?: number) => ({
  error: line ? `the address on line ${line} has expired; ask the recipient for a current one` : PAY,
  reason: 'destination_expired',
  expiry,
  ...(line ? { line } : {}),
})
let answer: { status: number; body: unknown } = { status: 422, body: refusal('expired') }
vi.stubGlobal('fetch', async (url: string) => String(url).includes('/api/vault/members') ? membersAnswer(['alice', 'bob']) : new Response(JSON.stringify(answer.body), { status: answer.status }))

const { createProposal, createPayroll, humanError, bridgeFailure, IS_NET } = await import('./api')
const { unlockSeatForTest, membersAnswer } = await import('./acting-test-support')
unlockSeatForTest('a'.repeat(64), 1)
const { executeProposal } = await import('./helper')
const { readReply } = await import('./send-outcome')
const { netReplyText, panelStep } = await import('./send-preflight')

const from = (d: Record<string, string>) => (k: string, v?: Record<string, string | number>) =>
  d[k]!.replace(/\{(\w+)\}/g, (_, n: string) => String(v?.[n] ?? `{${n}}`))
const t = from(en as Record<string, string>)
const tPt = from(ptBR as Record<string, string>)

describe('an expired destination reaches the screen as its case, on every path', () => {
  it('runs against the coordinator (the browser path)', () => {
    expect(IS_NET).toBe(true)
  })

  it('a payment refused at creation names the expiry, not the raw sentence', async () => {
    answer = { status: 422, body: refusal('expired') }
    const res = await createProposal('a'.repeat(64), { proposer: 'alice', to_address: 'u1x', value_zec: '0.01' })
    expect(res).toEqual({ ok: false, error: 'destination_expired', detail: PAY, expired: { expiry: 'expired' } })
    if (res.ok) throw new Error('unreachable')
    expect(humanError(t, res.error, res.detail, res.tooLarge, res.expired && { refusal: res.expired, lines: 0 })).toBe(en['error.destinationExpired'])
  })

  it('an address that expires before the payment could be mined is told apart', async () => {
    answer = { status: 422, body: refusal('expires_too_soon') }
    const res = await createProposal('a'.repeat(64), { proposer: 'alice', to_address: 'u1x', value_zec: '0.01' })
    if (res.ok) throw new Error('unreachable')
    expect(humanError(t, res.error, res.detail, res.tooLarge, res.expired && { refusal: res.expired, lines: 0 })).toBe(en['error.destinationExpiresSoon'])
  })

  it('a payroll refused at creation names its line', async () => {
    answer = { status: 422, body: refusal('expired', 2) }
    const res = await createPayroll('a'.repeat(64), 'alice', [{ address: 'u1x', value_zec: '0.01' }, { address: 'u1y', value_zec: '0.01' }])
    expect(res).toMatchObject({ ok: false, error: 'destination_expired', expired: { expiry: 'expired', line: 2 } })
    if (res.ok) throw new Error('unreachable')
    const refusal2 = res.expired!
    expect(humanError(t, res.error, res.detail, res.tooLarge, { refusal: refusal2, lines: 2 })).toBe(t('error.destinationExpiredLine', { n: 2 }))
    expect(humanError(t, res.error, res.detail, res.tooLarge, { refusal: refusal2, lines: 2, labelOf: () => 'Ana' })).toBe(t('error.destinationExpiredLineNamed', { n: 2, label: 'Ana' }))
  })

  it('a send refused at its last gate, in the signing panel and on /net, in both languages', async () => {
    answer = { status: 422, body: refusal('expires_too_soon', 3) }
    const r = await executeProposal({ vault: 'gp', proposalId: 'p1', relayBase: 'https://relay.invalid', room: 'r', dryRun: false })
    expect(r).toMatchObject({ expired: { expiry: 'expires_too_soon', line: 3 } })
    const text = t('error.destinationExpiresSoonLine', { n: 3 })
    const raw = r && 'error' in r ? r.error : ''
    expect(panelStep(readReply(r), t, 3)).toEqual({ do: 'fail', text, raw })
    expect(netReplyText(readReply(r), 3)).toEqual({ en: text, pt: tPt('error.destinationExpiresSoonLine', { n: 3 }), stop: true })
    // The coordinator's line is its word: a request that had fewer lines, or a payment, names none.
    const unnamed = t('error.destinationExpiresSoon')
    expect(panelStep(readReply(r), t, 2)).toEqual({ do: 'fail', text: unnamed, raw })
    expect(panelStep(readReply(r), t, 0)).toEqual({ do: 'fail', text: unnamed, raw })
    expect(netReplyText(readReply(r), 0).en).toBe(unnamed)
    expect(humanError(t, 'destination_expired', PAY, undefined, { refusal: { expiry: 'expired', line: 3 }, lines: 0 })).toBe(en['error.destinationExpired'])
  })

  it('the local bridge answers it the same way', () => {
    expect(bridgeFailure(refusal('expired') as unknown as Record<string, unknown>, 422)).toEqual({ ok: false, error: 'destination_expired', detail: PAY, expired: { expiry: 'expired' } })
  })

  it('a bare reason with no expiry is still worded as an expired address, never as invalid', () => {
    expect(destinationExpiredOf({ reason: 'destination_expired' })).toBeUndefined()
    expect(humanError(t, 'destination_expired', PAY)).toBe(en['error.destinationExpired'])
  })
})

describe('reading the answer', () => {
  it('takes only a known expiry and a whole line counted from 1', () => {
    expect(destinationExpiredOf({ reason: 'destination_expired', expiry: 'expired', line: 1 })).toEqual({ expiry: 'expired', line: 1 })
    expect(destinationExpiredOf({ reason: 'destination_expired', expiry: 'later' })).toBeUndefined()
    expect(destinationExpiredOf({ reason: 'destination_expired', expiry: 'expired', line: 0 })).toBeUndefined()
    expect(destinationExpiredOf({ reason: 'destination_expired', expiry: 'expired', line: 1.5 })).toBeUndefined()
    expect(destinationExpiredOf({ reason: 'invalid_address', expiry: 'expired' })).toBeUndefined()
    expect(destinationExpiredOf(null)).toBeUndefined()
  })

  it('a line with a blank label is named by its number', () => {
    expect(destinationExpiredText(t, { expiry: 'expired', line: 4 }, 4, () => '  ')).toBe(t('error.destinationExpiredLine', { n: 4 }))
  })
})

describe('the line the coordinator names is the row the member sees', () => {
  const a = { k: 'a' }, blank = { k: 'blank' }, b = { k: 'b' }
  it('a blank row before it moves the number', () => {
    // The screen shows a, blank, b; the coordinator was sent a, b and names its line 2: that is row 3.
    expect(expiredOnScreen({ expiry: 'expired', line: 2 }, [a, b], [a, blank, b])).toEqual({ expiry: 'expired', line: 3 })
  })
  it('a row no longer on screen is not named, and a payment has no line', () => {
    expect(expiredOnScreen({ expiry: 'expired', line: 2 }, [a, b], [a])).toEqual({ expiry: 'expired' })
    expect(expiredOnScreen({ expiry: 'expired' }, [a], [a])).toEqual({ expiry: 'expired' })
  })
  // The line is the coordinator's word: one past the lines sent, or any line on a payment, names
  // nothing, so the refusal keeps its expiry and drops the line.
  it('a line the request did not have is not named', () => {
    expect(expiredOnScreen({ expiry: 'expired', line: 3 }, [a, b], [a, b])).toEqual({ expiry: 'expired' })
    expect(expiredWithin({ expiry: 'expires_too_soon', line: 1 }, 0)).toEqual({ expiry: 'expires_too_soon' })
    expect(expiredWithin({ expiry: 'expired', line: 2 }, 2)).toEqual({ expiry: 'expired', line: 2 })
    expect(expiredWithin({ expiry: 'expired', line: 3 }, 2)).toEqual({ expiry: 'expired' })
  })
})
