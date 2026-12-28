// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom'
import { en as dict } from './i18n/en'
import type { Proposal } from './api'
import { withStances } from './test-stances'
const en = (k: string): string => dict[k] ?? k

// The Dashboard's lead card and queue, and the proposals list, never offer "Sign and send" for a
// payment whose send is on record and unsettled; they say it may be on the network.
localStorage.setItem('konclave.locale', 'en')
const reads = vi.hoisted(() => ({ proposals: null as unknown, me: 'Ana' as string | undefined, ledger: [] as unknown[] }))
const open = vi.hoisted(() => vi.fn())
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  getVault: async () => ({ id: 'v', name: 'Vault', threshold: 2, total: 2, member_list: [{ name: 'Ana' }, { name: 'Bob' }], locked: false }),
  getProposals: async () => reads.proposals,
  getLedger: async () => reads.ledger,
  readBalance: async () => ({ configured: true, total_zat: 1_000_000, total_zec: '0.01', spendable_zat: 1_000_000, spendable_zec: '0.01' }),
  readTransactions: async () => [],
  getSelectedVault: () => 'v',
  isVaultUnlocked: () => true,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [{ id: 'v', myName: reads.me }] }))
vi.mock('./VaultSigner', () => ({ useVaultSigner: () => ({ open }) }))
vi.mock('./seat-registration', async (orig) => ({ ...(await orig<typeof import('./seat-registration')>()), useSeatRefusal: () => null, useSeatRefusalCode: () => undefined }))
const { default: Dashboard } = await import('./screens/Dashboard')
const { default: Proposals } = await import('./screens/Proposals')
const { I18nProvider } = await import('./i18n')
const { RevealProvider } = await import('./reveal')

const now = Math.floor(Date.now() / 1000)
const mk = (over: Partial<Proposal>): Proposal => withStances({
  id: 'p1', vault_id: 'v', kind: 'payment', state: 'ready', proposer: 'Ana', value_zat: 10_000, value_zec: '0.0001', memo: 'Rent',
  is_public: false, approvals: ['Ana', 'Bob'], refusals: [], approvals_count: 2, created_at: now, expiry_unix: now + 3600, destinations: 1, ...over,
} as Proposal)
const shell = (el: React.ReactNode) => render(
  <MemoryRouter><I18nProvider><RevealProvider initial>
    <Routes><Route element={<Outlet context={{ locked: false, unlockNonce: 0, live: true }} />}><Route index element={el} /></Route></Routes>
  </RevealProvider></I18nProvider></MemoryRouter>,
)

