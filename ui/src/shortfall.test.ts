import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { codeOf } from './source-scan'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { RevealProvider } from './reveal'
import type { ShownStep } from './send-preflight'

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

const { bridgeFailure, createProposal, createPayroll, errorCode, humanError } = await import('./api')
const { unlockSeatForTest, membersAnswer } = await import('./acting-test-support')
unlockSeatForTest(VAULT, 1) // the device proposes as the seat it holds (#591)
const { executeProposal } = await import('./helper')
const { shortfallOf, shortfallText } = await import('./shortfall')
const { readReply } = await import('./send-outcome')
const { applyPlan, netReplyText, panelStep, stepResult } = await import('./send-preflight')

const { SECRET_MARK } = await import('./components')
const { SendError } = await import('./SendError')
const { I18nProvider } = await import('./i18n')

const tFor = (d: Record<string, string>) => (k: string, v?: Record<string, string | number>) =>
  (d[k] ?? k).replace(/\{(\w+)\}/g, (_, n: string) => String(v?.[n] ?? `{${n}}`))

// The coordinator's answer (`insufficient_funds_resp` in helper-server): the vault of #1016, four
// notes at the creation check's fee.
const short = {
  error: 'insufficient funds',
  available_zat: 49_000,
  required_zat: 50_000,
  short_zat: 1_000,
  fee: 'highest_rate',
  detail: 'the vault can spend 49000 zatoshi and this needs 50000 set aside (the amount plus the network fee at the highest rate)',
}
const bare = { ...short, required_zat: 60_000, short_zat: 11_000, fee: 'not_counted' }

const payment = () => createProposal(VAULT, { proposer: 'alice', to_address: 'u1x', value_zec: '0.0003' })
const payroll = () => createPayroll(VAULT, 'alice', [{ address: 'u1x', value_zec: '0.0003' }])
/** What the screens say about a refused create, in one language. */
const said = async (create: typeof payment, d: Record<string, string>) => {
  const r = await create()
  if (r.ok) throw new Error('the coordinator refused it')
  return humanError(tFor(d), r.error, r.detail, r.tooLarge, undefined, r.shortfall)
}

// The words a member reads, whole: a figure that is a reserve is never called the fee charged.
const FACTS_EN = 'The vault can spend 0.00049 ZEC, and this payment needs 0.0005 ZEC set aside. The network fee can be more than the estimate on screen, depending on how the vault holds its balance: one received in several parts, for example, can cost more to send. The amount set aside counts that fee at the higher of its two rates, so the fee charged can be lower.'
const RESERVE_EN = `${FACTS_EN} Propose a lower amount or add funds.`
// At the send the payment is approved and holds its amount until it expires, so a new
// proposal can only use what is left: the way out is to add funds.
const SEND_EN = 'Add funds and try again. This proposal holds its amount until it expires, so a new one can only use what is left.'
const REFUSED_EN = `${FACTS_EN} ${SEND_EN}`
const FACTS_PT = 'O cofre pode gastar 0.00049 ZEC, e este pagamento exige uma reserva de 0.0005 ZEC. A taxa da rede pode passar da estimativa na tela, dependendo de como o cofre guarda o saldo: um saldo recebido em várias partes, por exemplo, pode custar mais para enviar. A reserva conta essa taxa pela maior das duas tarifas, então a taxa cobrada pode ser menor.'
const RESERVE_PT = `${FACTS_PT} Proponha um valor menor ou adicione fundos.`
const REFUSED_PT = `${FACTS_PT} Adicione fundos e tente de novo. Esta proposta segura o valor dela até expirar, então uma nova só pode usar o que sobra.`

beforeEach(() => { answer = { status: 422, body: short } })

describe('a refused proposal says how much the vault has and how much it needs', () => {
  for (const [name, create] of [['payment', payment], ['payroll', payroll]] as const) {
    it(`a ${name}, in both languages`, async () => {
      expect(await said(create, en)).toBe(RESERVE_EN)
      expect(await said(create, ptBR)).toBe(RESERVE_PT)
    })
  }

  it('an amount that alone is above the balance does not claim to count the fee', async () => {
    answer.body = bare
    expect(await said(payment, en)).toBe('The vault can spend 0.00049 ZEC and this payment asks for 0.0006 ZEC, before the network fee. Propose a lower amount or add funds.')
    expect(await said(payment, ptBR)).toBe('O cofre pode gastar 0.00049 ZEC e este pagamento pede 0.0006 ZEC, sem contar a taxa da rede. Proponha um valor menor ou adicione fundos.')
  })

  it('a coordinator that does not name the fee gets both figures and no claim about the rate', async () => {
    answer.body = { ...short, fee: undefined }
    expect(await said(payment, en)).toBe('The vault can spend 0.00049 ZEC and this payment needs 0.0005 ZEC (amount + network fee). Propose a lower amount or add funds.')
    expect(await said(payment, ptBR)).toBe('O cofre pode gastar 0.00049 ZEC e este pagamento precisa de 0.0005 ZEC (valor + taxa da rede). Proponha um valor menor ou adicione fundos.')
  })

  it('without readable figures it still says what happened', async () => {
    answer.body = { ...short, required_zat: '50000' }
    expect(await said(payment, en)).toBe(en['error.insufficient'])
  })
})

it("a raw engine error from the local bridge carries its figures apart too, so a screen can keep them out of a toast", () => {
  const detail = 'propose_transfer: InsufficientFunds { available: Zatoshis(49000), required: Zatoshis(50000) }'
  expect(bridgeFailure({ error: 'proposal rejected', detail }, 502)).toEqual({ ok: false, error: 'proposal rejected', detail, shortfall: { availableZat: 49_000, requiredZat: 50_000 } })
  expect(bridgeFailure({ error: 'proposal rejected' }, 502)).toEqual({ ok: false, error: 'proposal rejected' })
})

