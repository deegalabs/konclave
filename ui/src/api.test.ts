import { describe, expect, it } from 'vitest'
import { shortAddr, classifyAddress, errorCode, humanError, netState, mapNetProposal } from './api'
import type { Proposal as NetProposal } from './helper'
import { SAPLING, T1, T3, TEX, U1, ZU_ORCHARD } from './test-addresses'
import type { TFn } from './i18n'

// Fake translator: returns the key so we can assert which message humanError picked.
const t: TFn = (key) => key

describe('shortAddr', () => {
  it('elides the middle of a long address', () => {
    const a = 'u1vjgxlvz4ewnt43rkq6fzexpld406dr'
    expect(shortAddr(a)).toBe('u1vjgx…d406dr')
  })
  it('leaves short strings untouched', () => {
    expect(shortAddr('u1abc')).toBe('u1abc')
  })
})

describe('classifyAddress (the seal\'s verdict, #1187)', () => {
  it('classifies by what the address decodes to, not by its first characters', () => {
    expect(classifyAddress(U1[0])).toBe('unified')
    expect(classifyAddress(ZU_ORCHARD)).toBe('unified')
    expect(classifyAddress(SAPLING)).toBe('sapling')
    expect(classifyAddress(T1)).toBe('transparent')
    expect(classifyAddress(T3)).toBe('transparent')
    expect(classifyAddress(TEX)).toBe('refused')
    expect(classifyAddress('nope')).toBe('unknown')
    // The old prefix reader called these unified, sapling and transparent; none of them decodes.
    expect(classifyAddress('u1abc')).toBe('unknown')
    expect(classifyAddress('zs1abc')).toBe('unknown')
    expect(classifyAddress('t1abc')).toBe('unknown')
  })
})

describe('humanError (technical code → i18n message, §6.11)', () => {
  it('maps known backend codes to human keys', () => {
    expect(humanError(t, 'insufficient funds')).toBe('error.insufficient')
    expect(humanError(t, 'send failed')).toBe('error.ceremony')
    expect(humanError(t, 'invalid address')).toBe('error.invalidAddress')
    expect(humanError(t, 'no vault')).toBe('error.noVault')
    expect(humanError(t, 'expired')).toBe('error.expired')
    expect(humanError(t, 'no connection')).toBe('error.noConnection')
  })
  it('matches on detail substrings too', () => {
    expect(humanError(t, 'x', 'frostd transport refused')).toBe('error.ceremony')
    expect(humanError(t, 'x', 'apply_signature failed')).toBe('error.share')
  })
  it('falls back to a short readable detail, else a generic message', () => {
    expect(humanError(t, 'weird', 'a concise readable reason')).toBe('a concise readable reason')
    expect(humanError(t, undefined, undefined)).toBe('error.unexpected')
    const huge = 'x'.repeat(200)
    expect(humanError(t, huge, huge)).toBe('error.unexpected')
  })
})

describe('NET adapter (helper proposal -> PWA proposal)', () => {
  it('remaps helper states to PWA states', () => {
    expect(netState('pending')).toBe('awaiting')
    expect(netState('refused')).toBe('rejected')
    expect(netState('ready')).toBe('ready')
    expect(netState('sent')).toBe('sent')
    expect(netState('expired')).toBe('expired')
  })

  it('maps a helper payment proposal onto the PWA shape', () => {
    const hp: NetProposal = {
      id: 'p1',
      vault_id: 'v1',
      kind: 'payment',
      to: U1[0],
      amount_zat: 5_000_000,
      memo: null,
      proposer: 'Alice',
      state: 'pending',
      approvals: ['Alice'],
      refusals: [],
      approvals_counted: 1,
      stances: [
        { seat: 1, name: 'Alice', stance: 'approved', counted: true },
        { seat: 2, name: 'Bob', stance: 'none', counted: false },
        { seat: 3, name: 'Carol', stance: 'none', counted: false },
      ],
      threshold: 2,
      total: 3,
      created_at_unix: 1_700_000_000,
      expiry_unix: 1_700_100_000,
      txid: null,
    }
    const p = mapNetProposal(hp)
    expect(p.id).toBe('p1')
    expect(p.kind).toBe('payment')
    expect(p.state).toBe('awaiting') // pending -> awaiting
    expect(p.value_zat).toBe(5_000_000)
    expect(p.to_address).toBe(U1[0])
    expect(p.is_public).toBe(false) // unified address is shielded
    expect(p.memo).toBeUndefined() // null -> undefined
    expect(p.approvals_count).toBe(1)
    expect(p.stances).toHaveLength(3)
    expect(p.txid).toBeUndefined()
    expect(p.destinations).toBe(1) // a payment pays one output (#1017)
  })

  it('carries a payroll\'s line count as its destinations, and leaves it unknown without lines (#1017)', () => {
    const base: NetProposal = {
      id: 'r1', vault_id: 'v1', kind: 'payroll', to: '', amount_zat: 3000, memo: null, proposer: 'A',
      state: 'pending', approvals: [], refusals: [], threshold: 2, total: 3,
      created_at_unix: 1, expiry_unix: 0, txid: null,
    }
    const line = (to: string) => ({ to, amount_zat: 1000 })
    expect(mapNetProposal({ ...base, lines: [line('u1a'), line('u1b'), line('u1c')] }).destinations).toBe(3)
    // No lines read: unknown, not 1 and not 0.
    expect(mapNetProposal(base).destinations).toBeUndefined()
    expect(mapNetProposal({ ...base, lines: [] }).destinations).toBeUndefined()
  })

  // #575: the count is the coordinator's, never the length of the names it recorded. Here a name was
  // recorded unsigned before the vault required signatures: two names, one approval that counts.
  it('takes the approval count from the coordinator, not from the names it recorded', () => {
    const hp: NetProposal = {
      id: 'p3', vault_id: 'v1', kind: 'payment', to: U1[0], amount_zat: 1000, memo: null,
      proposer: 'Alice', state: 'pending', approvals: ['Bob', 'Alice'], refusals: [],
      approvals_counted: 1,
      stances: [
        { seat: 1, name: 'Alice', stance: 'approved', counted: true },
        { seat: 2, name: 'Bob', stance: 'approved', counted: false },
      ],
      threshold: 2, total: 2, created_at_unix: 1, expiry_unix: 0, txid: null,
    }
    expect(mapNetProposal(hp).approvals_count).toBe(1)
    // A coordinator older than the count says nothing: the count is unknown (shown as a dash), never a
    // 0 and never a count of names made by the app.
    const { approvals_counted: _c, stances: _s, ...old } = hp
    expect(mapNetProposal(old).approvals_count).toBeNull()
    expect(mapNetProposal(old).stances).toBeNull()
  })

  it('flags a transparent destination as public and carries a txid', () => {
    const hp: NetProposal = {
      id: 'p2', vault_id: 'v1', kind: 'payment', to: 't1transparent', amount_zat: 1000,
      memo: 'rent', proposer: 'Bob', state: 'sent', approvals: ['Alice', 'Bob'], refusals: [], approvals_counted: 2,
      threshold: 2, total: 3, created_at_unix: 1, expiry_unix: 0, txid: 'abc123',
    }
    const p = mapNetProposal(hp)
    expect(p.is_public).toBe(true) // transparent -> public
    expect(p.state).toBe('sent')
    expect(p.memo).toBe('rent')
    expect(p.txid).toBe('abc123')
    expect(p.approvals_count).toBe(2)
  })
})

