// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { en as dict } from './i18n/en'
import { TEX, TU_ORCHARD, TU_P2PKH_ONLY, TU_PQ_AND_P2PKH, UTEST, ZU_ORCHARD, ZU_PQ_ONLY } from './test-addresses'
const en = (k: string): string => dict[k] ?? k

// One address rule (#1187, #1189, #1292). The payment field and the payroll line read the seal's
// verdict and name each case: a valid address the vault cannot pay is never called invalid. On the
// web path, as a browser with a coordinator is, because there a transparent destination is refused.
localStorage.setItem('konclave.coord.mode', 'custom')
localStorage.setItem('konclave.coord.url', 'https://coordinator.invalid')
localStorage.setItem('konclave.locale', 'en')

vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  health: async () => true,
  getVault: async () => ({ id: 'v', name: 'Vault', threshold: 2, total: 2, member_list: [] }),
  getBeneficiaries: async () => [],
  getProposals: async () => [],
  getLedger: async () => [],
  createProposal: vi.fn(),
}))
vi.mock('./useVaultBalance', async (orig) => ({
  ...(await orig<typeof import('./useVaultBalance')>()),
  useVaultBalance: () => ({ bal: { total_zat: 100_000_000, spendable_zat: 100_000_000 }, busy: false }),
}))
const { IS_NET } = await import('./api')
const { rowIssue } = await import('./screens/NewPayroll')
const { default: NewPayment } = await import('./screens/NewPayment')
const { I18nProvider } = await import('./i18n')
const { ToastProvider } = await import('./toast')

const REFUSED: Array<[string, string, string, string]> = [
  ['a zu with no Orchard receiver', ZU_PQ_ONLY, 'payment.toNoOrchard', 'payroll.cellNoOrchard'],
  ['a tu with P2PKH only', TU_P2PKH_ONLY, 'payment.toTransparent', 'payroll.cellTransparent'],
  ['a tu with P2PKH and an item a vault cannot read', TU_PQ_AND_P2PKH, 'payment.toTransparent', 'payroll.cellTransparent'],
  ['a TEX address', TEX, 'payment.toTex', 'payroll.cellTex'],
  ['a testnet address', UTEST, 'payment.toWrongNetwork', 'payroll.cellWrongNetwork'],
]

const pay = async (addr: string) => {
  render(<MemoryRouter><I18nProvider><ToastProvider><NewPayment /></ToastProvider></I18nProvider></MemoryRouter>)
  fireEvent.change(await screen.findByRole('combobox'), { target: { value: addr } })
  fireEvent.click(screen.getByRole('option')) // pick the pasted row: the list closes, as a member's does
  fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '0.01' } })
}

describe('each destination is named as its case, on the web path', () => {
  afterEach(() => cleanup())

  it('runs on the web path', () => expect(IS_NET).toBe(true))

  for (const [name, addr, field, cell] of REFUSED) {
    it(`${name}: the field names it, Propose stays closed, the payroll line says the same`, async () => {
      await pay(addr)
      expect(screen.getByText(en(field))).toBeTruthy()
      expect(screen.queryByText(en('payment.toUnknown'))).toBeNull()
      expect((screen.getByRole('button', { name: en('payment.proposeBtn') }) as HTMLButtonElement).disabled).toBe(true)
      expect(rowIssue({ label: '', address: addr, value: '1', memo: '' })).toBe(cell)
    })
  }

  for (const [name, addr] of [['a zu with Orchard', ZU_ORCHARD], ['a tu with P2PKH and Orchard', TU_ORCHARD]] as const) {
    it(`${name}: payable, no refusal in the field or the payroll line`, async () => {
      await pay(addr)
      for (const [, , field] of REFUSED) expect(screen.queryByText(en(field))).toBeNull()
      expect(screen.queryByText(en('payment.toUnknown'))).toBeNull()
      expect(rowIssue({ label: '', address: addr, value: '1', memo: '' })).toBeNull()
    })
  }
})
