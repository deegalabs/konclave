// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en as dictEn } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
vi.mock('./toast', () => ({ useToast: () => ({ ok() {}, warn() {}, err() {}, info() {} }) }))

// #310: the answer to "did it arrive, and can I use it?" sits above the QR, not under the history.

const readTransactions = vi.hoisted(() => vi.fn())
const readBalance = vi.hoisted(() => vi.fn())
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), getSelectedVault: () => 'v', readTransactions, readBalance,
  getVault: async () => ({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [], group_pubkey: 'v', orchard_address: 'u1' + 'q'.repeat(76) }),
  getLedger: async () => [],
}))

const { default: Receive } = await import('./screens/Receive')
const mount = () => render(<MemoryRouter><I18nProvider><Routes><Route element={<Outlet context={{ locked: false, unlockNonce: 0, live: true }} />}><Route path="/" element={<Receive />} /></Route></Routes></I18nProvider></MemoryRouter>)
const fill = (s: string, vars: Record<string, number>) => s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]))
const band = () => document.querySelector('.rcv-status')
// The band's hidden status is the only <p> live region on the screen (the copy notice is a <span>).
const live = () => document.querySelector('p.visually-hidden[role="status"]')
/** A sentence that must exist: a missing key would make `undefined` match an absent band. */
const say = (dict: Record<string, string>, k: string): string => { const v = dict[k]; if (v === undefined) throw new Error(`no key ${k}`); return v }

describe('Receive says how far a deposit has got, above the QR (#310)', () => {
  beforeEach(() => { readTransactions.mockReset(); readBalance.mockReset() })
  afterEach(() => { cleanup(); localStorage.clear() })

  for (const [lang, dict] of [['en', dictEn], ['pt-BR', ptBR]] as const) {
    it(`${lang}: confirming, with the count, before the QR`, async () => {
      localStorage.setItem('konclave.locale', lang)
      readTransactions.mockResolvedValue([{ txid: 'ab'.repeat(32), mined_height: 1_000 }])
      readBalance.mockResolvedValue({ configured: true, total_zat: 10, spendable_zat: 4, chain_tip_height: 1_002 })
      mount()
      await waitFor(() => expect(band()?.textContent).toBe(fill(say(dict, 'receive.statusConfirming'), { n: 3, of: 10 })))
      const qr = document.querySelector('.rcv-grid')!
      expect(band()!.compareDocumentPosition(qr) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      // The visible sentence changes with every block, so it is not a live region: a hidden one
      // announces only a change of state, without the count (#1333 review, point 3).
      expect(band()!.getAttribute('role')).toBeNull()
      await waitFor(() => expect(live()?.textContent).toBe(say(dict, 'receive.statusConfirmingUncounted')))
    })

    it(`${lang}: empty and ready each say their sentence`, async () => {
      localStorage.setItem('konclave.locale', lang)
      readBalance.mockResolvedValue({ configured: true, total_zat: 0, spendable_zat: 0, chain_tip_height: 1_000 })
      readTransactions.mockResolvedValue([])
      mount()
      await waitFor(() => expect(band()?.textContent).toBe(say(dict, 'receive.statusEmpty')))
      expect(live()?.textContent).toBe(say(dict, 'receive.statusEmpty'))
      cleanup()
      readBalance.mockResolvedValue({ configured: true, total_zat: 10, spendable_zat: 10, chain_tip_height: 1_000 })
      readTransactions.mockResolvedValue([{ txid: 'ef'.repeat(32), mined_height: 900 }])
      mount()
      await waitFor(() => expect(band()?.textContent).toBe(say(dict, 'receive.statusReady')))
    })
  }

  it('the live region is there, empty, before anything is read, so its first sentence is announced', async () => {
    localStorage.setItem('konclave.locale', 'en')
    readTransactions.mockReturnValue(new Promise(() => {}))
    readBalance.mockReturnValue(new Promise(() => {}))
    mount()
    await screen.findByText(dictEn['receive.historyTitle']!)
    expect(live()?.getAttribute('role')).toBe('status')
    expect(live()?.textContent).toBe('')
  })

  it('nothing read: no band', async () => {
    localStorage.setItem('konclave.locale', 'en')
    readTransactions.mockResolvedValue(null)
    readBalance.mockResolvedValue(null)
    mount()
    await screen.findByText(dictEn['receive.historyTitle']!)
    expect(band()).toBeNull()
  })
})