describe('at the send, the same figures reach the panel and /net', () => {
  it('the last gate refuses with the same figures, and says to add funds', async () => {
    const end = readReply(await executeProposal({ vault: 'gp', proposalId: 'p1', relayBase: 'https://relay.invalid', room: 'r', dryRun: false }))
    expect(panelStep(end, tFor(en), 0)).toEqual({ do: 'fail', text: REFUSED_EN, raw: 'insufficient funds', shortfall: { availableZat: 49_000, requiredZat: 50_000, fee: 'highest_rate' } })
    expect(netReplyText(end, 0)).toEqual({ pt: REFUSED_PT, en: REFUSED_EN, stop: true })
  })

  it('a shortfall found while building, after the gate, says both figures and nothing about the rate', () => {
    const raw = '/usr/local/bin/konclave-signer exited with 1: Error: propose_transfer: InsufficientFunds { available: Zatoshis(49000), required: Zatoshis(50000) }'
    const end = readReply({ error: raw })
    const step = panelStep(end, tFor(en), 0)
    expect(step).toEqual({ do: 'fail', text: `The vault can spend 0.00049 ZEC and this payment needs 0.0005 ZEC (amount + network fee). ${SEND_EN}`, raw, shortfall: { availableZat: 49_000, requiredZat: 50_000 } })
    expect(netReplyText(end, 0).en).toBe((step as { text: string }).text)
  })
})

describe('a hidden balance stays hidden when a send is refused', () => {
  const step = { do: 'fail', text: REFUSED_EN, raw: 'insufficient funds', shortfall: { availableZat: 49_000, requiredZat: 50_000, fee: 'highest_rate' } } as const

  it('the panel gets the figures apart, to draw the balance under the veil', () => {
    expect(stepResult(step)).toEqual({ error: REFUSED_EN, shortfall: step.shortfall })
    const marked = shortfallText(tFor(en), step.shortfall, 'send', SECRET_MARK)
    expect(marked).toBe(REFUSED_EN.replace('0.00049', SECRET_MARK))
  })

  it('the notice that floats over the page carries no figure', () => {
    const { toast } = applyPlan(step, false)
    expect(toast).toEqual({ kind: 'err', key: 'toast.sendShort' })
    for (const d of [en, ptBR]) for (const k of ['toast.sendShort', 'toast.proposeShort']) expect(d[k]).toMatch(/^[^\d{]+$/)
  })

  for (const [locale, d] of [['en', en], ['pt-BR', ptBR]] as const)
    it(`the other devices are told it is about funds, whatever language this one reads (${locale})`, () => {
      const plan = applyPlan(panelStep(readReply({ error: 'insufficient funds', shortfall: step.shortfall }), tFor(d), 0) as ShownStep, false)
      expect(errorCode(plan.withdraw!)).toBe('funds')
    })

  for (const revealed of [false, true]) {
    it(`the sentence drawn with amounts ${revealed ? 'shown' : 'hidden'}`, () => {
      const html = renderToStaticMarkup(createElement(I18nProvider, null, createElement(RevealProvider, { initial: revealed, children: createElement(SendError, { text: REFUSED_EN, shortfall: step.shortfall }) })))
      expect(html.includes('0.00049')).toBe(revealed)
      expect(html).toContain('0.0005 ZEC')
    })
  }

  it('and the panel draws a failed send only through it', () => {
    expect(codeOf('screens/SigningPanel.tsx')).toMatch(/aria-atomic="false" id="sign-err-text"><SendError text=\{errShown\.text\} shortfall=\{errShortfall\} \/><\/div>/)
  })
})

describe('the figures are read strictly', () => {
  it('a full refusal, an empty vault included', () => {
    expect(shortfallOf(short)).toEqual({ availableZat: 49_000, requiredZat: 50_000, fee: 'highest_rate' })
    expect(shortfallOf(bare)).toEqual({ availableZat: 49_000, requiredZat: 60_000, fee: 'not_counted' })
    expect(shortfallOf({ ...short, available_zat: 0 })?.availableZat).toBe(0)
  })

  it('a fee basis it does not know, or none, is not guessed', () => {
    for (const fee of [undefined, 'lowest_rate', true]) expect(shortfallOf({ ...short, fee })).toEqual({ availableZat: 49_000, requiredZat: 50_000 })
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
      { ...short, required_zat: 2 ** 53 },
    ]) expect(shortfallOf(bad), JSON.stringify(bad)).toBeUndefined()
  })
})

describe('one contract with the coordinator', () => {
  it('the code and the fields are the ones it writes, in one place', () => {
    const rust = readFileSync(new URL('../../helper-server/src/main.rs', import.meta.url), 'utf8')
    const at = rust.indexOf('fn insufficient_funds_resp(')
    expect(at).toBeGreaterThan(-1)
    const body = rust.slice(at, rust.indexOf('\n}\n', at))
    for (const field of ['"error": "insufficient funds"', '"available_zat": available', '"required_zat": required', '"fee": fee', '"highest_rate"', '"not_counted"'])
      expect(body).toContain(field)
    expect(rust.split('"error": "insufficient funds"').length - 1).toBe(1)
  })

  it('both screens hand the figures to humanError', () => {
    for (const screen of ['screens/NewPayment.tsx', 'screens/NewPayroll.tsx'])
      expect(codeOf(screen), screen).toMatch(/humanError\(t, res\.error, [^\n]*res\.shortfall\)/)
  })
})