// The money path must never show a binary path and a Rust struct. This one shipped to a user:
//   /usr/local/bin/konclave-signer exited with 1: Error: propose_transfer:
//   InsufficientFunds { available: Zatoshis(20000), required: Zatoshis(24000) }
describe('humanError - insufficient funds carries the two figures that decide it', () => {
  const t = ((k: string, v?: Record<string, string | number>) =>
    k === 'error.insufficientExact' ? `have ${v?.have} need ${v?.need}` : k) as unknown as Parameters<typeof humanError>[0]

  it('reads the engine figures out of the raw error and formats them as ZEC', () => {
    const raw = '/usr/local/bin/konclave-signer exited with 1: Error: propose_transfer: '
      + 'InsufficientFunds { available: Zatoshis(20000), required: Zatoshis(24000) }'
    expect(humanError(t, raw)).toBe('have 0.0002 need 0.00024 error.shortfallAtPropose')
  })

  it('reads them out of the detail as well as the error', () => {
    expect(humanError(t, 'send failed', 'InsufficientFunds { available: Zatoshis(1), required: Zatoshis(2) }'))
      .toBe('have 0.00000001 need 0.00000002 error.shortfallAtPropose')
  })

  it('falls back to the generic message when the figures are not there', () => {
    expect(humanError(t, 'insufficient funds')).toBe('error.insufficient')
  })
})

// The reason a send failed travels to the other signers as a CODE, never as the message: the
// message names the vault's balance, and the relay reads every body it carries.
describe('errorCode - a reason the relay may see', () => {
  it('classifies the failures that actually happen', () => {
    expect(errorCode('InsufficientFunds { available: Zatoshis(1), required: Zatoshis(2) }')).toBe('funds')
    expect(errorCode('The coordinator is over capacity or restarting.')).toBe('coordinator')
    expect(errorCode('timed out waiting for the devices signatures')).toBe('ceremony')
    expect(errorCode('something nobody has seen before')).toBe('unknown')
  })

  it('never carries a figure', () => {
    const code = errorCode('InsufficientFunds { available: Zatoshis(20000), required: Zatoshis(24000) }')
    expect(code).not.toMatch(/\d/)
  })
})

// The helper refuses an unfundable proposal at creation now (#293), with the figures already
// parsed. The message a person reads must be the same either way: the same sentence whether the
// numbers arrived from the helper's JSON or from a raw engine error further down the path.
describe('humanError - the helper 422 and the raw engine error say the same thing', () => {
  const t = ((k: string, v?: Record<string, string | number>) =>
    k === 'error.insufficientExact' ? `have ${v?.have} need ${v?.need}` : k) as unknown as Parameters<typeof humanError>[0]

  it('reads the helper refusal', () => {
    expect(humanError(t, 'insufficient funds',
      undefined, undefined, undefined, { availableZat: 20_000, requiredZat: 24_000 })).toBe('have 0.0002 need 0.00024 error.shortfallAtPropose')
  })

  it('still reads the raw engine error', () => {
    expect(humanError(t, 'InsufficientFunds { available: Zatoshis(20000), required: Zatoshis(24000) }'))
      .toBe('have 0.0002 need 0.00024 error.shortfallAtPropose')
  })
})

describe('sameRoster', () => {
  it('compares names seat by seat, spaces at the edges aside', async () => {
    const { sameRoster } = await import('./api')
    expect(sameRoster(['a', 'b'], [' a', 'b '])).toBe(true)
    expect(sameRoster(['a', 'b'], ['b', 'a'])).toBe(false)
    expect(sameRoster(['a', 'b'], ['a'])).toBe(false)
  })
})
