// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withStances } from './test-stances'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en as dict } from './i18n/en'
import { forgetPlansForTests } from './approved-payment'
import { U1 } from './test-addresses'
const en = (k: string): string => dict[k] ?? k

// A ready payment whose send is on record on this device and was not settled may already be on the
// network: the screen says so, offers "Check the network" and no Send, and Send returns only once
// the record is settled.
const getProposalDetail = vi.hoisted(() => vi.fn())
const getProposals = vi.hoisted(() => vi.fn())
const getVault = vi.hoisted(() => vi.fn())
const getBalance = vi.hoisted(() => vi.fn())
const readTransactions = vi.hoisted(() => vi.fn())
const sendProposal = vi.hoisted(() => vi.fn())
const settleProposal = vi.hoisted(() => vi.fn())
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), getProposalDetail, getProposals, getVault, getBalance, readTransactions, sendProposal, settleProposal, IS_NET: false,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
vi.mock('./vault-readable', async (orig) => ({ ...(await orig<typeof import('./vault-readable')>()), useVaultReadable: () => true }))
vi.mock('./VaultSigner', () => ({ useVaultSigner: () => ({ open: () => {} }) }))
const toasts = vi.hoisted(() => ({ ok: vi.fn(), err: vi.fn(), warn: vi.fn(), info: vi.fn() }))
vi.mock('./toast', () => ({ useToast: () => toasts }))

const { default: Proposal } = await import('./screens/Proposal')

const TXID = 'c1'.repeat(32)
const ready = withStances({
  id: 'p1', vault_id: 'v', kind: 'payment', proposer: 'Alice', is_public: false, approvals: ['Alice', 'Bob'], refusals: [],
  approvals_count: 2, state: 'ready', created_at: 1759300000, memo: null, to_address: U1[0], value_zat: 1000, value_zec: '0.00001',
})
const held = { ...ready, send_pending: { txid: TXID, unreadable: false } }
const unreadable = { ...ready, send_pending: { txid: null, unreadable: true } }
const sendBtn = () => screen.queryByRole('button', { name: en('proposal.signSendPayment') })
const mount = () => render(<MemoryRouter initialEntries={[{ pathname: '/proposal', state: { id: 'p1' } }]}><I18nProvider><Proposal /></I18nProvider></MemoryRouter>)

