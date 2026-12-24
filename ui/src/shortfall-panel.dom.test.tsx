// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { U1 } from './test-addresses'

// #1016. The signing panel on a send the coordinator refused for lack of funds, over the real client:
// both figures reach the member, the vault's only when amounts are shown, and never in the place of
// this device's own refusal.
localStorage.setItem('konclave.coord.mode', 'custom')
localStorage.setItem('konclave.coord.url', 'https://coordinator.invalid')
const h = vi.hoisted(() => ({ sends: 0, toasts: [] as string[], bgError: '' }))
const REFUSAL = { error: 'insufficient funds', available_zat: 49_000, required_zat: 50_000, short_zat: 1_000, fee: 'highest_rate', detail: 'x' }
vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
  if (init?.method !== 'POST') return new Response('{}', { status: 200 })
  if (String(url).includes('/send')) h.sends += 1
  return new Response(JSON.stringify(REFUSAL), { status: 422 })
})
const bg = {
  ready: true, phase: 'signed', get error() { return h.sends ? h.bgError : '' }, what: null, room: 'r', seatCount: 2, armedSeats: [1, 2], iSend: true,
  peerFailure: null, clearPeerFailure: () => {}, signature: null, wouldComplete: () => false, sendingNamed: () => false, completed: () => null,
}
const signer = {
  bg, vault: { id: 'vtest000', group_pubkey: 'gp', member_list: [{ name: 'Ana' }, { name: 'Bia' }] }, threshold: 2, myName: 'Ana',
  active: { id: 'p-1', kind: 'payment', to_address: U1[1], value_zec: '0.0003', state: 'ready' },
  open: () => {}, close: () => {}, reseat: () => {}, armed: true, unarmActive: async () => {}, armActive: async () => {}, armedUntil: Date.now() + 1e6,
  isOurReceiver: () => false, signedBefore: null, planFailed: false,
  plan: { kind: 'payment', totalZat: 30_000, lines: [{ address: U1[1], amountZat: 30_000, memo: '', isPublic: false }] },
}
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

beforeEach(() => { h.sends = 0; h.toasts = []; h.bgError = '' })
afterEach(() => { cleanup(); sessionStorage.clear() })

for (const [locale, d] of [['en', en], ['pt-BR', ptBR]] as const) {
  const [before, after] = d['error.insufficientReserve']!.replace('{need}', '0.0005').split('{have}') as [string, string]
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

it("this device's own refusal keeps its place over the failed send", async () => {
  localStorage.setItem('konclave.locale', 'en')
  h.bgError = 'net.err.notApproved'
  mount(true)
  await waitFor(() => expect(h.sends).toBe(1))
  await waitFor(() => expect(said()).toContain(en['net.err.notApproved']))
  expect(screen.queryByText(/The vault can spend/)).toBeNull()
})
