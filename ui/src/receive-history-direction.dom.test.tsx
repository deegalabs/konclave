// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en as dictEn } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
vi.mock('./toast', () => ({ useToast: () => ({ ok() {}, warn() {}, err() {}, info() {} }) }))

// The history said "received" for every transaction the ledger did not name, and for every one of
// them until the ledger answered. A payment that went out and was not recorded read as money coming
// in, on the list the app sends a member to before they send again.

const readTransactions = vi.hoisted(() => vi.fn())
const readBalance = vi.hoisted(() => vi.fn())
const getVault = vi.hoisted(() => vi.fn())
const getLedger = vi.hoisted(() => vi.fn())
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), getSelectedVault: () => 'v', readTransactions, readBalance, getVault, getLedger,
}))
const VAULT = { id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [], group_pubkey: 'v', orchard_address: 'u1' + 'q'.repeat(76) }
const OWN = 'aa'.repeat(32)
const OTHER = 'bb'.repeat(32)

const { default: Receive } = await import('./screens/Receive')
const mount = () => render(<MemoryRouter><I18nProvider><Routes><Route element={<Outlet context={{ locked: false, unlockNonce: 0, live: true }} />}><Route path="/" element={<Receive />} /></Route></Routes></I18nProvider></MemoryRouter>)
/** The direction each row shows, in the order of the list. */
const labels = () => [...document.querySelectorAll('.rcv-hist-row')].map((r) => r.querySelector('.rcv-hist-dir')?.textContent)
const note = () => document.querySelector('.rcv-hist-unknown')?.textContent
const say = (dict: Record<string, string>, k: string): string => { const v = dict[k]; if (v === undefined) throw new Error(`no key ${k}`); return v }

