import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { codeOf } from './source-scan'

// #1016. The coordinator refuses a payment it cannot fund with the two figures that decide it, and the
// app dropped them on the way: the member read "not enough balance" next to an available balance that
// covered the amount and the fee shown. These drive the coordinator's own answer through the real
// client (a stubbed fetch), and check the words the member reads.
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
const VAULT = 'a'.repeat(64)
localStorage.setItem('konclave.selectedVault', VAULT)
let answer: { status: number; body: unknown } = { status: 200, body: {} }
vi.stubGlobal('fetch', async (url: string) => String(url).includes('/api/vault/members') ? membersAnswer(['alice', 'bob']) : new Response(JSON.stringify(answer.body), { status: answer.status }))

const { createProposal, createPayroll, humanError } = await import('./api')
const { unlockSeatForTest, membersAnswer } = await import('./acting-test-support')
unlockSeatForTest(VAULT, 1) // the device proposes as the seat it holds (#591)
const { executeProposal } = await import('./helper')
const { shortfallOf } = await import('./shortfall')
const { readReply } = await import('./send-outcome')
const { netReplyText, panelStep } = await import('./send-preflight')

const tFor = (d: Record<string, string>) => (k: string, v?: Record<string, string | number>) =>
  (d[k] ?? k).replace(/\{(\w+)\}/g, (_, n: string) => String(v?.[n] ?? `{${n}}`))

// The coordinator's answer (`insufficient_funds_resp` in helper-server): the vault of #1016, four
// notes at the creation check's fee.
const short = {
  error: 'insufficient funds',
  available_zat: 49_000,
  required_zat: 50_000,
  short_zat: 1_000,
  fee_included: true,
  detail: 'the vault holds 49000 zatoshi and this needs 50000 (amount plus the network fee)',
}
const bare = { ...short, required_zat: 60_000, short_zat: 11_000, fee_included: false }

const payment = () => createProposal(VAULT, { proposer: 'alice', to_address: 'u1x', value_zec: '0.0003' })
const payroll = () => createPayroll(VAULT, 'alice', [{ address: 'u1x', value_zec: '0.0003' }])
/** What the screens say about a refused create, in one language. */
const said = async (create: typeof payment, d: Record<string, string>) => {
  const r = await create()
  if (r.ok) throw new Error('the coordinator refused it')
  return humanError(tFor(d), r.error, r.detail, r.tooLarge, undefined, r.shortfall)
}

beforeEach(() => { answer = { status: 422, body: short } })

describe('a refused proposal says how much the vault has and how much it needs', () => {
  for (const [name, create] of [['payment', payment], ['payroll', payroll]] as const) {
    it(`a ${name}, in both languages`, async () => {
      expect(await said(create, en)).toBe('The vault holds 0.00049 ZEC and this payment needs 0.0005 ZEC (amount + network fee). Lower the amounts or add funds.')
      expect(await said(create, ptBR)).toBe('O cofre tem 0.00049 ZEC e este pagamento precisa de 0.0005 ZEC (valor + taxa da rede). Reduza os valores ou adicione fundos.')
    })
  }

  it('an amount that alone is above the balance does not claim to count the fee', async () => {
    answer.body = bare
    for (const d of [en, ptBR]) {
      const text = await said(payment, d)
      expect(text).toContain('0.00049')
      expect(text).toContain('0.0006')
      expect(text).not.toBe(tFor(d)('error.insufficientExact', { have: '0.00049', need: '0.0006' }))
      expect(text).not.toContain('{')
    }
  })

  it('without readable figures it still says what happened', async () => {
    answer.body = { ...short, required_zat: '50000' }
    expect(await said(payment, en)).toBe(en['error.insufficient'])
  })
})

describe('at the send, the same figures reach the panel and /net', () => {
  it('the last gate refuses with the same words', async () => {
    const end = readReply(await executeProposal({ vault: 'gp', proposalId: 'p1', relayBase: 'https://relay.invalid', room: 'r', dryRun: false }))
    const want = (d: Record<string, string>) => tFor(d)('error.insufficientExact', { have: '0.00049', need: '0.0005' })
    expect(panelStep(end, tFor(en), 0)).toEqual({ do: 'fail', text: want(en), raw: 'insufficient funds' })
    expect(netReplyText(end, 0)).toEqual({ pt: want(ptBR), en: want(en), stop: true })
  })
})

describe('the figures are read strictly', () => {
  it('a full refusal, an empty vault included', () => {
    expect(shortfallOf(short)).toEqual({ availableZat: 49_000, requiredZat: 50_000, feeIncluded: true })
    expect(shortfallOf(bare)).toEqual({ availableZat: 49_000, requiredZat: 60_000, feeIncluded: false })
    expect(shortfallOf({ ...short, available_zat: 0 })?.availableZat).toBe(0)
  })

  it('a coordinator from before `fee_included` is read as counting the fee', () => {
    expect(shortfallOf({ ...short, fee_included: undefined })?.feeIncluded).toBe(true)
  })

  it('and nothing else is one', () => {
    for (const bad of [
      null,
      'insufficient funds',
      { ...short, error: 'too many actions' },
      { ...short, available_zat: '49000' },
      { ...short, available_zat: -1 },
      { ...short, required_zat: 50_000.5 },
      { ...short, required_zat: undefined },
      { ...short, required_zat: 49_000 },
    ]) expect(shortfallOf(bad), JSON.stringify(bad)).toBeUndefined()
  })
})

describe('one contract with the coordinator', () => {
  it('the code and the fields are the ones it writes, in one place', () => {
    const rust = readFileSync(new URL('../../helper-server/src/main.rs', import.meta.url), 'utf8')
    const at = rust.indexOf('fn insufficient_funds_resp(')
    expect(at).toBeGreaterThan(-1)
    const body = rust.slice(at, rust.indexOf('\n}\n', at))
    for (const field of ['"error": "insufficient funds"', '"available_zat": available', '"required_zat": required', '"fee_included": fee_included'])
      expect(body).toContain(field)
    expect(rust.split('"error": "insufficient funds"').length - 1).toBe(1)
  })

  it('both screens hand the figures to humanError', () => {
    for (const screen of ['screens/NewPayment.tsx', 'screens/NewPayroll.tsx'])
      expect(codeOf(screen), screen).toMatch(/humanError\(t, res\.error, [^\n]*res\.shortfall\)/)
  })
})
