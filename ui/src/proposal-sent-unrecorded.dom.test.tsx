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

// A send through the local bridge that went out, answered with a txid while the proposal still reads
// as it did before (its record could not be written, or could not be read back): the screen shows
// the payment as sent, with its txid, and says the record is missing, instead of staying on Ready.

const getProposalDetail = vi.hoisted(() => vi.fn())
const getProposals = vi.hoisted(() => vi.fn())
const getVault = vi.hoisted(() => vi.fn())
const getBalance = vi.hoisted(() => vi.fn())
const readTransactions = vi.hoisted(() => vi.fn())
const sendProposal = vi.hoisted(() => vi.fn())
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()), getProposalDetail, getProposals, getVault, getBalance, readTransactions, sendProposal, IS_NET: false,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
const readableNow = vi.hoisted(() => ({ v: true }))
vi.mock('./vault-readable', async (orig) => ({ ...(await orig<typeof import('./vault-readable')>()), useVaultReadable: () => readableNow.v }))
vi.mock('./VaultSigner', () => ({ useVaultSigner: () => ({ open: () => {} }) }))
vi.mock('./toast', () => ({ useToast: () => ({ ok: () => {}, err: () => {}, warn: () => {}, info: () => {} }) }))

const { default: Proposal } = await import('./screens/Proposal')

const TXID = 'b0'.repeat(32)
const payment = withStances({
  id: 'p1', vault_id: 'v', kind: 'payment', proposer: 'Alice', is_public: false, approvals: ['Alice', 'Bob'], refusals: [],
  approvals_count: 2, state: 'ready', created_at: 1759300000, memo: null, to_address: U1[0], value_zat: 1000, value_zec: '0.00001',
})

const tree = () => (
  <MemoryRouter initialEntries={[{ pathname: '/proposal', state: { id: 'p1' } }]}><I18nProvider><Proposal /></I18nProvider></MemoryRouter>
)
const mount = () => render(tree())
const sendForReal = async () => {
  fireEvent.click(await screen.findByRole('button', { name: en('proposal.signSendPayment') }))
  fireEvent.click(await screen.findByRole('button', { name: en('proposal.confirmSend') }))
  await waitFor(() => expect(sendProposal).toHaveBeenCalledWith('p1', false))
}

// Lets an answer land and be drawn before the screen is read: a check that something did NOT change
// passes for nothing if the screen has not been drawn again yet.
const settle = (land: () => void) => act(async () => { land(); await new Promise((r) => setTimeout(r, 20)) })

// A read of the proposal held open from before the send; `release` ends it with the given answer.
// The button is on the page before the poll's effect listens for focus, so one focus can be missed:
// focus is sent again until the read starts.
const lateRead = async () => {
  let release: (v: unknown) => void = () => {}
  const before = getProposalDetail.mock.calls.length
  getProposalDetail.mockImplementationOnce(() => new Promise((r) => { release = r }))
  await waitFor(() => {
    fireEvent(window, new Event('focus'))
    expect(getProposalDetail.mock.calls.length).toBeGreaterThan(before)
  })
  return (v: unknown) => release(v)
}

