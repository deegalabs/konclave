// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { U1 } from './test-addresses'

/* #1213: two sentences on New payroll's summary card lost the words they were written beside. With
 * an empty draft the card read "0 in a single transaction, approved once", and the approval line
 * ended at "Sending already counts as dan's". Each is now one whole sentence, in both languages. */

const getVault = vi.hoisted(() => vi.fn())
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  useFeeEstimate: () => ({ state: 'ready', estimate: () => 20_000 }),
}))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), actingAs: async () => ({ ok: true, seat: 1, name: 'Alice' }),
  health: async () => true, getBeneficiaries: async () => [], getLedger: async () => [], getProposals: async () => [], getVault,
  readBalance: async () => ({ configured: true, total_zat: 100_000_000, spendable_zat: 100_000_000, total_zec: '1', spendable_zec: '1' }), IS_NET: true,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
vi.mock('./toast', () => ({ useToast: () => ({ ok: () => {}, err: () => {}, warn: () => {}, info: () => {} }) }))

const { default: NewPayroll } = await import('./screens/NewPayroll')

const ADDR = U1[9]
const plain = (s: string) => s.replace(/\*\*/g, '')
const sub = () => document.querySelector('.plf-sub')!.textContent
const note = () => document.querySelector('.plf-note')?.textContent

async function lines(dict: Record<string, string>, n: number) {
  for (let i = 1; i < n; i++) fireEvent.click(screen.getByRole('button', { name: dict['payroll.addRow']! }))
  const tos = await screen.findAllByRole('combobox')
  const values = screen.getAllByLabelText(dict['payroll.colValue']!)
  for (let i = 0; i < n; i++) {
    fireEvent.change(tos[i]!, { target: { value: ADDR } })
    fireEvent.change(values[i]!, { target: { value: '0.01' } })
  }
}

for (const [locale, dict] of [['en', en], ['pt-BR', ptBR]] as const) {
  describe(`the payroll card reads whole sentences (${locale}, #1213)`, () => {
    beforeEach(() => {
      localStorage.clear()
      localStorage.setItem('konclave.locale', locale)
      getVault.mockResolvedValue({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [{ name: 'Alice' }, { name: 'Bob' }, { name: 'Carol' }], group_pubkey: 'v', orchard_address: ADDR })
    })
    afterEach(() => { cleanup(); localStorage.clear() })

    for (const n of [0, 1, 3]) {
      it(`${n} line(s): the count sits inside its sentence, with its noun`, async () => {
        render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
        await screen.findAllByRole('combobox')
        await lines(dict, n)
        const want = plain(n === 1 ? dict['payroll.pvPaymentsOne']! : dict['payroll.pvPaymentsMany']!.replace('{n}', String(n)))
        await waitFor(() => expect(sub()).toBe(want))
      })
    }

    it('the approval line ends with the approval, as on the payment screen', async () => {
      render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
      await waitFor(() => expect(note()).toBe(plain(dict['payroll.pvApprovalValue']!.replace('{proposer}', 'Alice'))))
      expect(note()).toMatch(locale === 'en' ? /’s approval$/ : /aprovação de Alice$/)
    })
  })
}
