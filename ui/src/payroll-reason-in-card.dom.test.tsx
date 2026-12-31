// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en as dict } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { SAPLING, U1 } from './test-addresses'
const en = (k: string): string => { const v = dict[k]; if (v === undefined) throw new Error(`no key ${k}`); return v }

/* #1214: the summary card with Send is sticky at the bottom of the view, and the reason Send was
 * closed rendered after it in the page, below the fold on a long sheet. An empty draft gave no
 * reason at all. The reason now sits inside the card, beside the button it describes. */

const readBalance = vi.hoisted(() => vi.fn())
const actingAs = vi.hoisted(() => vi.fn())
const createPayroll = vi.hoisted(() => vi.fn())
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  useFeeEstimate: () => ({ state: 'ready', estimate: () => 20_000 }),
}))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), actingAs, createPayroll,
  health: async () => true, getBeneficiaries: async () => [], getLedger: async () => [], getProposals: async () => [],
  getVault: async () => ({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [{ name: 'Alice' }, { name: 'Bob' }, { name: 'Carol' }], group_pubkey: 'v', orchard_address: 'u1' + 'q'.repeat(76) }),
  readBalance, IS_NET: true,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
vi.mock('./toast', () => ({ useToast: () => ({ ok: () => {}, err: () => {}, warn: () => {}, info: () => {} }) }))

const { default: NewPayroll } = await import('./screens/NewPayroll')
const { ACTING_KEYS } = await import('./api')

const ADDR = U1[0]
const submit = () => screen.getByRole('button', { name: en('payroll.submitBtn') }) as HTMLButtonElement
const card = () => document.querySelector('.payroll-foot')!
const reason = () => card().querySelector('#payroll-block')

async function line(address: string, value: string) {
  const to = (await screen.findAllByRole('combobox'))[0]!
  fireEvent.change(to, { target: { value: address } })
  fireEvent.mouseDown(document.body) // leaves the field, as a click elsewhere does (payroll-row.dom.test.tsx)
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
    actingAs.mockReset().mockResolvedValue({ ok: true, seat: 1, name: 'Alice' })
    createPayroll.mockReset().mockResolvedValue({ ok: false, error: 'stop here' })
    readBalance.mockResolvedValue({ configured: true, total_zat: 100_000_000, spendable_zat: 100_000_000, total_zec: '1', spendable_zec: '1' })
  })
  afterEach(() => { cleanup(); localStorage.clear() })

  it('an empty draft says to add a line', async () => {
    render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
    await screen.findAllByRole('combobox')
    await waitFor(() => expectReasonInCard(en('payroll.blockEmpty')))
  })

  it('a line flagged for its address says to fix it', async () => {
    render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
    await line(SAPLING, '0.01')
    // Flagged for its address, not for an empty one: typed text that is not an address stays a search.
    await waitFor(() => expect(document.querySelector('.plr-issue')?.textContent).toContain(en('payroll.cellSapling').split(' · ')[0]!))
    await waitFor(() => expectReasonInCard(en('payroll.errFixRows')))
  })

  it('a payroll over the balance says so', async () => {
    render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
    await line(ADDR, '5')
    await waitFor(() => expectReasonInCard(en('payroll.warnExceeds')))
  })

  for (const why of ['locked', 'list-unread', 'no-seat-name'] as const) {
    it(`with no proposer (${why}) the card says why, not only the top of the page`, async () => {
      actingAs.mockResolvedValue({ ok: false, why })
      render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
      await line(ADDR, '0.01')
      await waitFor(() => expectReasonInCard(en(ACTING_KEYS[why])))
    })
  }

  it('the wallet-busy region is mounted inside the card', async () => {
    render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
    await screen.findAllByRole('combobox')
    expect(card().querySelector('#payroll-busy[role="status"]')).not.toBeNull()
  })

  it('a failed submit says so inside the card', async () => {
    render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
    await line(ADDR, '0.01')
    await waitFor(() => expect(submit().disabled).toBe(false))
    fireEvent.click(submit())
    await waitFor(() => expect(createPayroll).toHaveBeenCalled())
    await waitFor(() => expect(card().querySelector('[role="alert"]')?.textContent).toBeTruthy())
  })

  it('the empty-draft reason is said in both languages', () => {
    expect(en('payroll.blockEmpty')).toBeTruthy()
    expect(ptBR['payroll.blockEmpty']).toBeTruthy()
    expect(ptBR['payroll.blockEmpty']).not.toBe(en('payroll.blockEmpty'))
  })

  it('the row is marked empty from the same rule its regions render by, stated once', () => {
    const src = readFileSync(resolve(__dirname, 'screens/NewPayroll.tsx'), 'utf8')
    expect(src).toMatch(/const hasWhy = walletBusy \|\| blockMsg \|\| error\b/)
    expect(src).toContain("className={'plf-whys' + (hasWhy ? '' : ' empty')}")
    expect(src.split('walletBusy || blockMsg || error').length - 1).toBe(1)
  })
})
