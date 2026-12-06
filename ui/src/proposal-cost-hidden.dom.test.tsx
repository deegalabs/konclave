// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withStances } from './test-stances'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { RevealProvider } from './reveal'
import { en as dict } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
const en = (k: string): string => dict[k] ?? k

// #1079: with amounts hidden, the proposal page veiled the payment but printed the fee, the total
// and the shortfall in plain text. The total minus the fee is the payment, and the total minus the
// shortfall is the vault's spendable balance, so the veil hid nothing. This mounts the real screen
// with amounts hidden and reads the page text and every accessible name on it.

const getProposalDetail = vi.hoisted(() => vi.fn())
const getProposals = vi.hoisted(() => vi.fn())
const getVault = vi.hoisted(() => vi.fn())
const getBalance = vi.hoisted(() => vi.fn())
const readTransactions = vi.hoisted(() => vi.fn())
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), getProposalDetail, getProposals, getVault, getBalance, readTransactions, IS_NET: false,
  // The shortfall's spendable figure comes through the shared balance hook, which reads `readBalance`.
  readBalance: (...a: unknown[]) => getBalance(...a),
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
vi.mock('./VaultSigner', () => ({ useVaultSigner: () => ({ open: () => {} }) }))
vi.mock('./toast', () => ({ useToast: () => ({ ok: () => {}, err: () => {}, warn: () => {}, info: () => {} }) }))
// A fixed fee, so the figures below are known: 15,000 zatoshis for one payee.
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  useFeeEstimate: () => ({ state: 'ready', estimate: () => 15000 }),
}))

const { default: Proposal } = await import('./screens/Proposal')

const ADDR = 'u1' + 'q'.repeat(76)
// Payment 0.01234567, fee 0.00015, total 0.01249567; spendable 0.01, so short 0.00249567.
const PAYMENT = '0.01234567'
const FEE = '0.00015'
const TOTAL = '0.01249567'
const SHORT = '0.00249567'
const p = withStances({
  vault_id: 'v', proposer: 'Alice', is_public: false, approvals: ['Alice'], refusals: [], approvals_count: 1, created_at: 1759300000,
  id: 'p1', kind: 'payment', state: 'awaiting', memo: 'Tip', to_address: ADDR, value_zat: 1234567, value_zec: PAYMENT,
})

const mount = (revealed: boolean) => render(
  <MemoryRouter initialEntries={[{ pathname: '/proposal', state: { id: 'p1' } }]}><I18nProvider><RevealProvider initial={revealed}><Proposal /></RevealProvider></I18nProvider></MemoryRouter>,
)

/** Everything the page says: its text, and the names and descriptions assistive tech reads. */
const pageSays = () => {
  const attrs = Array.from(document.querySelectorAll('*')).flatMap((el) =>
    ['aria-label', 'title', 'aria-valuetext', 'data-label'].map((a) => el.getAttribute(a) ?? ''))
  return [document.body.textContent ?? '', ...attrs].join('\n')
}

describe('the proposal page veils the fee, the total and the shortfall (#1079)', () => {
  beforeEach(() => {
    localStorage.setItem('konclave.locale', 'en')
    getVault.mockResolvedValue({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [{ name: 'Alice' }, { name: 'Bob' }, { name: 'Carol' }], group_pubkey: 'v', orchard_address: 'u1x' })
    getBalance.mockResolvedValue({ configured: true, spendable_zat: 1000000, total_zat: 1000000 })
    readTransactions.mockResolvedValue([])
    getProposals.mockResolvedValue([p])
    getProposalDetail.mockResolvedValue({ proposal: p, lines: [] })
  })
  afterEach(() => { cleanup(); localStorage.clear() })

  it('hidden: no figure of the cost box is on the page, and each says "amount hidden"', async () => {
    mount(false)
    await screen.findByText(en('proposal.costTotal'))
    // The shortfall line is up once the balance is read.
    const box = await vi.waitFor(() => {
      const b = document.querySelector('.p-cost.short') as HTMLElement | null
      if (!b) throw new Error('no shortfall yet')
      return b
    })
    const said = pageSays()
    for (const fig of [PAYMENT, FEE, TOTAL, SHORT]) expect(said, fig).not.toContain(fig)
    // The fee, the total and the shortfall each stand behind the veil, not beside it.
    expect(box.querySelectorAll('.secret')).toHaveLength(3)
    expect(box.textContent).toContain(en('secret.hidden'))
  })

  it('revealed: the fee, the total and the shortfall read in full', async () => {
    mount(true)
    await screen.findByText(en('proposal.costTotal'))
    const box = await vi.waitFor(() => {
      const b = document.querySelector('.p-cost.short') as HTMLElement | null
      if (!b) throw new Error('no shortfall yet')
      return b
    })
    expect(box.textContent).toContain(`+ ${FEE} ZEC`)
    expect(box.textContent).toContain(`${TOTAL} ZEC`)
    expect(box.textContent).toContain(`${SHORT} ZEC`)
    expect(box.textContent).not.toContain('**')
  })

  it('revealing from one bar reveals the cost box too: one shared state, not a second mechanism', async () => {
    mount(false)
    await screen.findByText(en('proposal.costTotal'))
    await vi.waitFor(() => { if (!document.querySelector('.p-cost.short')) throw new Error('no shortfall yet') })
    const box = document.querySelector('.p-cost') as HTMLElement
    for (const f of [FEE, TOTAL, SHORT]) expect(box.textContent).not.toContain(f)
    fireEvent.click(document.querySelector('.p-amt .secret .bar') as HTMLElement)
    expect(box.textContent).toContain(FEE)
    expect(box.textContent).toContain(TOTAL)
    expect(box.textContent).toContain(SHORT)
  })

  it('every bar in the cost box is named, and both locales bold the figure the veil can find', async () => {
    mount(false)
    await vi.waitFor(() => { if (!document.querySelector('.p-cost.short')) throw new Error('no shortfall yet') })
    const names = [...document.querySelectorAll('.p-cost .secret .bar')].map((b) => b.getAttribute('aria-label'))
    expect(names).toEqual([en('proposal.costFee'), en('proposal.costTotal'), en('proposal.costShortLabel')].map((l) => expect.stringContaining(l)))
    // The bold is found only when ** sits right around the mark (components.tsx SentenceWithSecret).
    for (const d of [dict, ptBR]) expect(d['proposal.costShort']).toContain('**{short}**')
  })
})
