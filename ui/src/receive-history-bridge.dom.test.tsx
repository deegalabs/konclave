// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en as dict } from './i18n/en'
vi.mock('./toast', () => ({ useToast: () => ({ ok() {}, warn() {}, err() {}, info() {} }) }))
const en = (k: string): string => { const v = dict[k]; if (v === undefined) throw new Error(`no key ${k}`); return v }

// #310, first part: Receive drew the vault's history only on the browser path (`IS_NET`), although
// `readTransactions` reads it on both (#211). On the local path the list was read and never shown.

const TXID = 'ab'.repeat(32)
const readTransactions = vi.hoisted(() => vi.fn())
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), IS_NET: false, getSelectedVault: () => 'v', readTransactions,
  getVault: async () => ({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [], group_pubkey: 'v', orchard_address: 'u1' + 'q'.repeat(76) }),
  getLedger: async () => [],
}))

const { default: Receive } = await import('./screens/Receive')
const mount = () => render(<MemoryRouter><I18nProvider><Routes><Route element={<Outlet context={{ locked: false, unlockNonce: 0, live: true }} />}><Route path="/" element={<Receive />} /></Route></Routes></I18nProvider></MemoryRouter>)

describe('Receive shows the vault history on the local path too (#310)', () => {
  beforeEach(() => { localStorage.setItem('konclave.locale', 'en'); readTransactions.mockReset() })
  afterEach(() => { cleanup(); localStorage.clear() })

  it('a transaction the local wallet reports is listed, with its explorer link', async () => {
    readTransactions.mockResolvedValue([{ txid: TXID, mined_height: 3_500_000 }])
    mount()
    await screen.findByText(en('receive.historyTitle'))
    const link = await screen.findByRole('link', { name: new RegExp(en('receive.viewTx')) })
    expect(link.getAttribute('href')).toContain(TXID)
  })

  it('an empty history says so, as on the browser path', async () => {
    readTransactions.mockResolvedValue([])
    mount()
    await screen.findByText(en('receive.historyEmpty'))
  })
})
