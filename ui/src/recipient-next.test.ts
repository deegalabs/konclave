import { describe, expect, it } from 'vitest'
import { nextRecipient } from './recipient-change'

// The one rule both screens apply when the recipient field reports a change (#1235).
const UA = 'u1' + 'a'.repeat(76)
const UB = 'u1' + 'b'.repeat(76)

describe('nextRecipient', () => {
  it('a new recipient with no memo empties the memo', () => {
    expect(nextRecipient({ address: UA, memo: 'for A' }, { address: UB, name: null })).toEqual({ address: UB, name: null, memo: '' })
  })
  it('clearing empties the memo', () => {
    expect(nextRecipient({ address: UA, memo: 'for A' }, { address: '', name: null })).toEqual({ address: '', name: null, memo: '' })
  })
  it('a new recipient with a memo brings its own', () => {
    expect(nextRecipient({ address: UA, memo: 'for A' }, { address: UB, name: 'B', memo: 'for B' }).memo).toBe('for B')
  })
  it('the same address saved under a name keeps the memo written for it', () => {
    expect(nextRecipient({ address: UA, memo: 'typed' }, { address: UA, name: 'Ana' })).toEqual({ address: UA, name: 'Ana', memo: 'typed' })
  })
})