describe('proposal: a send that went out but was not recorded', () => {
  beforeEach(() => {
    localStorage.setItem('konclave.locale', 'en')
    forgetPlansForTests()
    getVault.mockResolvedValue({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [{ name: 'Alice' }, { name: 'Bob' }, { name: 'Carol' }], group_pubkey: 'v', orchard_address: 'u1x' })
    getBalance.mockResolvedValue({ configured: true, spendable_zat: 500000000, total_zat: 500000000, chain_tip_height: 3500120 })
    readTransactions.mockResolvedValue([])
    getProposals.mockResolvedValue([payment])
    // Reset first: an answer a failed test left queued must not reach the next one.
    getProposalDetail.mockReset().mockResolvedValue({ proposal: payment, lines: [] })
  })
  afterEach(() => { cleanup(); localStorage.clear(); readableNow.v = true })

  it('the proposal still reads ready and the record error is named: sent, with its txid and the warning', async () => {
    sendProposal.mockReset().mockResolvedValue({ ok: true, dryRun: false, txid: TXID, proposal: payment, recordError: 'proposal record: disk full' })
    mount()
    await sendForReal()
    expect(await screen.findByText(TXID)).toBeTruthy()
    expect(screen.getByText(en('proposal.sentNotRecorded'))).toBeTruthy()
    expect(screen.queryByRole('button', { name: en('proposal.signSendPayment') })).toBeNull()
  })

  it('a txid with no proposal: sent, with its txid and the warning', async () => {
    sendProposal.mockReset().mockResolvedValue({ ok: true, dryRun: false, txid: TXID })
    mount()
    await sendForReal()
    expect(await screen.findByText(TXID)).toBeTruthy()
    expect(screen.getByText(en('proposal.sentNotRecorded'))).toBeTruthy()
    expect(screen.queryByRole('button', { name: en('proposal.signSendPayment') })).toBeNull()
  })

  it('pair: a recorded send shows the txid and no warning', async () => {
    const sent = { ...payment, state: 'sent', txid: TXID }
    sendProposal.mockReset().mockResolvedValue({ ok: true, dryRun: false, txid: TXID, proposal: sent })
    mount()
    await sendForReal()
    expect(await screen.findByText(TXID)).toBeTruthy()
    expect(screen.queryByText(en('proposal.sentNotRecorded'))).toBeNull()
  })

  it('a 200 with neither a txid nor a sent proposal is not shown as ready: the careful wording', async () => {
    sendProposal.mockReset().mockResolvedValue({ ok: true, dryRun: false })
    mount()
    await sendForReal()
    expect(await screen.findByText(en('error.sendUnclear'))).toBeTruthy()
  })

  it('a proposal already marked sent, with a record error: the warning is still said', async () => {
    const sent = { ...payment, state: 'sent', txid: TXID }
    sendProposal.mockReset().mockResolvedValue({ ok: true, dryRun: false, proposal: sent, recordError: 'send record: disk full' })
    mount()
    await sendForReal()
    expect(await screen.findByText(TXID)).toBeTruthy()
    expect(screen.getByText(en('proposal.sentNotRecorded'))).toBeTruthy()
  })

  it('a practice run is decided by what was asked: an answer with a txid is not shown as sent', async () => {
    sendProposal.mockReset().mockResolvedValue({ ok: true, dryRun: false, txid: TXID, sighash: 'ab', proposal: { ...payment, state: 'sent', txid: TXID }, recordError: 'x' })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: en('proposal.validateBtn') }))
    await waitFor(() => expect(sendProposal).toHaveBeenCalledWith('p1', true))
    expect(await screen.findByText(en('proposal.dryOkPre'), { exact: false })).toBeTruthy()
    expect(screen.queryByText(TXID)).toBeNull()
    expect(screen.queryByText(en('proposal.sentNotRecorded'))).toBeNull()
    expect(screen.getByRole('button', { name: en('proposal.signSendPayment') })).toBeTruthy()
  })

  it('a real send answered as a practice run is unclear, never a practice run', async () => {
    sendProposal.mockReset().mockResolvedValue({ ok: true, dryRun: true, sighash: 'ab' })
    mount()
    await sendForReal()
    expect(await screen.findByText(en('error.sendUnclear'))).toBeTruthy()
    expect(screen.queryByText(en('proposal.dryOkPre'), { exact: false })).toBeNull()
  })

  it('a read that started before the send and ends after it does not put the payment back on ready', async () => {
    mount()
    await screen.findByRole('button', { name: en('proposal.signSendPayment') })
    const release = await lateRead()
    sendProposal.mockReset().mockResolvedValue({ ok: true, dryRun: false, txid: TXID, proposal: payment, recordError: 'proposal record: disk full' })
    await sendForReal()
    expect(await screen.findByText(TXID)).toBeTruthy()
    await settle(() => release({ proposal: payment, lines: [] }))
    expect(screen.getByText(TXID)).toBeTruthy()
    expect(screen.queryByRole('button', { name: en('proposal.signSendPayment') })).toBeNull()
  })

  it('a real send answered as a practice run, with a txid, is still unclear and shows no txid', async () => {
    sendProposal.mockReset().mockResolvedValue({ ok: true, dryRun: true, txid: TXID, sighash: 'ab', proposal: { ...payment, state: 'sent', txid: TXID } })
    mount()
    await sendForReal()
    expect(await screen.findByText(en('error.sendUnclear'))).toBeTruthy()
    expect(screen.queryByText(TXID)).toBeNull()
  })

  it('a late read does not undo a send that was recorded either', async () => {
    mount()
    await screen.findByRole('button', { name: en('proposal.signSendPayment') })
    const release = await lateRead()
    sendProposal.mockReset().mockResolvedValue({ ok: true, dryRun: false, txid: TXID, proposal: { ...payment, state: 'sent', txid: TXID } })
    await sendForReal()
    expect(await screen.findByText(TXID)).toBeTruthy()
    await settle(() => release({ proposal: payment, lines: [] }))
    expect(screen.queryByRole('button', { name: en('proposal.signSendPayment') })).toBeNull()
  })

  it('a late read that says the payment is confirmed is still shown', async () => {
    mount()
    await screen.findByRole('button', { name: en('proposal.signSendPayment') })
    const release = await lateRead()
    sendProposal.mockReset().mockResolvedValue({ ok: true, dryRun: false, txid: TXID, proposal: payment, recordError: 'proposal record: disk full' })
    await sendForReal()
    expect(await screen.findByText(TXID)).toBeTruthy()
    expect(document.querySelector('.stamp.st-confirmed')).toBeNull()
    release({ proposal: { ...payment, state: 'confirmed', txid: TXID }, lines: [] })
    await waitFor(() => expect(document.querySelector('.stamp.st-confirmed')).not.toBeNull())
  })

  it('an answer that says confirmed, with a record error, stays confirmed', async () => {
    sendProposal.mockReset().mockResolvedValue({ ok: true, dryRun: false, proposal: { ...payment, state: 'confirmed', txid: TXID }, recordError: 'send record: disk full' })
    mount()
    await sendForReal()
    expect(await screen.findByText(TXID)).toBeTruthy()
    expect(document.querySelector('.stamp.st-confirmed')).not.toBeNull()
  })

  it('reading the proposal again after a lock and unlock does not undo the send either', async () => {
    sendProposal.mockReset().mockResolvedValue({ ok: true, dryRun: false, txid: TXID, proposal: payment, recordError: 'proposal record: disk full' })
    const view = mount()
    await sendForReal()
    expect(await screen.findByText(TXID)).toBeTruthy()
    let release: (v: unknown) => void = () => {}
    const before = getProposalDetail.mock.calls.length
    getProposalDetail.mockImplementationOnce(() => new Promise((r) => { release = r }))
    readableNow.v = false
    view.rerender(tree())
    readableNow.v = true
    view.rerender(tree())
    await waitFor(() => expect(getProposalDetail.mock.calls.length).toBeGreaterThan(before))
    await settle(() => release({ proposal: payment, lines: [] }))
    expect(screen.getByText(TXID)).toBeTruthy()
    expect(screen.queryByRole('button', { name: en('proposal.signSendPayment') })).toBeNull()
  })
})
