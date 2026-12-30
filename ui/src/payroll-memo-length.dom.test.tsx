// @vitest-environment jsdom
// The bridge has the browser's IndexedDB: an empty vault list, not a broken one.
import 'fake-indexeddb/auto'
// #294: a payroll memo longer than the 512 bytes the network carries was accepted on the screen and
// failed at the send, after the vault had approved it. The line says it now, and Send stays closed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { mockFeeEstimate } from './fee-estimate-mock'
import { T1, U1 } from './test-addresses'

const createPayroll = vi.hoisted(() => vi.fn())
vi.mock('./fee-estimate', async (orig) => ({
  ...(await orig<typeof import('./fee-estimate')>()),
  useFeeEstimate: () => ({ state: 'ready', estimate: (d: number) => mockFeeEstimate(d) }),
}))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  actingAs: async () => ({ ok: true, seat: 0, name: 'Alice' }),
  createPayroll,
  health: async () => true,
  getBeneficiaries: async () => [],
  getLedger: async () => [],
  getVault: async () => ({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [{ name: 'Alice' }], group_pubkey: 'v', orchard_address: 'u1x' }),
  readBalance: async () => ({ configured: true, spendable_zat: 500000000, total_zat: 500000000 }),
  previewPayroll: async () => null,
  getProposals: async () => [],
  getProposalDetail: async () => null,
  IS_NET: false,
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))
vi.mock('./toast', () => ({ useToast: () => ({ ok: () => {}, err: () => {}, warn: () => {}, info: () => {} }) }))

const { default: NewPayroll, rowIssue } = await import('./screens/NewPayroll')
const { humanError, proposalFailure, setSelectedVault } = await import('./api')
const { readReply } = await import('./send-outcome')
const { panelStep } = await import('./send-preflight')
const { draftKey } = await import('./payroll-draft')

const row = (memo: string, over = {}) => ({ label: 'Ana', address: U1[0], value: '0.001', memo, ...over })
const LONG = 'payroll.issueMemoLong'
const words = (en as Record<string, string>)[LONG]!

describe('the length of a payroll memo is a rule of the line', () => {
  it('counts bytes: 512 fit, 513 do not, and an accented letter is two', () => {
    expect(rowIssue(row('a'.repeat(512)))).toBeNull()
    expect(rowIssue(row('a'.repeat(513)))).toBe(LONG)
    expect(rowIssue(row('é'.repeat(256)))).toBeNull()
    expect(rowIssue(row('é'.repeat(257)))).toBe(LONG)
  })

  it('counts the memo as it is sent, spaces at the ends included', () => {
    expect(rowIssue(row(' '.repeat(513)))).toBe(LONG)
  })

  it('has its words in both languages', () => {
    for (const d of [en, ptBR] as Record<string, string>[]) {
      expect(d[LONG]).toContain('512')
      expect(d['error.memoTooLong']).toContain('512')
    }
  })
})

describe("the coordinator's refusal of a long memo", () => {
  it('is worded from its code, not from the English sentence', () => {
    const t = (k: string) => k
    const f = proposalFailure({ status: 400, error: 'memo is 600 bytes; the maximum is 512', reason: 'memo_too_long' } as never)
    expect(f).toMatchObject({ ok: false, error: 'memo_too_long' })
    expect(humanError(t, 'memo_too_long', 'memo is 600 bytes; the maximum is 512')).toBe('error.memoTooLong')
  })
})

describe('a stored proposal with a long memo, refused at the send', () => {
  it('ends as not sent, in the words of the member', () => {
    const end = readReply({ error: 'memo is 600 bytes; the maximum is 512', reason: 'memo_too_long' })
    expect(end).toMatchObject({ kind: 'not-sent', memoTooLong: true })
    expect(panelStep(end, ((k: string) => k) as never, 0, ['a'.repeat(513)])).toMatchObject({ do: 'fail', text: 'error.memoTooLong' })
  })

  it('counts every approved memo, in bytes', () => {
    const end = readReply({ error: 'memo is 514 bytes; the maximum is 512', reason: 'memo_too_long' })
    const key = ((k: string) => k) as never
    const fail = { do: 'fail', text: 'error.memoTooLong' }
    expect(panelStep(end, key, 0, ['é'.repeat(257)])).toMatchObject(fail)
    expect(panelStep(end, key, 0, ['é'.repeat(256)])).toEqual({ do: 'resolve' })
    expect(panelStep(end, key, 0, ['ok', null, 'a'.repeat(513)])).toMatchObject(fail)
  })

  it('counts the memos too when the code comes as the error itself, with no reason', () => {
    const end = readReply({ error: 'memo_too_long' })
    const key = ((k: string) => k) as never
    expect(panelStep(end, key, 0, ['hi'])).toEqual({ do: 'resolve' })
    expect(panelStep(end, key, 0, ['a'.repeat(513)])).toMatchObject({ do: 'fail', text: 'error.memoTooLong' })
  })

  it('with no approved memo over the limit, the ending comes from the record of the payment', () => {
    const end = readReply({ error: 'memo is 600 bytes; the maximum is 512', reason: 'memo_too_long' })
    const t = ((k: string) => k) as never
    expect(panelStep(end, t, 0, ['a'.repeat(512)])).toEqual({ do: 'resolve' })
    expect(panelStep(end, t, 0)).toEqual({ do: 'resolve' })
  })
})

