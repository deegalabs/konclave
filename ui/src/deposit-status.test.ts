import { describe, expect, it } from 'vitest'
import { confirmationsOf, depositStatus, directionOf, DEPOSIT_STATUS_KEY } from './deposit-status'
import { codeOf } from './source-scan'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'

// #310: Receive answered "what is the address" and left "did it arrive, and can I use it?" to a list
// of hex strings at the bottom. The answer is one state, decided once, from the history, the balance
// and the chain tip.

const tx = (txid: string, mined_height: number | null) => ({ txid, mined_height })
const bal = (total: number, spendable: number, tip = 1_000) => ({ configured: true, total_zat: total, spendable_zat: spendable, chain_tip_height: tip })

describe('which way a transaction went', () => {
  it('a transaction the ledger holds was sent', () => {
    expect(directionOf('own', new Set(['own']))).toBe('sent')
  })
  it('a transaction the ledger does not hold is unknown, never received', () => {
    expect(directionOf('x', new Set())).toBe('unknown')
    expect(directionOf('x', new Set(['own']))).toBe('unknown')
  })
  it('until the ledger answers, every transaction is unknown', () => {
    expect(directionOf('own', null)).toBe('unknown')
  })
  it('the history screen has no rule of its own', () => {
    const src = codeOf('./screens/Receive.tsx')
    expect(src).toMatch(/directionOf\(/)
    expect(src).not.toMatch(/sentIds\s*[?!]?\.\s*has\(/)
  })
})

describe('how far a deposit has got (#310)', () => {
  it('nothing read yet says nothing', () => {
    expect(depositStatus(null, [], new Set())).toEqual({ kind: 'unknown' })
    expect(depositStatus(bal(0, 0), null, new Set())).toEqual({ kind: 'unknown' })
  })

  it('no transaction at all: nothing has arrived', () => {
    expect(depositStatus(bal(0, 0), [], new Set())).toEqual({ kind: 'empty' })
  })

  // The coordinator's wallet scans blocks, never the mempool, and stores the vault's own payment
  // before it broadcasts it: a row with no block is almost always the vault's payment, and a deposit
  // shows only once it is mined. So no row with no block is called a deposit on its way (#1333
  // review; telling received from sent is #125).
  it('a row with no block is never said to be a deposit on its way', () => {
    expect(depositStatus(bal(5, 5), [tx('x', null), tx('old', 900)], new Set())).toEqual({ kind: 'ready' })
    expect(depositStatus(bal(10, 4, 1_003), [tx('x', null), tx('a', 1_000)], new Set()))
      .toEqual({ kind: 'confirming', confirmations: 4, needed: 10 })
    expect(DEPOSIT_STATUS_KEY).not.toHaveProperty('arriving')
  })

  it("the vault's own payment gives no count: its change needs 3, not 10", () => {
    expect(depositStatus(bal(10, 4, 1_100), [tx('out', 1_099), tx('dep', 900)], new Set(['out'])))
      .toEqual({ kind: 'confirming', confirmations: null, needed: 10 })
    expect(depositStatus(bal(10, 4, 1_100), [tx('out', null), tx('dep', 900)], new Set(['out'])))
      .toEqual({ kind: 'confirming', confirmations: null, needed: 10 })
  })

  it('until the ledger answers, no row can be told from the vault\'s own payment: no count', () => {
    expect(depositStatus(bal(10, 4, 1_003), [tx('a', 1_000)], null))
      .toEqual({ kind: 'confirming', confirmations: null, needed: 10 })
  })

  it('past the confirmations a deposit needs, the wait is not confirmations: no count', () => {
    expect(depositStatus(bal(10, 0, 1_100), [tx('dep', 900)], new Set()))
      .toEqual({ kind: 'confirming', confirmations: null, needed: 10 })
    expect(confirmationsOf(999, 1_000)).toBeNull()
  })

  it('a deposit at exactly 10 confirmations gives no count, and at 9 it does', () => {
    expect(depositStatus(bal(10, 4, 1_009), [tx('dep', 1_000)], new Set()))
      .toEqual({ kind: 'confirming', confirmations: null, needed: 10 })
    expect(depositStatus(bal(10, 4, 1_008), [tx('dep', 1_000)], new Set()))
      .toEqual({ kind: 'confirming', confirmations: 9, needed: 10 })
  })

  it('a history with no transactions but a balance with funds says nothing rather than "nothing arrived"', () => {
    expect(depositStatus(bal(5, 5), [], new Set())).toEqual({ kind: 'unknown' })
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
