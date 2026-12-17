import { describe, expect, it } from 'vitest'
import { confirmationsOf, depositStatus, DEPOSIT_STATUS_KEY } from './deposit-status'
import { codeOf } from './source-scan'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'

// #310: Receive answered "what is the address" and left "did it arrive, and can I use it?" to a list
// of hex strings at the bottom. The answer is one state, decided once, from what the screen already
// reads: the history, the balance and the chain tip.

const tx = (txid: string, mined_height: number | null) => ({ txid, mined_height })
const bal = (total: number, spendable: number, tip = 1_000) => ({ configured: true, total_zat: total, spendable_zat: spendable, chain_tip_height: tip })

describe('how far a deposit has got (#310)', () => {
  it('nothing read yet says nothing', () => {
    expect(depositStatus(null, [], new Set())).toEqual({ kind: 'unknown' })
    expect(depositStatus(bal(0, 0), null, new Set())).toEqual({ kind: 'unknown' })
  })

  it('no transaction at all: nothing has arrived', () => {
    expect(depositStatus(bal(0, 0), [], new Set())).toEqual({ kind: 'empty' })
  })

  it('a received transaction not yet in a block is on its way, before anything else', () => {
    expect(depositStatus(bal(5, 5), [tx('in', null), tx('old', 900)], new Set())).toEqual({ kind: 'arriving' })
  })

  it("the vault's own payment not yet in a block is not a deposit", () => {
    expect(depositStatus(bal(5, 5), [tx('out', null)], new Set(['out']))).toEqual({ kind: 'ready' })
  })

  it('money on the chain and not yet spendable is confirming, counted from the newest block', () => {
    expect(depositStatus(bal(10, 4, 1_003), [tx('a', 1_000), tx('b', 900)], new Set()))
      .toEqual({ kind: 'confirming', confirmations: 4, needed: 10 })
  })

  it('confirming with no block to count from gives no count, not a made-up one', () => {
    expect(depositStatus({ configured: true, total_zat: 10, spendable_zat: 4 }, [tx('a', 1_000)], new Set()))
      .toEqual({ kind: 'confirming', confirmations: null, needed: 10 })
  })

  it('all of it spendable: ready', () => {
    expect(depositStatus(bal(10, 10), [tx('a', 900)], new Set())).toEqual({ kind: 'ready' })
  })

  it('a history and nothing left: no band', () => {
    expect(depositStatus(bal(0, 0), [tx('a', 900)], new Set())).toEqual({ kind: 'unknown' })
  })

  it('confirmations count the block a transaction is in as the first', () => {
    expect(confirmationsOf(1_000, 1_000)).toBe(1)
    expect(confirmationsOf(1_009, 1_000)).toBe(10)
    expect(confirmationsOf(undefined, 1_000)).toBeNull()
    expect(confirmationsOf(1_000, null)).toBeNull()
  })

  it('the Dashboard counts confirmations with the same function', () => {
    const dash = codeOf('./screens/Dashboard.tsx')
    expect(dash).toMatch(/confirmationsOf\(/)
    expect(dash).not.toMatch(/tip\s*-\s*newestHeight/)
  })

  it('every state the band shows has its sentence in both languages', () => {
    for (const key of Object.values(DEPOSIT_STATUS_KEY)) {
      expect(en[key], key).toBeTruthy()
      expect(ptBR[key], key).toBeTruthy()
      expect(ptBR[key]).not.toBe(en[key])
    }
  })
})
