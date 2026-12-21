// @vitest-environment jsdom
// The bridge has the browser's IndexedDB: an empty vault list, not a broken one.
import 'fake-indexeddb/auto'
// #1053: a payroll line whose address expired is named by the row the member sees and by its label.
// The coordinator counts the lines it was sent, the screen numbers every row, blank ones included.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en as dict } from './i18n/en'
import { mockFeeEstimate } from './fee-estimate-mock'
import { U1 } from './test-addresses'

const createPayroll = vi.hoisted(() => vi.fn())
const health = vi.hoisted(() => vi.fn())
const getBeneficiaries = vi.hoisted(() => vi.fn())
const getLedger = vi.hoisted(() => vi.fn())
const getVault = vi.hoisted(() => vi.fn())
const readBalance = vi.hoisted(() => vi.fn())
const addBeneficiary = vi.hoisted(() => vi.fn())
const previewPayroll = vi.hoisted(() => vi.fn())
const getProposals = vi.hoisted(() => vi.fn())
const getProposalDetail = vi.hoisted(() => vi.fn())
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  // The real estimate needs the wasm, which jsdom does not load; this is the rule's figure (fee-estimate.test.ts).
  useFeeEstimate: () => ({ state: 'ready', estimate: (d: number) => mockFeeEstimate(d) }),
}))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), actingAs: async () => ({ ok: true, seat: 0, name: 'Alice' }), createPayroll, health, getBeneficiaries, getLedger, getVault, readBalance, addBeneficiary, previewPayroll,
  getProposals, getProposalDetail, IS_NET: false,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
vi.mock('./toast', () => ({ useToast: () => ({ ok: () => {}, err: () => {}, warn: () => {}, info: () => {} }) }))

const { default: NewPayroll } = await import('./screens/NewPayroll')
const { setSelectedVault } = await import('./api')

const C = U1[2]
const SAVED = U1[10]

const mount = async () => {
  // A seeded draft is restored asynchronously (through the vault's own storage): wait for its rows.
  let seeded = 0
  try { seeded = (JSON.parse(localStorage.getItem(DRAFT) ?? 'null')?.rows ?? []).length } catch { /* none */ }
  const r = render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
  await screen.findByRole('button', { name: dict['payroll.addRow'] })
  if (seeded > 0) await waitFor(() => expect(r.container.querySelectorAll('.plr-line').length).toBe(seeded))
  return r
}
const lines = (c: HTMLElement) => Array.from(c.querySelectorAll<HTMLElement>('.plr-line'))
const typeAddr = (c: HTMLElement, i: number, v: string) => {
  const input = lines(c)[i]!.querySelector<HTMLInputElement>('input.rcb-input')!
  fireEvent.change(input, { target: { value: v } })
  fireEvent.mouseDown(document.body) // leaves the field, closes the dropdown, as a click elsewhere does
}
const setVal = (c: HTMLElement, i: number, v: string) => fireEvent.change(lines(c)[i]!.querySelector('input.plr-val')!, { target: { value: v } })

describe('payroll: an expired address is named by its row on screen and its label (#1053)', () => {
  beforeEach(() => {
    localStorage.setItem('konclave.locale', 'en')
    setSelectedVault('v')
    getProposals.mockResolvedValue([])
    health.mockResolvedValue(true)
    getBeneficiaries.mockResolvedValue([{ id: 'b1', name: 'Alice', address: SAVED, memo: '' }])
    getLedger.mockResolvedValue([])
    getVault.mockResolvedValue({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [{ name: 'Alice' }], group_pubkey: 'v', orchard_address: 'u1x' })
    readBalance.mockResolvedValue({ configured: true, spendable_zat: 500000000, total_zat: 500000000 })
    // The coordinator refuses the second line it was sent.
    createPayroll.mockReset().mockResolvedValue({ ok: false, error: 'destination_expired', detail: 'the address on line 2 has expired', expired: { expiry: 'expired', line: 2 } })
  })
  afterEach(async () => { cleanup(); await new Promise((r) => setTimeout(r, 80)); localStorage.clear() })

  it('rows C, blank, Alice: the refusal of sent line 2 names row 3 and Alice', async () => {
    const { container: c } = await mount()
    typeAddr(c, 0, C)
    setVal(c, 0, '0.1')
    fireEvent.click(screen.getByRole('button', { name: dict['payroll.addRow'] }))
    fireEvent.click(screen.getByRole('button', { name: dict['payroll.addRow'] }))
    typeAddr(c, 2, SAVED)
    setVal(c, 2, '0.1')
    const b = screen.getByRole<HTMLButtonElement>('button', { name: dict['payroll.submitBtn'] })
    await waitFor(() => expect(b.disabled).toBe(false))
    fireEvent.click(b)
    await waitFor(() => expect(createPayroll).toHaveBeenCalled())
    expect((createPayroll.mock.calls[0]![2] as { address: string }[]).map((l) => l.address)).toEqual([C, SAVED])
    const want = dict['error.destinationExpiredLineNamed']!.replace('{n}', '3').replaceAll('{label}', 'Alice')
    expect((await screen.findByRole('alert')).textContent).toBe(want)
  })
})
