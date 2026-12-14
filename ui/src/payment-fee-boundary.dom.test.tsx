// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { en as dict } from './i18n/en'
import init, { estimatedFeeZat } from './wasm-pkg/konclave_wasm.js'
const en = (k: string): string => dict[k] ?? k

// #692, at the boundary, through the Pay screen and the device's own fee rule (the real wasm, not the
// screen tests' mock). Seen on a vault with 0.0002 ZEC free: Pay refused 0.0001, though 0.0001 plus
// the fee of a one-payee transaction (two actions, 0.0001; the v0.19.0 release send paid exactly
// that) is 0.0002. The estimate counted three actions until #918. An amount that fits with the fee is
// accepted; one zatoshi more is refused, and the reason is the balance.
localStorage.setItem('konclave.locale', 'en')
beforeAll(async () => {
  await init({ module_or_path: readFileSync(resolve(__dirname, 'wasm-pkg/konclave_wasm_bg.wasm')) })
})
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  useFeeEstimate: () => ({ state: 'ready', estimate: (d: number) => estimatedFeeZat(d) }),
}))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  health: async () => true,
  getVault: async () => ({ id: 'v', name: 'Vault', threshold: 2, total: 3, member_list: [] }),
  getBeneficiaries: async () => [],
  getProposals: async () => [],
  createProposal: vi.fn(),
}))
vi.mock('./useVaultBalance', async (orig) => ({
  ...(await orig<typeof import('./useVaultBalance')>()),
  useVaultBalance: () => ({ bal: { total_zat: 20_000, spendable_zat: 20_000 }, busy: false }),
}))
const { default: NewPayment } = await import('./screens/NewPayment')
const { I18nProvider } = await import('./i18n')
const { ToastProvider } = await import('./toast')

const typeAmount = async (value: string) => {
  render(<MemoryRouter><I18nProvider><ToastProvider><NewPayment /></ToastProvider></I18nProvider></MemoryRouter>)
  const field = await screen.findByPlaceholderText('0.00')
  fireEvent.change(field, { target: { value } })
  return field
}

describe('Pay at the edge of the free balance (#692)', () => {
  afterEach(() => { cleanup(); vi.useRealTimers() })
  const at = () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-04T12:00:00Z'))
  }

  it('the rule prices one payee at two actions, 0.0001 ZEC', () => {
    at()
    expect(estimatedFeeZat(1)).toBe(10_000)
  })

  it('0.0001 out of 0.0002 free is accepted: with the fee it is exactly the free balance', async () => {
    at()
    const field = await typeAmount('0.0001')
    expect(field.getAttribute('aria-invalid')).toBeNull()
    expect(document.getElementById('pay-block')?.textContent).toBe('')
    expect(screen.queryByText(en('payment.warnOverBalance'))).toBeNull()
  })

  it('one zatoshi more is refused, and the reason given is the balance', async () => {
    at()
    const field = await typeAmount('0.00010001')
    expect(await screen.findByText(en('payment.warnOverBalance'))).toBeTruthy()
    expect(field.getAttribute('aria-invalid')).toBe('true')
  })
})
