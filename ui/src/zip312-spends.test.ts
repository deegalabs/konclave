// The 2-of-3 vector the ceremony tests sign has more than one spend under the vault key, each with
// a distinct alpha, so those tests run a multi-spend transaction. It is the repo's Ironwood vector
// with each spend's rk rewritten to a seeded test vault's key (rekeyed-vault.ts).
import { beforeAll, expect, it } from 'vitest'
import { parseAlphas } from './signing'
import { dkgProvenPczt, dkgVaultKey } from './rekeyed-vault'
import { loadWasmForTest } from './test-wasm'

beforeAll(loadWasmForTest)

it('the 2-of-3 ceremony vector has several spends, each with its own alpha', () => {
  const spends = parseAlphas(dkgProvenPczt(), dkgVaultKey())
  const hex = spends.map((s) => Array.from(s.alpha, (b) => b.toString(16).padStart(2, '0')).join(''))
  expect(spends.length).toBeGreaterThan(1)
  expect(new Set(hex).size).toBe(spends.length)
})
