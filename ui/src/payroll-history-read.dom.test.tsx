// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en as dict } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
const en = (k: string): string => { const v = dict[k]; if (v === undefined) throw new Error(`no key ${k}`); return v }

/* #1215: New payroll read the ledger with no error path. When the read failed, the previous payrolls
 * block was simply not drawn, and a vault with past payrolls looked like one with none. A failed
 * read is now said where the block would be, with a retry, and the rest of the screen still works. */

const getLedger = vi.hoisted(() => vi.fn())
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  useFeeEstimate: () => ({ state: 'ready', estimate: () => 20_000 }),
}))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), actingAs: async () => ({ ok: true, seat: 1, name: 'Alice' }),
  health: async () => true, getBeneficiaries: async () => [], getLedger, getProposals: async () => [],
  getVault: async () => ({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [{ name: 'Alice' }, { name: 'Bob' }, { name: 'Carol' }], group_pubkey: 'v', orchard_address: 'u1' + 'q'.repeat(76) }),
  readBalance: async () => ({ configured: true, total_zat: 100_000_000, spendable_zat: 100_000_000, total_zec: '1', spendable_zec: '1' }), IS_NET: true,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
vi.mock('./toast', () => ({ useToast: () => ({ ok: () => {}, err: () => {}, warn: () => {}, info: () => {} }) }))

const { default: NewPayroll } = await import('./screens/NewPayroll')

const past = { id: 'f1', vault_id: 'v', kind: 'payroll', state: 'sent', proposer: 'Alice', memo: 'March payroll', is_public: false,
  approvals: ['Alice', 'Bob'], refusals: [], approvals_count: 2, value_zat: 50_000_000, value_zec: '0.5', created_at: 1_760_000_000 }
const mount = () => render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
const failedLine = () => screen.queryByText(en('payroll.pastFailed'))
const retry = () => screen.queryByRole('button', { name: en('read.retry') })

describe('New payroll says when the previous payrolls could not be read (#1215)', () => {
  beforeEach(() => { localStorage.clear(); localStorage.setItem('konclave.locale', 'en'); getLedger.mockReset() })
  afterEach(() => { cleanup(); localStorage.clear() })

  for (const [how, fail] of [['rejects', () => getLedger.mockRejectedValueOnce(new Error('offline'))], ['answers nothing', () => getLedger.mockResolvedValueOnce(null)]] as const) {
    it(`a ledger read that ${how}: the line and its retry show, the rest of the screen works, and the retry reads again`, async () => {
      fail()
      getLedger.mockResolvedValue([past])
      mount()
      await waitFor(() => expect(failedLine()).not.toBeNull())
      expect(retry()).not.toBeNull()
      expect(document.querySelector('.ctx')?.textContent).toContain('Caixa')
      // The rest of the screen still works: a line can be added.
      const before = (await screen.findAllByRole('combobox')).length
      fireEvent.click(screen.getByRole('button', { name: en('payroll.addRow') }))
      expect(screen.getAllByRole('combobox').length).toBe(before + 1)
      fireEvent.click(retry()!)
      await screen.findByText(en('payroll.pastPayrolls'))
      expect(failedLine()).toBeNull()
    })
  }

  it('an empty ledger: no block and no error line', async () => {
    getLedger.mockResolvedValue([])
    mount()
    await screen.findAllByRole('combobox')
    await waitFor(() => expect(getLedger).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 50))
    expect(failedLine()).toBeNull()
    expect(screen.queryByText(en('payroll.pastPayrolls'))).toBeNull()
  })

  it('the line is said in both languages', () => {
    expect(ptBR['payroll.pastFailed']).toBeTruthy()
    expect(ptBR['payroll.pastFailed']).not.toBe(en('payroll.pastFailed'))
  })
})
