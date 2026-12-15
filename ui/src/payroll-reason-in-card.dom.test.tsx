// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en as dict } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
const en = (k: string): string => { const v = dict[k]; if (v === undefined) throw new Error(`no key ${k}`); return v }

/* #1214: the summary card with Send is sticky at the bottom of the view, and the reason Send was
 * closed rendered after it in the page, below the fold on a long sheet. An empty draft gave no
 * reason at all. The reason now sits inside the card, beside the button it describes. */

const readBalance = vi.hoisted(() => vi.fn())
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  useFeeEstimate: () => ({ state: 'ready', estimate: () => 20_000 }),
}))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), actingAs: async () => ({ ok: true, seat: 1, name: 'Alice' }),
  health: async () => true, getBeneficiaries: async () => [], getLedger: async () => [], getProposals: async () => [],
  getVault: async () => ({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [{ name: 'Alice' }, { name: 'Bob' }, { name: 'Carol' }], group_pubkey: 'v', orchard_address: 'u1' + 'q'.repeat(76) }),
  readBalance, IS_NET: true,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
vi.mock('./toast', () => ({ useToast: () => ({ ok: () => {}, err: () => {}, warn: () => {}, info: () => {} }) }))

const { default: NewPayroll } = await import('./screens/NewPayroll')

const ADDR = 'u1' + 'p'.repeat(76)
const submit = () => screen.getByRole('button', { name: en('payroll.submitBtn') }) as HTMLButtonElement
const card = () => document.querySelector('.payroll-foot')!
const reason = () => card().querySelector('#payroll-block')

async function line(address: string, value: string) {
  const to = (await screen.findAllByRole('combobox'))[0]!
  fireEvent.change(to, { target: { value: address } })
  fireEvent.blur(to)
  fireEvent.change(screen.getAllByLabelText(en('payroll.colValue'))[0]!, { target: { value } })
}

function expectReasonInCard(text: string) {
  expect(reason(), 'the reason region is inside the card').not.toBeNull()
  expect(reason()!.textContent).toBe(text)
  expect(submit().disabled).toBe(true)
  expect(submit().getAttribute('aria-describedby')?.split(' ')).toContain('payroll-block')
}

describe('the reason Send is closed sits inside the card, beside the button (#1214)', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('konclave.locale', 'en')
    readBalance.mockResolvedValue({ configured: true, total_zat: 100_000_000, spendable_zat: 100_000_000, total_zec: '1', spendable_zec: '1' })
  })
  afterEach(() => { cleanup(); localStorage.clear() })

  it('an empty draft says to add a line', async () => {
    render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
    await screen.findAllByRole('combobox')
    await waitFor(() => expectReasonInCard(en('payroll.blockEmpty')))
  })

  it('a flagged line says to fix it', async () => {
    render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
    await line('not-an-address', '0.01')
    await waitFor(() => expectReasonInCard(en('payroll.errFixRows')))
  })

  it('a payroll over the balance says so', async () => {
    render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
    await line(ADDR, '5')
    await waitFor(() => expectReasonInCard(en('payroll.warnExceeds')))
  })

  it('the empty-draft reason is said in both languages', () => {
    expect(en('payroll.blockEmpty')).toBeTruthy()
    expect(ptBR['payroll.blockEmpty']).toBeTruthy()
    expect(ptBR['payroll.blockEmpty']).not.toBe(en('payroll.blockEmpty'))
  })
})
