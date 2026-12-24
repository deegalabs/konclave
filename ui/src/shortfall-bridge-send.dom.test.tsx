// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { withStances } from './test-stances'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { RevealProvider } from './reveal'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { forgetPlansForTests, refusePlan } from './approved-payment'
import { U1 } from './test-addresses'

// #1016: on the desktop bridge a send the vault cannot fund answers with the engine's raw text. The
// proposal page shows both figures, and veils both while amounts are hidden: it veils the payment, the
// fee and the total too, and what the payment needs is that total. The same holds on the page of a
// proposal whose plan this device came to refuse while the send was out.
const V = { id: 'v', name: 'Caixa', threshold: 2, total: 2, members: 2, member_list: [{ name: 'Alice' }, { name: 'Bob' }], group_pubkey: 'v', orchard_address: 'u1x' }
const P = withStances({ id: 'p1', vault_id: 'v', kind: 'payment', to_address: U1[0], value_zat: 30_000, value_zec: '0.0003', proposer: 'Alice', is_public: false, approvals: ['Alice', 'Bob'], refusals: [], approvals_count: 2, state: 'ready', created_at: 1759300000, memo: null })
const sent = vi.hoisted(() => ({ n: 0, refuse: false }))
vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
  if (init?.method !== 'POST' || !String(url).endsWith('/api/proposals/p1/send')) throw new Error(`unexpected ${url}`)
  sent.n += 1
  if (sent.refuse) refusePlan('p1')
  return new Response(JSON.stringify({ error: 'send failed', detail: 'zcash-devtool exited with 1: InsufficientFunds { available: Zatoshis(49000), required: Zatoshis(50000) }' }), { status: 502 })
})
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), IS_NET: false, // sendProposal and humanError stay real
  getVault: async () => V, getProposals: async () => [P], getProposalDetail: async () => ({ proposal: P, lines: [] }),
  getBalance: async () => ({ configured: true, spendable_zat: 700_000, total_zat: 700_000, chain_tip_height: 3500120 }), readTransactions: async () => [],
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
vi.mock('./toast', () => ({ useToast: () => ({ ok: () => {}, err: () => {}, warn: () => {}, info: () => {} }) }))
vi.mock('./VaultSigner', () => ({ useVaultSigner: () => ({ open: () => {} }) }))
const { default: Proposal } = await import('./screens/Proposal')

afterEach(() => { cleanup(); localStorage.clear(); forgetPlansForTests(); sent.n = 0; sent.refuse = false })

for (const [locale, d] of [['en', en], ['pt-BR', ptBR]] as const)
  for (const refuse of [false, true]) for (const revealed of [false, true])
    it(`a send the bridge cannot fund ${revealed ? 'shows' : 'veils'} what the vault has${refuse ? ', plan refused' : ''} (${locale})`, async () => {
      sent.refuse = refuse
      localStorage.setItem('konclave.locale', locale)
      render(<MemoryRouter initialEntries={[{ pathname: '/proposal', state: { id: 'p1' } }]}><I18nProvider><RevealProvider initial={revealed}><Proposal /></RevealProvider></I18nProvider></MemoryRouter>)
      fireEvent.click(await screen.findByRole('button', { name: d['proposal.validateBtn'] }))
      const alert = await waitFor(() => { const e = document.querySelector('.hint.err[role=alert]'); expect(e).not.toBeNull(); return e! })
      expect(!!screen.queryByText(d['proposal.planRefusedTitle']!)).toBe(refuse) // the page meant
      expect(sent.n).toBe(1)
      const whole = `${d['error.insufficientExact']!} ${d['error.shortfallAtSend']!}`.replace('{have}', '0.00049').replace('{need}', '0.0005')
      if (revealed) expect(alert.textContent).toBe(whole)
      else {
        expect(document.body.innerHTML).not.toMatch(/0[.,]00049|49000/)
        expect(alert.innerHTML).not.toContain('0.0005')
        expect(alert.querySelectorAll('.secret-val')).toHaveLength(2)
      }
    })
