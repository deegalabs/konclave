// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { U1 } from './test-addresses'
import { mockFeeEstimate } from './fee-estimate-mock'

// #1016. `shortfall.test.ts` pins the sentence; this mounts the two screens that propose, over the real
// client and a stubbed fetch, so a screen that drops the figures on the way to the member fails here.
const VAULT = 'a'.repeat(64)
localStorage.setItem('konclave.coord.mode', 'custom')
localStorage.setItem('konclave.coord.url', 'https://coordinator.invalid')
localStorage.setItem('konclave.selectedVault', VAULT)
const h = vi.hoisted(() => ({ posts: 0, toasts: [] as string[], raw: false }))
const REFUSAL = { error: 'insufficient funds', available_zat: 49_000, required_zat: 50_000, short_zat: 1_000, fee: 'highest_rate', detail: 'x' }
const RAW = { error: 'konclave-signer exited with 1: InsufficientFunds { available: Zatoshis(49000), required: Zatoshis(50000) }' }
vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
  if (init?.method === 'POST') h.posts += 1
  return String(url).includes('/api/vault/members')
    ? new Response(JSON.stringify({ members: ['alice', 'bob'] }), { status: 200 })
    : new Response(JSON.stringify(h.raw ? RAW : REFUSAL), { status: h.raw ? 502 : 422 })
})
vi.mock('./fee-estimate', async (orig) => ({ ...(await orig<typeof import('./fee-estimate')>()), useFeeEstimate: () => ({ state: 'ready', estimate: (d: number) => mockFeeEstimate(d) }) }))
const V = { id: VAULT, name: 'Caixa', threshold: 2, total: 2, members: 2, member_list: [{ name: 'alice' }, { name: 'bob' }], group_pubkey: VAULT, orchard_address: U1[9] }
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), // createProposal, createPayroll and humanError stay real
  health: async () => true, getVault: async () => V, getBeneficiaries: async () => [], getProposals: async () => [], getLedger: async () => [],
}))
vi.mock('./useVaultBalance', async (orig) => ({ ...(await orig<typeof import('./useVaultBalance')>()), useVaultBalance: () => ({ bal: { configured: true, total_zat: 49_000, spendable_zat: 49_000 }, busy: false }) }))
vi.mock('./toast', () => ({ useToast: () => ({ ok: () => {}, err: (m: string) => h.toasts.push(m), warn: () => {}, info: () => {} }) }))

const { unlockSeatForTest } = await import('./acting-test-support')
const { I18nProvider } = await import('./i18n')
const { RevealProvider } = await import('./reveal')
const { default: NewPayment } = await import('./screens/NewPayment')
const { default: NewPayroll } = await import('./screens/NewPayroll')

beforeEach(() => { unlockSeatForTest(VAULT, 1); h.posts = 0; h.toasts = [] })
afterEach(() => cleanup())

for (const [locale, d] of [['en', en], ['pt-BR', ptBR]] as const)
  for (const [kind, raw] of [['payment', false], ['payroll', false], ['payment', true], ['payroll', true]] as const)
    it(`a refused ${kind} shows both figures on the screen, and none in the toast (${locale}${raw ? ', raw engine error' : ''})`, async () => {
      h.raw = raw
      localStorage.setItem('konclave.locale', locale)
      const pay = kind === 'payment'
      render(<MemoryRouter><I18nProvider><RevealProvider initial>{pay ? <NewPayment /> : <NewPayroll />}</RevealProvider></I18nProvider></MemoryRouter>)
      fireEvent.change((await screen.findAllByRole('combobox'))[0]!, { target: { value: U1[1] } })
      if (pay) fireEvent.click(screen.getByRole('option'))
      else fireEvent.mouseDown(document.body)
      const amount = pay ? screen.getByPlaceholderText('0.00') : screen.getAllByLabelText(d['payroll.colValue']!)[0]!
      fireEvent.change(amount, { target: { value: '0.0003' } })
      const button = screen.getByRole<HTMLButtonElement>('button', { name: d[pay ? 'payment.proposeBtn' : 'payroll.submitBtn'] })
      await waitFor(() => expect(button.disabled).toBe(false))
      fireEvent.click(button)
      const want = `${d[raw ? 'error.insufficientExact' : 'error.insufficientReserve']!} ${d['error.shortfallAtPropose']!}`.replace('{have}', '0.00049').replace('{need}', '0.0005')
      await waitFor(() => expect(screen.getAllByRole('alert').map((e) => e.textContent)).toContain(want))
      expect(h.toasts).toEqual([d['toast.proposeShort']])
      expect(h.posts).toBe(1)
    })

// KNOWN GAP (changelog.d/known-limits/hide-amounts-not-on-propose-screens.md): "Hide amounts" does not
// cover the two screens that propose. #323 left the figures open there on purpose, so a member can see
// what there is to spend; the gap is that the mode does not say so. This records what the screens show
// today. When they are veiled it must FAIL, and be rewritten with that entry updated. If the screens
// are made to say so instead, this stays green: update the entry by hand.
for (const kind of ['payment', 'payroll'] as const)
  it(`KNOWN GAP, to be fixed: New ${kind} still shows the vault's figures while amounts are hidden`, async () => {
    h.raw = false
    localStorage.setItem('konclave.locale', 'en')
    const pay = kind === 'payment'
    const { container } = render(<MemoryRouter><I18nProvider><RevealProvider initial={false}>{pay ? <NewPayment /> : <NewPayroll />}</RevealProvider></I18nProvider></MemoryRouter>)
    const text = (sel: string) => [...container.querySelectorAll(sel)].map((e) => e.textContent)
    const picker = (await screen.findAllByRole('combobox'))[0]!
    // Before anything is typed, the vault's figure is already there.
    for (const sel of pay ? ['.ctx', '.payamt-avail'] : ['.plf-v']) expect(text(sel).join()).toContain('0.00049')
    fireEvent.change(picker, { target: { value: U1[1] } })
    if (pay) fireEvent.click(screen.getByRole('option'))
    else fireEvent.mouseDown(document.body)
    fireEvent.change(pay ? screen.getByPlaceholderText('0.00') : screen.getAllByLabelText(en['payroll.colValue']!)[0]!, { target: { value: '0.0003' } })
    const button = screen.getByRole<HTMLButtonElement>('button', { name: en[pay ? 'payment.proposeBtn' : 'payroll.submitBtn'] })
    await waitFor(() => expect(button.disabled).toBe(false))
    // Before anything is refused: the balance itself, and the figures that add up to it.
    if (pay) for (const [sel, figure] of [['.ctx', '0.00049'], ['.payamt-avail', '0.00049'], ['.pv-row', '0.00009']] as const) expect(text(sel).join()).toContain(figure)
    else expect(text('.plf-v')).toEqual(['0.0003 ZEC', '+ 0.0001 ZEC', '0.00009 ZEC'])
    fireEvent.click(button)
    await waitFor(() => expect(screen.getAllByRole('alert').map((e) => e.textContent).join()).toContain('0.00049'))
  })