describe('a held send on the Dashboard and in the list', () => {
  beforeEach(() => { open.mockReset(); reads.me = 'Ana'; reads.ledger = [] })
  afterEach(() => cleanup())

  it('the lead card has no sign-and-send button and says it may be on the network', async () => {
    reads.proposals = [mk({ send_pending: { txid: null, unreadable: false } })]
    shell(<Dashboard />)
    await waitFor(() => expect(document.querySelector('.stamp')?.textContent).toBe(en('stamp.sendPending')))
    expect(screen.queryByRole('button', { name: en('desk.signAndSend') })).toBeNull()
    expect(screen.queryByRole('button', { name: en('dashboard.goSign') })).toBeNull()
    expect(screen.getByText(en('proposal.sendPending'))).toBeTruthy()
    // One way into the proposal, not two links to the same place.
    expect(document.querySelectorAll('.needyou .btns a').length).toBe(1)
  })

  it('pair: the same payment with no record is offered for signing', async () => {
    reads.proposals = [mk({})]
    shell(<Dashboard />)
    expect(await screen.findByRole('button', { name: en('desk.signAndSend') })).toBeTruthy()
  })

  it('the list puts it in its own group, not under "ready to sign", with the pending stamp', async () => {
    reads.proposals = [mk({ send_pending: { txid: null, unreadable: true } })]
    shell(<Proposals />)
    const head = await screen.findByText(en('proposals.sendPending'), { selector: 'h2' })
    expect(head).toBeTruthy()
    expect(screen.queryByText(en('proposals.readyToSign'))).toBeNull()
    expect(document.querySelector('.plist-stamp')!.textContent).toBe(en('stamp.sendPending'))
  })

  it('the lead card offers "Check the network" as a link to the proposal, never a sign or send button', async () => {
    reads.proposals = [mk({ send_pending: { txid: null, unreadable: false } })]
    shell(<Dashboard />)
    const link = await screen.findByRole('link', { name: en('proposal.checkNetwork') })
    expect(link.getAttribute('href')).toBe('/proposal')
    expect(link.className).not.toMatch(/\bok\b/)
  })

  it('a held payment shows no deadline on the lead card, and the stamp is the warning one', async () => {
    reads.proposals = [mk({ send_pending: { txid: null, unreadable: false } })]
    shell(<Dashboard />)
    await waitFor(() => expect(document.querySelector('.stamp')?.className).toMatch(/st-pending/))
    expect(document.querySelector('.a-meta')!.textContent).not.toMatch(/\bin \d|left|expir/i)
    cleanup()
    reads.proposals = [mk({})]
    shell(<Dashboard />)
    await screen.findByRole('button', { name: en('desk.signAndSend') })
    expect(document.querySelector('.a-meta')!.textContent).toMatch(/\d/)
    expect(document.querySelector('.a-meta')!.textContent!.length).toBeGreaterThan(document.querySelector('.a-meta .prog')!.textContent!.length)
  })

  it('a held payment past its deadline on this clock stays on the desk, and one with no record leaves it', async () => {
    reads.proposals = [mk({ expiry_unix: now - 3600, send_pending: { txid: null, unreadable: false } })]
    shell(<Dashboard />)
    await waitFor(() => expect(document.querySelector('.stamp')?.textContent).toBe(en('stamp.sendPending')))
    cleanup()
    reads.proposals = [mk({ expiry_unix: now - 3600 })]
    shell(<Dashboard />)
    await waitFor(() => expect(screen.queryByRole('button', { name: en('desk.signAndSend') })).toBeNull())
    expect(document.querySelector('.stamp')?.textContent ?? '').not.toBe(en('stamp.sendPending'))
  })

  it('the list: a held payment past its deadline is not under Closed or stamped Expired, and shows no deadline', async () => {
    reads.proposals = [mk({ expiry_unix: now - 3600, send_pending: { txid: null, unreadable: false } })]
    shell(<Proposals />)
    await screen.findByText(en('proposals.sendPending'), { selector: 'h2' })
    const row = document.querySelector('.plist-row')!
    expect(row.className).not.toMatch(/closed/)
    expect(row.querySelector('.plist-stamp')!.textContent).toBe(en('stamp.sendPending'))
    expect(row.querySelector('.plist-stamp')!.className).toMatch(/pending/)
    expect(row.querySelector('.plist-sub')!.textContent).toBe('payment · proposed by Ana')
  })

  it('the list, on a device that knows no member: a held payment is still in its own group', async () => {
    reads.me = undefined
    reads.proposals = [mk({ send_pending: { txid: null, unreadable: false } }), mk({ id: 'p2', state: 'awaiting', approvals: ['Ana'], approvals_count: 1 })]
    shell(<Proposals />)
    await screen.findByText(en('proposals.sendPending'), { selector: 'h2' })
    const heads = [...document.querySelectorAll('h2')].map((h) => h.textContent)
    expect(heads.filter((h) => h === en('proposals.sendPending'))).toHaveLength(1)
    const heldRows = [...document.querySelectorAll('.plist-row')].filter((r) => r.querySelector('.plist-stamp')?.textContent === en('stamp.sendPending'))
    expect(heldRows).toHaveLength(1)
  })

  it('a record directory that cannot be read is worded as the proposal screen words it', async () => {
    reads.proposals = [mk({ send_pending: { txid: null, unreadable: true, directory: true } })]
    shell(<Dashboard />)
    expect(await screen.findByText(en('proposal.sendPendingDirectory'))).toBeTruthy()
    expect(screen.queryByText(en('proposal.sendPending'))).toBeNull()
    // The card's own line is worded by the same reading: it names no record that was never read.
    expect(document.querySelector('.desk-line')!.textContent).toBe(en('desk.line.pendingDirectory'))
    expect(document.querySelector('.desk-line')!.textContent).not.toMatch(/on record/)
    cleanup()
    reads.proposals = [mk({ send_pending: { txid: null, unreadable: true } })]
    shell(<Dashboard />)
    expect(await screen.findByText(en('proposal.sendPendingUnreadable'))).toBeTruthy()
    expect(document.querySelector('.desk-line')!.textContent).toBe(en('desk.line.pendingUnreadable'))
  })

  it('a payment past its deadline is worded Expired in the list and in the movements table', async () => {
    reads.ledger = reads.proposals = [mk({ expiry_unix: now - 3600 })]
    shell(<Dashboard />)
    await waitFor(() => expect(document.querySelector('table .chip')).toBeTruthy())
    expect(document.querySelector('table .chip')!.textContent).toBe(en('state.expired'))
    cleanup()
    shell(<Proposals />)
    fireEvent.click(await screen.findByRole('button', { name: en('proposals.showClosed').replace('{n}', '1') }))
    await waitFor(() => expect(document.querySelector('.plist-stamp')).toBeTruthy())
    expect(document.querySelector('.plist-stamp')!.textContent).toBe(en('state.expired'))
  })

  it('a held payment in the queue shows no deadline, and one with no record does', async () => {
    reads.proposals = [
      mk({ id: 'lead', send_pending: { txid: null, unreadable: false } }),
      mk({ id: 'held', expiry_unix: now + 7200, send_pending: { txid: null, unreadable: false } }),
      mk({ id: 'plain', expiry_unix: now + 7200, approvals: ['Bob'], approvals_count: 1 }),
    ]
    shell(<Dashboard />)
    await waitFor(() => expect(document.querySelectorAll('.desk-queue .desk-row').length).toBe(2))
    const rows = [...document.querySelectorAll('.desk-queue .desk-row')]
    const heldRow = rows.find((r) => r.querySelector('.stamp')?.textContent === en('stamp.sendPending'))!
    expect(heldRow).toBeTruthy()
    expect(heldRow.querySelector('.dq-when')!.textContent).not.toMatch(/\bin \d|left|expir|hour|day/i)
    const plain = rows.find((r) => r !== heldRow)!
    expect(plain.querySelector('.dq-when')!.textContent).toMatch(/hour|\d/)
  })

  it('the movements table words a held send as the stamp does, never as Ready', async () => {
    reads.ledger = reads.proposals = [mk({ send_pending: { txid: null, unreadable: false } })]
    shell(<Dashboard />)
    await waitFor(() => expect(document.querySelector('table .chip')).toBeTruthy())
    const chip = document.querySelector('table .chip')!
    expect(chip.textContent).toBe(en('stamp.sendPending'))
    expect(chip.textContent).not.toBe(en('state.ready'))
  })
})