describe('the history says which way a transaction went only when something proves it', () => {
  beforeEach(() => {
    getVault.mockReset(); getVault.mockResolvedValue(VAULT)
    getLedger.mockReset()
    readBalance.mockReset(); readBalance.mockResolvedValue({ configured: true, total_zat: 10, spendable_zat: 10, chain_tip_height: 1_002 })
    readTransactions.mockReset()
    readTransactions.mockResolvedValue([{ txid: OWN, mined_height: 1_001 }, { txid: OTHER, mined_height: 1_000 }])
  })
  afterEach(() => { cleanup(); localStorage.clear() })

  for (const [lang, dict, received] of [['en', dictEn, /received/i], ['pt-BR', ptBR, /recebid/i]] as const) {
    it(`${lang}: a transaction the ledger does not hold is not labelled received`, async () => {
      localStorage.setItem('konclave.locale', lang)
      getLedger.mockResolvedValue([{ txid: OWN }, { txid: null }])
      mount()
      await waitFor(() => expect(labels()[0]).toBe(say(dict, 'receive.txSent')))
      expect(labels()[1]).not.toMatch(received)
      expect(labels()[1]).toBe(say(dict, 'receive.txUnknown'))
      expect(note()).toBe(say(dict, 'receive.txUnknownNote'))
    })

    it(`${lang}: until the ledger answers, no row is labelled received or sent`, async () => {
      localStorage.setItem('konclave.locale', lang)
      let answer!: (v: unknown) => void
      getLedger.mockReturnValue(new Promise((r) => { answer = r }))
      mount()
      await waitFor(() => expect(labels()).toHaveLength(2))
      for (const l of labels()) {
        expect(l).not.toMatch(received)
        expect(l).toBe(say(dict, 'receive.txUnknown'))
      }
      await act(async () => { answer([{ txid: OWN }]) })
      expect(labels()).toEqual([say(dict, 'receive.txSent'), say(dict, 'receive.txUnknown')])
    })
  }

  it('a ledger that could not be read leaves every row unknown', async () => {
    localStorage.setItem('konclave.locale', 'en')
    getLedger.mockResolvedValue(null)
    mount()
    await waitFor(() => expect(labels()).toEqual([say(dictEn, 'receive.txUnknown'), say(dictEn, 'receive.txUnknown')]))
    // The line explains the label here too, and does not call a payment unrecorded: its record may
    // only be unread. It stands above the list, so a long list does not push it off the screen.
    expect(note()).toBe(say(dictEn, 'receive.txUnknownNote'))
    for (const d of [dictEn, ptBR]) expect(say(d, 'receive.txUnknownNote')).not.toMatch(/recorded|registrad/i)
    const list = document.querySelector('.rcv-hist-list')!
    expect(document.querySelector('.rcv-hist-unknown')!.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('when every row is known to be sent, nothing explains a label that is not there', async () => {
    localStorage.setItem('konclave.locale', 'en')
    getLedger.mockResolvedValue([{ txid: OWN }, { txid: OTHER }])
    mount()
    await waitFor(() => expect(labels()).toEqual([say(dictEn, 'receive.txSent'), say(dictEn, 'receive.txSent')]))
    expect(note()).toBeUndefined()
  })

  it('an unknown row does not wear the look of money that came in', async () => {
    localStorage.setItem('konclave.locale', 'en')
    getLedger.mockResolvedValue([{ txid: OWN }])
    mount()
    await waitFor(() => expect(labels()[0]).toBe(say(dictEn, 'receive.txSent')))
    const looks = [...document.querySelectorAll('.rcv-hist-dir')].map((e) => e.className)
    expect(looks).toEqual(['rcv-hist-dir out', 'rcv-hist-dir unknown'])
  })

  it.each([['no transactions', []], ['no answer', null]])('with %s there is no row, so no line explains a label', async (_, txs) => {
    localStorage.setItem('konclave.locale', 'en')
    readTransactions.mockResolvedValue(txs)
    getLedger.mockResolvedValue([])
    mount()
    await waitFor(() => expect(document.body.textContent).toContain(say(dictEn, txs ? 'receive.historyEmpty' : 'receive.historyUnreadable')))
    expect(labels()).toEqual([])
    expect(note()).toBeUndefined()
  })
})

describe('the history reads the ledger again as time passes', () => {
  const flush = (ms = 50) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const SENT = say(dictEn, 'receive.txSent'), UNKNOWN = say(dictEn, 'receive.txUnknown')
  const band = () => document.querySelector('.rcv-status')?.textContent
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.setItem('konclave.locale', 'en')
    getVault.mockReset(); getVault.mockResolvedValue(VAULT)
    getLedger.mockReset()
    readBalance.mockReset(); readBalance.mockResolvedValue({ configured: true, total_zat: 10, spendable_zat: 4, chain_tip_height: 1_002 })
    readTransactions.mockReset()
    readTransactions.mockResolvedValue([{ txid: OWN, mined_height: 1_001 }, { txid: OTHER, mined_height: 1_000 }])
  })
  afterEach(() => { cleanup(); vi.useRealTimers(); localStorage.clear() })

  it('a ledger that could not be read is not an empty one: the band gives no count', async () => {
    getLedger.mockResolvedValue(null)
    mount(); await flush()
    expect(labels()).toEqual([UNKNOWN, UNKNOWN])
    expect(band()).toBeTruthy()
    expect(band()).not.toMatch(/\d/)
  })

  it('pair: a ledger that answered without the newest transaction leaves the count on the band', async () => {
    getLedger.mockResolvedValue([])
    mount(); await flush()
    expect(band()).toMatch(/2.*10/)
  })

  it('a payment recorded later reads sent, and a failed read after that does not undo it', async () => {
    getLedger.mockResolvedValueOnce([]).mockResolvedValueOnce([{ txid: OWN }]).mockResolvedValue(null)
    mount(); await flush()
    expect(labels()).toEqual([UNKNOWN, UNKNOWN])
    await flush(15_100)
    expect(labels()).toEqual([SENT, UNKNOWN])
    await flush(15_100)
    expect(getLedger.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(labels()).toEqual([SENT, UNKNOWN])
  })
})
