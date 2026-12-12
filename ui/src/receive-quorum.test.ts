// #1282: Add funds passes the quorum it already loads with the vault to the compare card.
import { describe, expect, it } from 'vitest'
import { codeOf } from './source-scan'

describe('the compare card on Add funds', () => {
  it('carries the vault quorum', () => {
    expect(codeOf('./screens/Receive.tsx')).toMatch(/<CodeFirst code=\{vault\.viewing_code\} compared=\{false\} quorum=\{\{ t: vault\.threshold, n: vault\.total \}\}/)
  })
})
