// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { U1 } from './test-addresses'

// #1016. The signing panel on a send the coordinator refused for lack of funds, over the real client:
// both figures reach the member, the vault's only when amounts are shown, and never in the place of
// this device's own refusal. The panel's own sentence on a vault that is short follows the same rule at
// both places it is said: the amount and the fee are on screen, so the shortfall gives the balance away.
localStorage.setItem('konclave.coord.mode', 'custom')
localStorage.setItem('konclave.coord.url', 'https://coordinator.invalid')
const h = vi.hoisted(() => ({ sends: 0, toasts: [] as string[], bgError: '', short: false }))
const REFUSAL = { error: 'insufficient funds', available_zat: 49_000, required_zat: 50_000, short_zat: 1_000, fee: 'highest_rate', detail: 'x' }
vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
  if (init?.method !== 'POST') return new Response('{}', { status: 200 })
  if (String(url).includes('/send')) h.sends += 1
  return new Response(JSON.stringify(REFUSAL), { status: 422 })
})
const bg = {
  ready: true, get phase() { return h.short ? 'idle' : 'signed' }, get error() { return h.sends || h.short ? h.bgError : '' }, what: null, room: 'r', seatCount: 2, get armedSeats() { return h.short ? [2] : [1, 2] }, iSend: true,
  peerFailure: null, clearPeerFailure: () => {}, signature: null, wouldComplete: () => false, sendingNamed: () => false, completed: () => null,
}
const signer = {
  bg, vault: { id: 'vtest000', group_pubkey: 'gp', member_list: [{ name: 'Ana' }, { name: 'Bia' }] }, threshold: 2, myName: 'Ana',
  active: { id: 'p-1', kind: 'payment', to_address: U1[1], value_zec: '0.0003', state: 'ready' },
  open: () => {}, close: () => {}, reseat: () => {}, get armed() { return !h.short }, unarmActive: async () => {}, armActive: async () => {}, armedUntil: Date.now() + 1e6,
  isOurReceiver: () => false, signedBefore: null, planFailed: false,
  plan: { kind: 'payment', totalZat: 30_000, lines: [{ address: U1[1], amountZat: 30_000, memo: '', isPublic: false }] },
}
// Short: 0.0003 plus a fee of 0.00015 against 0.00037654, so 0.00007346 is missing.
vi.mock('./useVaultBalance', async (orig) => ({ ...(await orig<typeof import('./useVaultBalance')>()), useVaultBalance: () => ({ bal: h.short ? { configured: true, spendable_zat: 37_654, total_zat: 37_654 } : null, busy: false }) }))
vi.mock('./fee-estimate', async (orig) => ({ ...(await orig<typeof import('./fee-estimate')>()), useFeeEstimate: () => ({ state: 'ready', estimate: () => 15_000 }) }))
vi.mock('./VaultSigner', () => ({ useVaultSigner: () => signer }))
vi.mock('./session', async (orig) => ({ ...(await orig<typeof import('./session')>()), getUnlockedShare: () => undefined, unlockedHere: () => true }))
vi.mock('./toast', () => ({ useToast: () => ({ show: () => {}, ok: () => {}, err: (m: string) => h.toasts.push(m), warn: () => {} }) }))
vi.mock('./api', async (orig) => ({ ...(await orig<typeof import('./api')>()), readBalance: async () => null, getBalance: async () => null, getProposalDetail: async () => null, listProposals: async () => [] }))
vi.mock('./helper', async (orig) => ({ ...(await orig<typeof import('./helper')>()), listProposals: async () => [] })) // executeProposal stays real

const { I18nProvider } = await import('./i18n')
const { RevealProvider } = await import('./reveal')
const { default: SigningPanel } = await import('./screens/SigningPanel')
const mount = (shown: boolean) => render(<MemoryRouter><I18nProvider><RevealProvider initial={shown}><SigningPanel /></RevealProvider></I18nProvider></MemoryRouter>)
const said = () => document.getElementById('sign-err-text')?.textContent ?? ''

beforeEach(() => { h.sends = 0; h.toasts = []; h.bgError = ''; h.short = false })
afterEach(() => { cleanup(); sessionStorage.clear() })

for (const [locale, d] of [['en', en], ['pt-BR', ptBR]] as const) {
  const [before, after] = `${d['error.insufficientReserve']!} ${d['error.shortfallAtSend']!}`.replace('{need}', '0.0005').split('{have}') as [string, string]
  for (const shown of [true, false])
    it(`a send refused for lack of funds, amounts ${shown ? 'shown' : 'hidden'} (${locale})`, async () => {
      localStorage.setItem('konclave.locale', locale)
      mount(shown)
      await waitFor(() => expect(said()).toContain(after))
      expect(said()).toContain(before)
      expect(document.body.innerHTML.includes('0.00049')).toBe(shown)
      expect(h.toasts.join()).not.toMatch(/\d/)
      expect(h.sends).toBe(1)
    })
}

for (const [locale, d] of [['en', en], ['pt-BR', ptBR]] as const)
  for (const [where, bgError] of [['before signing', ''], ['when asked to sign again', 'net.err.signedAnother']] as const)
    for (const shown of [true, false])
      it(`a vault that is short ${where}, amounts ${shown ? 'shown' : 'hidden'} (${locale})`, async () => {
        localStorage.setItem('konclave.locale', locale)
        h.short = true; h.bgError = bgError
        mount(shown)
        const [before, after] = d['signing.blockedShort']!.split('{short}') as [string, string]
        const hint = await waitFor(() => {
          const all = [...document.querySelectorAll('.hint')].filter((e) => e.textContent?.includes(after))
          expect(all).toHaveLength(1)
          return all[0]!
        })
        expect(!!document.getElementById('sign-err-text')).toBe(bgError !== '') // the place meant
        expect(hint.textContent).toContain(before)
        if (shown) expect(hint.textContent).toBe(`${before}0.00007346${after}`)
        else expect(document.body.innerHTML).not.toMatch(/0[.,]0000734|0[.,]000376|7346|37654/)
        expect(h.sends).toBe(0)
      })

it("this device's own refusal keeps its place over the failed send", async () => {
  localStorage.setItem('konclave.locale', 'en')
  h.bgError = 'net.err.notApproved'
  mount(true)
  await waitFor(() => expect(h.toasts).toContain(en['toast.sendShort'])) // the failed send has landed
  await waitFor(() => expect(said()).toContain(en['net.err.notApproved']))
  expect(screen.queryByText(/The vault can spend/)).toBeNull()
})
