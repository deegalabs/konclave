import { beforeEach, describe, expect, it, vi } from 'vitest'

// #591 on the wire. A device proposes under the name the COORDINATOR serves for the seat its share
// holds, and signs the proof for that same seat. It never proposes as another seat, and never under
// a name the coordinator did not serve ("member 2", this device's own roster, the first member).
const mem = new Map<string, string>()
if (typeof globalThis.localStorage === 'undefined' || !globalThis.localStorage?.setItem) {
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    clear: () => mem.clear(),
  })
}
const VAULT = 'a'.repeat(64)
localStorage.setItem('konclave.coord.mode', 'custom')
localStorage.setItem('konclave.coord.url', 'https://coordinator.invalid')
localStorage.setItem('konclave.selectedVault', VAULT)

const signed: { target: string; seat: number; action: string }[] = []
vi.mock('./device-key', async (orig) => ({
  ...(await orig<typeof import('./device-key')>()),
  signGovernanceWrite: (_kp: Uint8Array, _v: string, action: string, target: string, seat: number) => {
    signed.push({ action, target, seat })
    return { proof_seat: seat } as never
  },
}))
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))

let served: string[] | null = ['Ana', 'Bia']
let onMembersRead: (() => void) | null = null
const posts: { url: string; body: Record<string, unknown> }[] = []
const made = {
  id: 'p1', vault_id: VAULT, kind: 'payment', to: 'u1x', amount_zat: 1000000, memo: null,
  proposer: 'x', state: 'pending', approvals: [], refusals: [], threshold: 2, total: 2,
  created_at_unix: 1, expiry_unix: 0, txid: null,
}
vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
  if (init?.body) {
    posts.push({ url, body: JSON.parse(String(init.body)) })
    return new Response(JSON.stringify(made), { status: 200 })
  }
  if (String(url).includes('/api/vault/members')) {
    onMembersRead?.()
    return served === null ? new Response('{}', { status: 401 }) : new Response(JSON.stringify({ members: served }), { status: 200 })
  }
  return new Response('{}', { status: 404 })
})

const { actingAs, createProposal, createPayroll, voteProposal, humanError, ACTING_KEYS, IS_NET } = await import('./api')
const { en } = await import('./i18n/en')
const { setUnlockedShare, clearUnlockedShare } = await import('./session')

function unlockSeat(seat: number, myName?: string, roster: string[] = []) {
  const bundle = { kp: 'AA==', pubkeys: 'AA==', seat, n: 2, t: 2 }
  setUnlockedShare(VAULT, {
    groupKey: new Uint8Array(32), address: '', roster, myName, createdAt: 0,
    sealedShare: new TextEncoder().encode(JSON.stringify(bundle)),
  } as never)
}

const pay = { proposer: 'Alice', to_address: 'u1x', value_zec: '0.01' }
const lines = [{ address: 'u1x', value_zec: '0.01' }]

