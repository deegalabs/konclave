// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en as dict } from './i18n/en'
import { ptBR as pt } from './i18n/pt-BR'
import { PAYROLL_TITLE_MAX, payrollName } from './proposal-name'
import { U1 } from './test-addresses'
const en = (k: string): string => dict[k] ?? k

/* #1212: the summary card showed "Payroll · {period}" while the save built "Payroll · {period} ·
 * {description}", so the card a member checks before sending did not show the name the co-signers
 * and the ledger get. And the 120-character bound was checked only after Send was pressed. */

describe('payrollName builds the one name the card shows and the save sends', () => {
  it('period only, description only, both, and neither', () => {
    expect(payrollName('Payroll', 'April 2026', '')).toBe('Payroll · April 2026')
    expect(payrollName('Payroll', '', 'Bonus')).toBe('Bonus')
    expect(payrollName('Payroll', ' April 2026 ', ' Bonus ')).toBe('Payroll · April 2026 · Bonus')
    expect(payrollName('Payroll', '  ', '')).toBeUndefined()
  })
})

const getBeneficiaries = vi.hoisted(() => vi.fn())
const getLedger = vi.hoisted(() => vi.fn())
const getVault = vi.hoisted(() => vi.fn())
const getProposals = vi.hoisted(() => vi.fn())
const readBalance = vi.hoisted(() => vi.fn())
const createPayroll = vi.hoisted(() => vi.fn())
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  useFeeEstimate: () => ({ state: 'ready', estimate: () => 20_000 }),
}))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), actingAs: async () => ({ ok: true, seat: 1, name: 'Alice' }),
  health: async () => true, getBeneficiaries, getLedger, getVault, getProposals, readBalance, createPayroll, IS_NET: true,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
vi.mock('./toast', () => ({ useToast: () => ({ ok: () => {}, err: () => {}, warn: () => {}, info: () => {} }) }))

const { default: NewPayroll } = await import('./screens/NewPayroll')

const ADDR = U1[9]
const mount = () => render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
const submit = () => screen.getByRole('button', { name: en('payroll.submitBtn') }) as HTMLButtonElement
const cardTitle = () => document.querySelector('.plf-title')!.textContent
const fill = async (period: string, description: string) => {
  const to = (await screen.findAllByRole('combobox'))[0]!
  fireEvent.change(to, { target: { value: ADDR } })
  fireEvent.change(screen.getAllByLabelText(en('payroll.colValue'))[0]!, { target: { value: '0.01' } })
  fireEvent.change(screen.getByPlaceholderText(en('payroll.competencePlaceholder')), { target: { value: period } })
  fireEvent.change(screen.getByPlaceholderText(en('payroll.descriptionPlaceholder')), { target: { value: description } })
}

describe('New payroll: the card shows the name that is saved (#1212)', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('konclave.locale', 'en')
    getBeneficiaries.mockResolvedValue([])
    getLedger.mockResolvedValue([])
    getProposals.mockResolvedValue([])
    getVault.mockResolvedValue({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [{ name: 'Alice' }, { name: 'Bob' }, { name: 'Carol' }], group_pubkey: 'v', orchard_address: ADDR })
    readBalance.mockResolvedValue({ configured: true, total_zat: 100_000_000, spendable_zat: 100_000_000, total_zec: '1', spendable_zec: '1' })
    createPayroll.mockReset().mockResolvedValue({ ok: false, error: 'stop here' })
  })
  afterEach(() => { cleanup(); localStorage.clear() })

  for (const [period, description] of [['April 2026', ''], ['', 'Bonus'], ['April 2026', 'Bonus']] as const) {
    it(`period "${period}", description "${description}": the card and the save carry one string`, async () => {
      mount()
      await fill(period, description)
      await waitFor(() => expect(submit().disabled).toBe(false))
      const shown = cardTitle()
      fireEvent.click(submit())
      await waitFor(() => expect(createPayroll).toHaveBeenCalled())
      expect(createPayroll.mock.calls[0]![3]).toBe(shown)
      expect(shown).toBe(payrollName(en('payroll.docPrefix'), period, description))
    })
  }

  it('a name over the bound is said as it is typed, closes Send, and describes the button', async () => {
    mount()
    await fill('p'.repeat(100), 'd'.repeat(30))
    const msg = en('payroll.errTitleTooLong').replace('{max}', String(PAYROLL_TITLE_MAX))
    await waitFor(() => expect(submit().disabled).toBe(true))
    expect(document.getElementById('payroll-block')!.textContent).toContain(msg)
    expect(submit().getAttribute('aria-describedby')).toContain('payroll-block')
    expect(createPayroll).not.toHaveBeenCalled()
  })

  it('a refused character is said as it is typed, closes Send, and describes the button', async () => {
    mount()
    await fill('April 2026', 'Bonus‮')
    await waitFor(() => expect(submit().disabled).toBe(true))
    expect(document.getElementById('payroll-block')!.textContent).toContain(en('payroll.errTitleChars'))
    expect(submit().getAttribute('aria-describedby')).toContain('payroll-block')
    expect(createPayroll).not.toHaveBeenCalled()
  })

  it('with no period and no description the card says what the desk and the ledger say', async () => {
    localStorage.setItem('konclave.locale', 'pt-BR')
    mount()
    await screen.findAllByRole('combobox')
    // pt-BR is where the two words differ: "Folha" (payroll.docPrefix) against "Folha de pagamento"
    // (kind.payroll), which is what `proposalName` gives a payroll with no name.
    expect(cardTitle()).toBe(pt['kind.payroll'])
  })
})