describe('the payroll screen', () => {
  beforeEach(() => { localStorage.clear(); localStorage.setItem('konclave.locale', 'en'); setSelectedVault('v'); createPayroll.mockReset() })
  // A mount writes the draft asynchronously: let it land before the next test clears the storage.
  afterEach(async () => { cleanup(); await new Promise((r) => setTimeout(r, 80)) })

  const mountWith = async (rows: object[]) => {
    localStorage.setItem(draftKey('v'), JSON.stringify({ rows, description: '' }))
    const r = render(<MemoryRouter><I18nProvider><NewPayroll /></I18nProvider></MemoryRouter>)
    await waitFor(() => expect(r.container.querySelectorAll('.plr-line').length).toBe(rows.length))
    return r.container
  }
  const memoOf = (c: HTMLElement, i: number) => c.querySelectorAll<HTMLInputElement>('input.plr-memo')[i]!
  const send = () => screen.getByRole<HTMLButtonElement>('button', { name: en['payroll.submitBtn'] })

  it('shows the count, names the problem on the memo, and opens again when it is shortened', async () => {
    const c = await mountWith([row('ok'), row('é'.repeat(257), { address: U1[1] })])
    const memo = memoOf(c, 1)
    expect(screen.getByText('514 of 512')).toBeTruthy()
    expect(screen.getByText('2 of 512')).toBeTruthy()
    expect(screen.getByText(words)).toBeTruthy()
    expect(memo.getAttribute('aria-invalid')).toBe('true')
    const described = memo.getAttribute('aria-describedby')!.split(' ').map((id) => c.querySelector(`#${id}`)?.textContent)
    expect(described).toContain('514 of 512')
    expect(described).toContain(words)
    expect(memoOf(c, 0).getAttribute('aria-invalid')).toBeNull()
    // The recipient and the amount are right: neither is marked nor described by the memo's problem.
    const other = c.querySelectorAll('.plr-line')[1]!.querySelectorAll('input:not(.plr-memo)')
    expect(other.length).toBeGreaterThan(0)
    other.forEach((f) => expect(f.getAttribute('aria-describedby') ?? '').not.toContain('plr-issue'))
    expect(c.querySelectorAll('input.plr-val')[1]!.getAttribute('aria-invalid')).toBeNull()
    expect(send().disabled).toBe(true)
    fireEvent.click(send())
    expect(createPayroll).not.toHaveBeenCalled()

    fireEvent.change(memo, { target: { value: 'é'.repeat(256) } })
    expect(screen.getByText('512 of 512')).toBeTruthy()
    expect(memo.getAttribute('aria-invalid')).toBeNull()
    await waitFor(() => expect(send().disabled).toBe(false))
  })

  it('marks a long memo even while the line is about another field', async () => {
    const c = await mountWith([row('a'.repeat(513), { value: '' })])
    // One line is also what an empty form has: wait for the draft's.
    await waitFor(() => expect(memoOf(c, 0).value).toHaveLength(513))
    expect(memoOf(c, 0).getAttribute('aria-invalid')).toBe('true')
    expect(memoOf(c, 0).getAttribute('aria-describedby')).toBe('plr-memocount-0')
    expect(screen.queryByText(words)).toBeNull()
  })

  it('does not mark a blank line whose memo is only spaces', async () => {
    const c = await mountWith([row(' '.repeat(513), { label: '', address: '', value: '' })])
    await waitFor(() => expect(memoOf(c, 0).value).toHaveLength(513))
    expect(memoOf(c, 0).getAttribute('aria-invalid')).toBeNull()
  })

  it('does not mark the memo of a transparent destination, whose field is closed', async () => {
    const c = await mountWith([row('a'.repeat(513), { address: T1 })])
    await waitFor(() => expect(memoOf(c, 0).value).toHaveLength(513))
    expect(memoOf(c, 0).disabled).toBe(true)
    expect(memoOf(c, 0).getAttribute('aria-invalid')).toBeNull()
  })

  it('shows no count on a line with no memo', async () => {
    const c = await mountWith([row('')])
    expect(c.querySelector('.plr-memocount')).toBeNull()
  })
})