describe('acting as the seat this device holds (#591)', () => {
  beforeEach(() => { signed.length = 0; posts.length = 0; served = ['Ana', 'Bia']; onMembersRead = null; clearUnlockedShare(VAULT) })

  it('runs against the coordinator (the browser path)', () => { expect(IS_NET).toBe(true) })

  it('seat 2 with no myName acts as the served list\'s seat 2', async () => {
    unlockSeat(2)
    expect(await actingAs(VAULT)).toEqual({ ok: true, seat: 2, name: 'Bia' })
  })

  it('a stale myName does not decide: the seat does', async () => {
    unlockSeat(2, 'Ana')
    expect(await actingAs(VAULT)).toEqual({ ok: true, seat: 2, name: 'Bia' })
  })

  it('a locked device is told to unlock, and nothing is guessed', async () => {
    expect(await actingAs(VAULT)).toEqual({ ok: false, why: 'locked' })
  })

  it('a list that could not be read is not replaced by this device\'s own roster', async () => {
    unlockSeat(2, 'Bia', ['Ana', 'Bia'])
    served = null
    expect(await actingAs(VAULT)).toEqual({ ok: false, why: 'list-unread' })
  })

  it('a blank or missing position is no name, never "member 2"', async () => {
    unlockSeat(2, undefined, ['Ana', 'Bia'])
    served = ['Ana', '  ']
    expect(await actingAs(VAULT)).toEqual({ ok: false, why: 'no-seat-name' })
    served = []
    expect(await actingAs(VAULT)).toEqual({ ok: false, why: 'no-seat-name' })
  })

  it('returns the served name trimmed, nothing else normalised', async () => {
    unlockSeat(1)
    served = [' Ana ', 'Bia']
    expect(await actingAs(VAULT)).toEqual({ ok: true, seat: 1, name: 'Ana' })
  })

  it('a payment from seat 2 goes out as the served seat 2 and the proof names the same seat', async () => {
    unlockSeat(2)
    const res = await createProposal(VAULT, pay) // the screen's own name ("Alice") is not what is sent
    expect(res.ok).toBe(true)
    expect(posts.at(-1)!.body.proposer).toBe('Bia')
    expect(signed.at(-1)).toEqual({ action: 'propose', target: 'Bia', seat: 2 })
  })

  it('a payroll from seat 2 goes out as the served seat 2 and the proof names the same seat', async () => {
    unlockSeat(2)
    const res = await createPayroll(VAULT, 'Alice', lines)
    expect(res.ok).toBe(true)
    expect(posts.at(-1)!.body.proposer).toBe('Bia')
    expect(signed.at(-1)).toEqual({ action: 'propose', target: 'Bia', seat: 2 })
  })

  it('locked: no proposal is sent, and the reason is named', async () => {
    const a = await createProposal(VAULT, pay)
    const b = await createPayroll(VAULT, 'Alice', lines)
    expect(posts).toHaveLength(0)
    expect(a).toMatchObject({ ok: false, error: 'proposer unresolved', detail: 'locked' })
    expect(b).toMatchObject({ ok: false, error: 'proposer unresolved', detail: 'locked' })
  })

  it('list unread: refused, never "member 2" and never this device\'s roster', async () => {
    unlockSeat(2, 'Bia', ['Ana', 'Bia'])
    served = null
    const a = await createProposal(VAULT, pay)
    const b = await createPayroll(VAULT, 'Bia', lines)
    expect(posts).toHaveLength(0)
    expect(a).toMatchObject({ ok: false, detail: 'list-unread' })
    expect(b).toMatchObject({ ok: false, detail: 'list-unread' })
  })

  it('an unnamed seat is refused before anything is sent', async () => {
    unlockSeat(2)
    served = ['Ana', '']
    expect(await createProposal(VAULT, pay)).toMatchObject({ ok: false, detail: 'no-seat-name' })
    expect(posts).toHaveLength(0)
  })

  // The share can change between the read that named the proposer and the proof (another tab locks
  // or re-unlocks). A write then goes out under a name this seat does not hold, and an unsigned one
  // is accepted by a vault without signed actions: it is refused instead.
  it('a device whose seat changed after the name was read sends nothing, payment and payroll', async () => {
    for (const make of [() => createProposal(VAULT, pay), () => createPayroll(VAULT, 'Alice', lines)]) {
      unlockSeat(2)
      onMembersRead = () => unlockSeat(1)
      const res = await make()
      expect(res).toMatchObject({ ok: false, error: 'proposer unresolved' })
      expect(posts).toHaveLength(0)
    }
  })
})

// #660: the vote is a write that carries a name too, and it read the device's stored `myName`. After a
// rename on another device that is the old name, and the coordinator refused the vote as not this
// seat's. It now goes through the same reader as a proposal.
describe('a vote goes out under the seat\'s served name (#660)', () => {
  beforeEach(() => { signed.length = 0; posts.length = 0; served = ['Ana', 'Bia']; onMembersRead = null; clearUnlockedShare(VAULT) })

  it('renamed on another device: the stored old name is not sent, the served one is, and the proof is this seat\'s', async () => {
    unlockSeat(2, 'Bia')
    served = ['Ana', 'Beatriz']
    for (const approve of [true, false]) {
      expect((await voteProposal(VAULT, 'p1', approve)).ok).toBe(true)
      expect(posts.at(-1)!.body.member).toBe('Beatriz')
      expect(signed.at(-1)).toEqual({ action: approve ? 'approve' : 'refuse', target: 'p1', seat: 2 })
    }
  })

  it('locked, list unread, unnamed seat, or a seat that changed: no vote is sent, and the reason is named', async () => {
    expect(await voteProposal(VAULT, 'p1', true)).toMatchObject({ ok: false, error: 'proposer unresolved', detail: 'locked' })
    unlockSeat(2); served = null
    expect(await voteProposal(VAULT, 'p1', true)).toMatchObject({ ok: false, detail: 'list-unread' })
    served = ['Ana', '']
    expect(await voteProposal(VAULT, 'p1', true)).toMatchObject({ ok: false, detail: 'no-seat-name' })
    served = ['Ana', 'Bia']; onMembersRead = () => unlockSeat(1)
    expect(await voteProposal(VAULT, 'p1', true)).toMatchObject({ ok: false, error: 'proposer unresolved' })
    expect(posts).toHaveLength(0)
  })
})

describe('what a member reads when the proposer cannot be resolved (#591)', () => {
  const t = (k: string) => (en as Record<string, string>)[k] ?? k
  it.each(['locked', 'list-unread', 'no-seat-name'] as const)('%s has its own sentence, never the raw code', (why) => {
    const text = humanError(t, 'proposer unresolved', why)
    expect(text).toBe((en as Record<string, string>)[ACTING_KEYS[why]])
    expect(text).not.toMatch(/proposer unresolved|list-unread|no-seat-name/)
  })
  it('the three sentences differ', () => {
    expect(new Set(['locked', 'list-unread', 'no-seat-name'].map((w) => humanError(t, 'proposer unresolved', w))).size).toBe(3)
  })
})
