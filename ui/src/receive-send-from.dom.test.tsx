// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en as dictEn } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { SEND_FROM_CHECKED, checkedOn } from './docs/send-from'
vi.mock('./toast', () => ({ useToast: () => ({ ok() {}, warn() {}, err() {}, info() {} }) }))

// #310 part 3: under the address, Receive says what to do when the money comes from an exchange,
// and links to the dated list of wallets that send to the vault.

vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), getSelectedVault: () => 'v',
  readTransactions: async () => [], readBalance: async () => null,
  getVault: async () => ({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [], group_pubkey: 'v', orchard_address: 'u1' + 'q'.repeat(76) }),
  getLedger: async () => [],
}))

const { default: Receive } = await import('./screens/Receive')
const mount = () => render(<MemoryRouter><I18nProvider><Routes><Route element={<Outlet context={{ locked: false, unlockNonce: 0, live: true }} />}><Route path="/" element={<Receive />} /></Route></Routes></I18nProvider></MemoryRouter>)
const say = (dict: Record<string, string>, k: string): string => { const v = dict[k]; if (v === undefined) throw new Error(`no key ${k}`); return v }

describe('Receive says where you can send from (#310)', () => {
  afterEach(() => { cleanup(); localStorage.clear() })

  for (const [lang, dict] of [['en', dictEn], ['pt-BR', ptBR]] as const) {
    it(`${lang}: the exchange fallback and the dated link`, async () => {
      localStorage.setItem('konclave.locale', lang)
      mount()
      await screen.findByText(say(dict, 'receive.fromTitle'))
      expect(screen.getByText(say(dict, 'receive.fromFallback'))).toBeTruthy()
      const link = screen.getByRole('link', { name: say(dict, 'receive.fromLink').replace('{date}', checkedOn(SEND_FROM_CHECKED, lang)) })
      expect(link.getAttribute('href')).toBe('/docs/send-from')
    })
  }
})