describe('proposal: a send on record that was not settled', () => {
  beforeEach(() => {
    localStorage.setItem('konclave.locale', 'en')
    forgetPlansForTests()
    getVault.mockResolvedValue({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [{ name: 'Alice' }, { name: 'Bob' }, { name: 'Carol' }], group_pubkey: 'v', orchard_address: 'u1x' })
    getBalance.mockResolvedValue({ configured: true, spendable_zat: 500000000, total_zat: 500000000, chain_tip_height: 3500120 })
    readTransactions.mockResolvedValue([])
    settleProposal.mockReset()
    sendProposal.mockReset()
    for (const k of Object.values(toasts)) k.mockReset()
    getProposals.mockResolvedValue([held])
    getProposalDetail.mockResolvedValue({ proposal: held, lines: [] })
  })
  afterEach(() => { cleanup(); localStorage.clear() })

  it('says it may be on the network, shows the txid, and offers no Send and no Sent', async () => {
    mount()
    expect(await screen.findByText(en('proposal.sendPending'))).toBeTruthy()
    expect(screen.getByText(TXID)).toBeTruthy()
    expect(document.querySelector('.stamp')!.textContent).toBe(en('stamp.sendPending'))
    expect(sendBtn()).toBeNull()
    expect(screen.queryByRole('button', { name: en('proposal.validateBtn') })).toBeNull()
    expect(screen.getByRole('button', { name: en('proposal.checkNetwork') })).toBeTruthy()
    expect(document.querySelector('.p-cost')).toBeNull()
  })

  it('a record that cannot be read says so and names no txid', async () => {
    getProposalDetail.mockResolvedValue({ proposal: unreadable, lines: [] })
    mount()
    expect(await screen.findByText(en('proposal.sendPendingUnreadable'))).toBeTruthy()
    expect(screen.queryByText(en('proposal.sendPending'))).toBeNull()
    expect(sendBtn()).toBeNull()
  })

  it('checking the network and finding it mined shows the payment as sent', async () => {
    settleProposal.mockResolvedValue({ ok: true, proposal: { ...ready, state: 'sent', txid: TXID }, txid: TXID })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
    await waitFor(() => expect(settleProposal).toHaveBeenCalledWith('p1'))
    await waitFor(() => expect(document.querySelector('.stamp')!.textContent).toBe(en('stamp.sent')))
    expect(sendBtn()).toBeNull()
    expect(sendProposal).not.toHaveBeenCalled()
  })

  it('a send found dead is archived and Send comes back, with its own confirmation', async () => {
    settleProposal.mockResolvedValue({ ok: true, proposal: ready })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
    expect(await screen.findByRole('button', { name: en('proposal.signSendPayment') })).toBeTruthy()
    expect(screen.queryByRole('button', { name: en('proposal.checkNetwork') })).toBeNull()
    expect(sendProposal).not.toHaveBeenCalled()
  })

  it('a send that can still be mined stays held, and says until when', async () => {
    settleProposal.mockResolvedValue({ ok: false, error: 'x', stillHeld: true, reason: 'still_possible', untilHeight: 3500999 })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
    const line = await screen.findByText(/3500999/)
    expect(line.textContent).toBe(en('proposal.settleStill').replace('{height}', '3500999'))
    expect(sendBtn()).toBeNull()
    expect(screen.getByText(en('proposal.sendPending'))).toBeTruthy()
  })

  it.each([
    ['unreadable', 'proposal.settleUnreadable'],
    ['wallet_unread', 'proposal.settleWalletUnread'],
    ['archive_failed', 'proposal.settleArchiveFailed'],
  ])('a settle refused with %s says its own sentence, never "check again in a few minutes"', async (reason, key) => {
    settleProposal.mockResolvedValue({ ok: false, error: 'x', stillHeld: true, reason })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
    expect(await screen.findByText(en(key))).toBeTruthy()
    expect(screen.queryByText(/few minutes/)).toBeNull()
    expect(sendBtn()).toBeNull()
  })

  it('a record directory that cannot be read does not claim a record of a send of this payment', async () => {
    getProposalDetail.mockResolvedValue({ proposal: { ...ready, send_pending: { txid: null, unreadable: true, directory: true } }, lines: [] })
    mount()
    expect(await screen.findByText(en('proposal.sendPendingDirectory'))).toBeTruthy()
    expect(screen.queryByText(en('proposal.sendPendingUnreadable'))).toBeNull()
    expect(sendBtn()).toBeNull()
  })

  it('a send found dead says what happened in a status line before Send, announces it, and puts focus on it', async () => {
    settleProposal.mockResolvedValue({ ok: true, proposal: ready })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
    const line = await screen.findByText(en('proposal.settledDead'))
    expect(line.getAttribute('role')).toBe('status')
    expect(line.getAttribute('tabindex')).toBe('-1')
    await waitFor(() => expect(document.activeElement).toBe(line))
    expect(document.activeElement).not.toBe(await screen.findByRole('button', { name: en('proposal.signSendPayment') }))
    expect(line.compareDocumentPosition(screen.getByRole('button', { name: en('proposal.signSendPayment') })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Said once: the note carries it, the toast does not say it again.
    expect(toasts.info).not.toHaveBeenCalled()
  })

  it('a send found mined is announced', async () => {
    settleProposal.mockResolvedValue({ ok: true, proposal: { ...ready, state: 'sent', txid: TXID }, txid: TXID })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
    await waitFor(() => expect(toasts.ok).toHaveBeenCalledWith(en('toast.foundOnNetwork')))
  })

  it('the check button is not disabled (focus stays), says what it does, is not the money style, and a second click while checking does nothing', async () => {
    let done: (v: unknown) => void = () => {}
    settleProposal.mockReturnValue(new Promise((r) => { done = r }))
    mount()
    const btn = await screen.findByRole('button', { name: en('proposal.checkNetwork') })
    expect(btn.className).not.toMatch(/\bok\b/)
    expect(btn.getAttribute('aria-describedby')).toBe('check-means')
    expect(document.getElementById('check-means')!.textContent).toBe(en('proposal.checkNetworkMeans'))
    btn.focus()
    fireEvent.click(btn)
    const busy = await screen.findByRole('button', { name: en('proposal.checkingNetwork') })
    expect((busy as HTMLButtonElement).disabled).toBe(false)
    expect(busy.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(busy)
    expect(settleProposal).toHaveBeenCalledTimes(1)
    done({ ok: false, error: 'x', reason: 'still_possible', untilHeight: 1 })
    await screen.findByText(/\b1\b/, { selector: '[role="status"]' })
  })

  it('a held payment past its deadline on this clock is not labelled expired and shows no deadline', async () => {
    const past = { ...held, expiry_unix: Math.floor(Date.now() / 1000) - 3600 }
    getProposalDetail.mockResolvedValue({ proposal: past, lines: [] })
    mount()
    await screen.findByText(en('proposal.sendPending'))
    expect(document.body.textContent).not.toMatch(/expired/i)
    expect(screen.queryByText(en('proposal.factDeadline'))).toBeNull()
  })

  it('the notice and the stamp wear the warning class, not the success one', async () => {
    mount()
    const note = (await screen.findByText(en('proposal.sendPending'))).closest('.confirm')!
    expect(note.className).toMatch(/\bpending\b/)
    expect(note.className).not.toMatch(/quorum/)
    expect(document.querySelector('.stamp')!.className).toMatch(/st-pending/)
  })

  it('a plan that cannot be read still offers the check for a held send', async () => {
    const noPlan = { ...held, to_address: null, value_zat: 0 }
    getProposalDetail.mockResolvedValue({ proposal: noPlan, lines: [] })
    mount()
    expect(await screen.findByRole('button', { name: en('proposal.checkNetwork') })).toBeTruthy()
    expect(sendBtn()).toBeNull()
  })

  it('a poll that answers with the proposal no longer held lets Send return, and one that still answers held keeps the screen held', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mount()
      await screen.findByText(en('proposal.sendPending'))
      const calls = getProposalDetail.mock.calls.length
      await vi.advanceTimersByTimeAsync(8100)
      expect(getProposalDetail.mock.calls.length).toBeGreaterThan(calls)
      expect(sendBtn()).toBeNull()
      getProposalDetail.mockResolvedValue({ proposal: ready, lines: [] })
      await vi.advanceTimersByTimeAsync(8100)
      await waitFor(() => expect(sendBtn()).toBeTruthy())
    } finally { vi.useRealTimers() }
  })

  it('the poll does not read the proposal while a check of the network is in flight', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let done: (v: unknown) => void = () => {}
      settleProposal.mockReturnValue(new Promise((r) => { done = r }))
      mount()
      fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
      await screen.findByRole('button', { name: en('proposal.checkingNetwork') })
      const calls = getProposalDetail.mock.calls.length
      await vi.advanceTimersByTimeAsync(16500)
      expect(getProposalDetail.mock.calls.length).toBe(calls)
      done({ ok: true, proposal: ready })
      await vi.advanceTimersByTimeAsync(10)
    } finally { vi.useRealTimers() }
  })

  it('pair: the same payment with no record is sendable and says nothing of the network', async () => {
    getProposalDetail.mockResolvedValue({ proposal: ready, lines: [] })
    mount()
    expect(await screen.findByRole('button', { name: en('proposal.signSendPayment') })).toBeTruthy()
    expect(screen.queryByText(en('proposal.sendPending'))).toBeNull()
  })

  const pastDeadline = { ...ready, expiry_unix: Math.floor(Date.now() / 1000) - 3600 }

  it('a ready payment past its deadline with no send on record is not offered for sending, as in the list', async () => {
    getProposalDetail.mockResolvedValue({ proposal: pastDeadline, lines: [] })
    mount()
    expect(await screen.findByText(en('proposal.pastDeadline'))).toBeTruthy()
    expect(sendBtn()).toBeNull()
    expect(screen.queryByRole('button', { name: en('proposal.validateBtn') })).toBeNull()
    // The list's own rule says the same of the same proposal.
    const { isOpen, expiredByClock } = await import('./desk')
    expect(isOpen(pastDeadline as never)).toBe(false)
    expect(expiredByClock(pastDeadline as never)).toBe(true)
  })

  it('pair: a held payment past its deadline keeps its check, and a ready one inside its deadline is sendable', async () => {
    getProposalDetail.mockResolvedValue({ proposal: { ...held, expiry_unix: pastDeadline.expiry_unix }, lines: [] })
    mount()
    expect(await screen.findByRole('button', { name: en('proposal.checkNetwork') })).toBeTruthy()
    cleanup()
    getProposalDetail.mockResolvedValue({ proposal: { ...ready, expiry_unix: Math.floor(Date.now() / 1000) + 3600 }, lines: [] })
    mount()
    expect(await screen.findByRole('button', { name: en('proposal.signSendPayment') })).toBeTruthy()
  })

  it('a send found dead on a payment past its deadline is worded by the deadline note', async () => {
    settleProposal.mockResolvedValue({ ok: true, proposal: pastDeadline })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
    expect(await screen.findByText(en('proposal.settledPastDeadline'))).toBeTruthy()
    expect(screen.queryByText(en('proposal.settledDead'))).toBeNull()
    // One line, not two that say the same.
    expect(screen.queryByText(en('proposal.pastDeadline'))).toBeNull()
    expect(sendBtn()).toBeNull()
  })

  it('a send found dead on a payment the bridge already reads expired is worded by the deadline note', async () => {
    settleProposal.mockResolvedValue({ ok: true, proposal: { ...pastDeadline, state: 'expired' } })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
    expect(await screen.findByText(en('proposal.settledPastDeadline'))).toBeTruthy()
    expect(screen.queryByText(en('proposal.settledDead'))).toBeNull()
    expect(screen.queryByText(en('proposal.settledClosed'))).toBeNull()
    expect(sendBtn()).toBeNull()
  })

  it('a payment read as expired whose send was ended by an upgrade carries no signature note', async () => {
    // A coordinator can answer both at once; an expired payment offers nothing to sign.
    settleProposal.mockResolvedValue({ ok: true, proposal: { ...pastDeadline, state: 'expired' }, byEpoch: true, heldUntil: 3500999 })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
    await waitFor(() => expect(settleProposal).toHaveBeenCalled())
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect(document.body.textContent).toMatch(/Expired/)
    expect(document.body.textContent).not.toMatch(/3500999/)
    expect(screen.queryByText(en('proposal.settledPastDeadline'))).toBeNull()
    expect(sendBtn()).toBeNull()
  })

  it('a send ended by an upgrade says the payment needs a new signature after the block', async () => {
    settleProposal.mockResolvedValue({ ok: true, proposal: ready, byEpoch: true, heldUntil: 3500999 })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
    const line = await screen.findByText(/3500999/)
    expect(line.textContent).toBe(en('proposal.settledNeedsSignature').replace('{height}', '3500999'))
    expect(screen.queryByText(en('proposal.settledDead'))).toBeNull()
  })

  it('a directory that cannot be read says so after a check, and a missing block names none', async () => {
    settleProposal.mockResolvedValue({ ok: false, error: 'x', stillHeld: true, reason: 'directory_unreadable' })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
    expect(await screen.findByText(en('proposal.settleDirectory'))).toBeTruthy()
    for (const untilHeight of [undefined, 0]) {
      settleProposal.mockResolvedValue({ ok: false, error: 'x', stillHeld: true, reason: 'still_possible', untilHeight })
      fireEvent.click(screen.getByRole('button', { name: en('proposal.checkNetwork') }))
      expect(await screen.findByText(en('proposal.settleStillNoHeight'))).toBeTruthy()
      expect(document.body.textContent).not.toMatch(/block 0\b/)
    }
  })

  it('a refusal note is gone when a poll returns the payment with no hold', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      settleProposal.mockResolvedValue({ ok: false, error: 'x', stillHeld: true, reason: 'still_possible', untilHeight: 3500999 })
      mount()
      fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
      await screen.findByText(/3500999/)
      getProposalDetail.mockResolvedValue({ proposal: ready, lines: [] })
      await vi.advanceTimersByTimeAsync(8100)
      await waitFor(() => expect(sendBtn()).toBeTruthy())
      expect(screen.queryByText(/3500999/)).toBeNull()
    } finally { vi.useRealTimers() }
  })

  it('a 200 with a txid and no record error does not say the record was not saved, and one with it does', async () => {
    settleProposal.mockResolvedValue({ ok: true, txid: TXID })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
    await waitFor(() => expect(toasts.ok).toHaveBeenCalledWith(en('toast.foundOnNetwork')))
    expect(screen.queryByText(en('proposal.sentNotRecorded'))).toBeNull()
    cleanup()
    toasts.ok.mockReset()
    settleProposal.mockResolvedValue({ ok: true, txid: TXID, recordError: 'x' })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
    expect(await screen.findByText(en('proposal.sentNotRecorded'))).toBeTruthy()
  })

  it('a send found mined moves focus to the confirmation', async () => {
    settleProposal.mockResolvedValue({ ok: true, proposal: { ...ready, state: 'sent', txid: TXID }, txid: TXID })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
    await waitFor(() => expect(document.activeElement?.className).toMatch(/confirm/))
    expect(document.activeElement?.getAttribute('tabindex')).toBe('-1')
  })

  it('the plan-unreadable screen shows the note a check leaves, and takes focus to it', async () => {
    const noPlan = { ...held, to_address: null, value_zat: 0 }
    getProposalDetail.mockResolvedValue({ proposal: noPlan, lines: [] })
    settleProposal.mockResolvedValue({ ok: true, proposal: { ...noPlan, send_pending: undefined } })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
    const line = await screen.findByText(en('proposal.settledClosed'))
    await waitFor(() => expect(document.activeElement).toBe(line))
    // This screen has no Send, so it never promises one.
    expect(document.body.textContent).not.toMatch(/send it again/i)
  })

  describe('a deadline that passes while the screen is open', () => {
    const soon = () => ({ ...ready, expiry_unix: Math.floor(Date.now() / 1000) + 60 })
    const later = (ms: number) => vi.spyOn(Date, 'now').mockReturnValue(Date.now() + ms)
    afterEach(() => vi.restoreAllMocks())

    it('Send follows the deadline when the confirmation is answered', async () => {
      getProposalDetail.mockResolvedValue({ proposal: soon(), lines: [] })
      mount()
      fireEvent.click(await screen.findByRole('button', { name: en('proposal.signSendPayment') }))
      const confirm = await screen.findByRole('button', { name: en('proposal.confirmSend') })
      later(120_000)
      fireEvent.click(confirm)
      await waitFor(() => expect(screen.queryByRole('button', { name: en('proposal.confirmSend') })).toBeNull())
      expect(sendProposal).not.toHaveBeenCalled()
      expect(await screen.findByText(en('proposal.pastDeadline'))).toBeTruthy()
    })

    it('Send follows the deadline when the button is pressed', async () => {
      getProposalDetail.mockResolvedValue({ proposal: soon(), lines: [] })
      mount()
      const btn = await screen.findByRole('button', { name: en('proposal.signSendPayment') })
      later(120_000)
      fireEvent.click(btn)
      expect(screen.queryByRole('button', { name: en('proposal.confirmSend') })).toBeNull()
      expect(sendProposal).not.toHaveBeenCalled()
      expect(await screen.findByText(en('proposal.pastDeadline'))).toBeTruthy()
    })

    // The screen's clock is the device's: these three drive it with fake timers and a stepped system time.
    const BASE = Date.UTC(2026, 11, 22, 12, 0, 0)
    const at = (expiry: number, extra: object = {}) => ({ ...ready, expiry_unix: expiry, ...extra })
    const confirmBtn = () => screen.queryByRole('button', { name: en('proposal.confirmSend') })
    const openDialog = async (expiry: number) => {
      getProposalDetail.mockImplementation(async () => ({ proposal: at(expiry), lines: [] }))
      mount()
      fireEvent.click(await screen.findByRole('button', { name: en('proposal.signSendPayment') }))
      await waitFor(() => expect(confirmBtn()).toBeTruthy())
    }
    afterEach(() => { vi.useRealTimers() })

    it('the confirmation does not come back by itself when the device clock steps back', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      vi.setSystemTime(BASE)
      await openDialog(BASE / 1000 + 30)
      await vi.advanceTimersByTimeAsync(31_500)
      expect(confirmBtn()).toBeNull()
      vi.setSystemTime(BASE + 10_000)
      await vi.advanceTimersByTimeAsync(9_000)
      await waitFor(() => expect(sendBtn()).toBeTruthy())
      expect(confirmBtn()).toBeNull()
      expect(sendProposal).not.toHaveBeenCalled()
    })

    it('the confirmation does not come back by itself when a hold clears', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      vi.setSystemTime(BASE)
      const expiry = BASE / 1000 + 3600
      await openDialog(expiry)
      getProposalDetail.mockImplementation(async () => ({ proposal: at(expiry, { send_pending: { txid: null, unreadable: false } }), lines: [] }))
      await vi.advanceTimersByTimeAsync(8100)
      await waitFor(() => expect(screen.queryByRole('button', { name: en('proposal.checkNetwork') })).toBeTruthy())
      expect(confirmBtn()).toBeNull()
      getProposalDetail.mockImplementation(async () => ({ proposal: at(expiry), lines: [] }))
      await vi.advanceTimersByTimeAsync(8100)
      await waitFor(() => expect(sendBtn()).toBeTruthy())
      expect(confirmBtn()).toBeNull()
      expect(sendProposal).not.toHaveBeenCalled()
    })

    it('Send follows the deadline on an open screen with nothing else to read', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      vi.setSystemTime(BASE)
      const expiry = BASE / 1000 + 30
      // Every poll fails and the balance is the same object each time, so only the deadline timer can re-render.
      let first = true
      getProposalDetail.mockImplementation(async () => { if (first) { first = false; return { proposal: at(expiry), lines: [] } } return null })
      getVault.mockResolvedValue(null)
      mount()
      await screen.findByRole('button', { name: en('proposal.signSendPayment') })
      // The deadline second itself still belongs to the approval: Send stands through it.
      await vi.advanceTimersByTimeAsync(30_500)
      expect(sendBtn()).toBeTruthy()
      // One second on, before the next read at 32 s: only the deadline timer can have hidden Send.
      await vi.advanceTimersByTimeAsync(1_000)
      await waitFor(() => expect(sendBtn()).toBeNull(), { timeout: 300 })
      expect(screen.queryByText(en('proposal.pastDeadline'))).toBeTruthy()
    })

    it('Validate follows the deadline too', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      vi.setSystemTime(BASE)
      const expiry = BASE / 1000 + 60
      getProposalDetail.mockImplementation(async () => ({ proposal: at(expiry), lines: [] }))
      mount()
      const dry = await screen.findByRole('button', { name: en('proposal.validateBtn') })
      vi.setSystemTime(BASE + 61_000)
      fireEvent.click(dry)
      await vi.advanceTimersByTimeAsync(0)
      expect(sendProposal).not.toHaveBeenCalled()
    })

    it('focus stays where it was when Send goes away and it was not on Send', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      vi.setSystemTime(BASE)
      getProposalDetail.mockImplementation(async () => ({ proposal: at(BASE / 1000 + 30), lines: [] }))
      mount()
      await screen.findByRole('button', { name: en('proposal.signSendPayment') })
      expect(document.activeElement).toBe(document.body)
      await vi.advanceTimersByTimeAsync(31_000)
      const note = await screen.findByText(en('proposal.pastDeadline'))
      expect(sendBtn()).toBeNull()
      expect(document.activeElement).not.toBe(note)
    })

    it('focus moves to the note when it was in the confirmation as Send goes away', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      vi.setSystemTime(BASE)
      await openDialog(BASE / 1000 + 30)
      confirmBtn()!.focus()
      await vi.advanceTimersByTimeAsync(31_000)
      const note = await screen.findByText(en('proposal.pastDeadline'))
      await waitFor(() => expect(document.activeElement).toBe(note))
    })

    it('when Send goes away at the deadline, focus moves to the past-deadline note', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      try {
        getProposalDetail.mockImplementation(async () => ({ proposal: { ...soon(), expiry_unix: expiry }, lines: [] }))
        const expiry = Math.floor(Date.now() / 1000) + 30
        mount()
        const btn = await screen.findByRole('button', { name: en('proposal.signSendPayment') })
        btn.focus()
        expect(document.activeElement).toBe(btn)
        await vi.advanceTimersByTimeAsync(31_000)
        const note = await screen.findByText(en('proposal.pastDeadline'))
        expect(sendBtn()).toBeNull()
        await waitFor(() => expect(document.activeElement).toBe(note))
      } finally { vi.useRealTimers() }
    })
  })

  it('a past-deadline payment shows the same word on its screen as the list gives it, and no cost block', async () => {
    getProposalDetail.mockResolvedValue({ proposal: pastDeadline, lines: [] })
    mount()
    await screen.findByText(en('proposal.pastDeadline'))
    const { stateKeyOf } = await import('./desk')
    expect(document.querySelector('.stamp')!.textContent).toBe(en('stamp.expired'))
    expect(en(stateKeyOf(pastDeadline as never))).toBe(en('state.expired'))
    expect(document.querySelector('.stamp')!.className).toMatch(/st-expired/)
    expect(document.querySelector('.p-cost')).toBeNull()
  })

  describe('notes beside the buttons', () => {
    it('no committed frame shows a refusal note beside Send', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const seen: string[] = []
      try {
        settleProposal.mockResolvedValue({ ok: false, error: 'x', stillHeld: true, reason: 'still_possible', untilHeight: 3500999 })
        mount()
        fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
        await screen.findByText(/3500999/)
        const watch = new MutationObserver(() => { if (sendBtn() && document.body.textContent!.includes('3500999')) seen.push('both') })
        watch.observe(document.body, { childList: true, subtree: true, characterData: true })
        getProposalDetail.mockResolvedValue({ proposal: { ...ready }, lines: [] })
        await vi.advanceTimersByTimeAsync(8100)
        await waitFor(() => expect(sendBtn()).toBeTruthy())
        watch.disconnect()
        expect(seen).toEqual([])
      } finally { vi.useRealTimers() }
    })

    it('Send clears the note, so "send it again" never sits under the held-send notice', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      try {
        settleProposal.mockResolvedValue({ ok: true, proposal: ready })
        sendProposal.mockResolvedValue({ ok: false, error: 'x' })
        mount()
        fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
        await screen.findByText(en('proposal.settledDead'))
        fireEvent.click(await screen.findByRole('button', { name: en('proposal.signSendPayment') }))
        fireEvent.click(await screen.findByRole('button', { name: en('proposal.confirmSend') }))
        await waitFor(() => expect(sendProposal).toHaveBeenCalled())
        getProposalDetail.mockResolvedValue({ proposal: { ...held }, lines: [] })
        await vi.advanceTimersByTimeAsync(8100)
        await screen.findByText(en('proposal.sendPending'))
        expect(screen.queryByText(en('proposal.settledDead'))).toBeNull()
      } finally { vi.useRealTimers() }
    })

    it('a released note stays when a poll returns the payment with no hold: only a refusal belongs to a hold', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      try {
        settleProposal.mockResolvedValue({ ok: true, proposal: ready })
        mount()
        fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
        await screen.findByText(en('proposal.settledDead'))
        getProposalDetail.mockResolvedValue({ proposal: { ...ready }, lines: [] })
        await vi.advanceTimersByTimeAsync(8100)
        await waitFor(() => expect(sendBtn()).toBeTruthy())
        expect(screen.getByText(en('proposal.settledDead'))).toBeTruthy()
      } finally { vi.useRealTimers() }
    })

    it('a check that closed the send but could not read the payment back says to reload', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      try {
        settleProposal.mockResolvedValue({ ok: true, unread: true })
        mount()
        fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
        await screen.findByText(en('proposal.settledUnread'))
      } finally { vi.useRealTimers() }
    })

    it('a released note is worded again when the deadline passes: it never promises Send beside the past-deadline text', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      try {
        const expiry = Math.floor(Date.now() / 1000) + 60
        settleProposal.mockResolvedValue({ ok: true, proposal: { ...ready, expiry_unix: expiry } })
        getProposalDetail.mockResolvedValue({ proposal: { ...held, expiry_unix: expiry }, lines: [] })
        mount()
        fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
        await screen.findByText(en('proposal.settledDead'))
        getProposalDetail.mockImplementation(async () => ({ proposal: { ...ready, expiry_unix: expiry }, lines: [] }))
        await vi.advanceTimersByTimeAsync(70_000)
        await screen.findByText(en('proposal.settledPastDeadline'))
        expect(screen.queryByText(en('proposal.settledDead'))).toBeNull()
        expect(screen.queryByText(en('proposal.pastDeadline'))).toBeNull()
      } finally { vi.useRealTimers() }
    })
  })

  describe('a payment past its deadline, read on the screen', () => {
    const BASE = Date.UTC(2026, 11, 22, 12, 0, 0)
    const at = (expiry: number) => ({ ...ready, expiry_unix: expiry })
    afterEach(() => { vi.useRealTimers() })

    it('focus is not moved to the deadline note when it left Send by a click elsewhere', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      vi.setSystemTime(BASE)
      getProposalDetail.mockImplementation(async () => ({ proposal: at(BASE / 1000 + 30), lines: [] }))
      mount()
      const btn = await screen.findByRole('button', { name: en('proposal.signSendPayment') })
      btn.focus()
      btn.blur()
      fireEvent.pointerDown(document.querySelector('main') ?? document.body)
      await vi.advanceTimersByTimeAsync(31_000)
      const note = await screen.findByText(en('proposal.pastDeadline'))
      expect(sendBtn()).toBeNull()
      expect(document.activeElement).not.toBe(note)
    })

    it('focus is not moved to the deadline note when it left Send for another control', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      vi.setSystemTime(BASE)
      getProposalDetail.mockImplementation(async () => ({ proposal: at(BASE / 1000 + 30), lines: [] }))
      mount()
      const btn = await screen.findByRole('button', { name: en('proposal.signSendPayment') })
      btn.focus()
      const other = [...document.querySelectorAll('a,button')].find((e) => !e.closest('[data-send-area]') && !e.closest('.modal-overlay')) as HTMLElement
      other.focus()
      await vi.advanceTimersByTimeAsync(31_000)
      const note = await screen.findByText(en('proposal.pastDeadline'))
      expect(document.activeElement).not.toBe(note)
    })

    it('a ready payment past its deadline at mount is stamped expired with no closing box, no trail step and one note', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      vi.setSystemTime(BASE)
      getProposalDetail.mockImplementation(async () => ({ proposal: at(BASE / 1000 - 3600), lines: [] }))
      mount()
      await screen.findByText(en('proposal.pastDeadline'))
      expect(document.querySelector('.stamp')!.textContent).toBe(en('stamp.expired'))
      expect(document.body.textContent).not.toMatch(/passed without reaching quorum/)
      expect(document.querySelectorAll('.st.on').length).toBe(0)
      expect(sendBtn()).toBeNull()
      expect(screen.queryByRole('button', { name: en('proposal.validateBtn') })).toBeNull()
    })

    for (const byEpoch of [false, true]) {
      it(`a released check (needs a new signature: ${byEpoch}) and then the deadline leave one status line, with no promise to send`, async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        vi.setSystemTime(BASE)
        const expiry = BASE / 1000 + 60
        settleProposal.mockResolvedValue({ ok: true, proposal: at(expiry), byEpoch, heldUntil: byEpoch ? 3500999 : 0 })
        getProposalDetail.mockImplementation(async () => ({ proposal: { ...at(expiry), send_pending: { txid: TXID, unreadable: false } }, lines: [] }))
        mount()
        fireEvent.click(await screen.findByRole('button', { name: en('proposal.checkNetwork') }))
        await waitFor(() => expect(sendBtn()).toBeTruthy())
        getProposalDetail.mockImplementation(async () => ({ proposal: at(expiry), lines: [] }))
        await vi.advanceTimersByTimeAsync(70_000)
        const lines = [...document.querySelectorAll('[role="status"]')].map((e) => e.textContent ?? '').filter((x) => /deadline|signature|mined/.test(x))
        expect(sendBtn()).toBeNull()
        expect(lines.length).toBe(1)
        expect(document.body.textContent).not.toMatch(/send it again/i)
        expect(document.body.textContent).not.toMatch(/needs a new signature/i)
      })
    }
  })

  it('the checking label uses a real ellipsis in both languages', async () => {
    const { ptBR } = await import('./i18n/pt-BR')
    for (const d of [dict, ptBR] as Record<string, string>[]) {
      expect(d['proposal.checkingNetwork']).toMatch(/…$/)
      expect(d['proposal.checkingNetwork']).not.toMatch(/\.\.\./)
    }
  })
})
