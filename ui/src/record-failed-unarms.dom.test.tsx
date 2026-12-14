// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'

// The provider, not OwnerSigning alone: a record this device could not write spends its owner's click
// (owner-signing.ts), and the screen must say so at once. Left armed, it would keep reading as signed,
// hide the button that signs again and keep this device counted in the room, for a share it will not give.
type Record = (sighashHex: string, expiry: number, branch: number) => Promise<void>
type Claim = (sighashHex: string, expiry: number) => Promise<boolean>
const h = vi.hoisted(() => ({ claim: null as unknown as Claim, record: null as unknown as Record, write: vi.fn() }))
vi.mock('./useBackgroundSigner', () => ({
  useBackgroundSigner: (_v: unknown, _g: unknown, _d: unknown, claim: Claim, record: Record) => {
    h.claim = claim
    h.record = record
    return { ready: true, phase: 'idle', error: '', what: null, setProposal: () => {}, unarm: async () => {}, arm: async () => {}, sayError: () => {}, clearError: () => {}, retry: async () => {} }
  },
}))
vi.mock('./api', () => ({ getVault: async () => ({ id: 'vault' }), getProposalDetail: async () => null, IS_NET: true }))
vi.mock('./storage', () => ({ listVaults: async () => [{ id: 'vault', cp: 3, receiversState: 'verified' }] }))
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./wasm-pkg/konclave_wasm.js', () => ({ uaReceiver: () => '' }))
vi.mock('./signed-record', async (orig) => ({
  ...(await orig<typeof import('./signed-record')>()),
  decideFor: async () => ({ kind: 'first' }),
  recordSigned: h.write,
}))

const { VaultSignerProvider, useVaultSigner } = await import('./VaultSigner')

const SIGHASH = 'ab'.repeat(32)

describe('a record this device could not write', () => {
  afterEach(cleanup)
  it('ends the arming the screen shows, with the click it spent', async () => {
    let ctx: ReturnType<typeof useVaultSigner> | null = null
    function Probe() { ctx = useVaultSigner(); return null }
    render(<VaultSignerProvider><Probe /></VaultSignerProvider>)
    await waitFor(() => expect(ctx).not.toBeNull())
    await act(async () => { ctx!.open({ id: 'proposal' } as never) })
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    await act(async () => { await ctx!.armActive() })
    expect(ctx!.armed).toBe(true)
    let ok = false
    await act(async () => { ok = await h.claim(SIGHASH, 0) })
    expect(ok).toBe(true)
    h.write.mockRejectedValueOnce(new Error('blocked'))
    await act(async () => { await expect(h.record(SIGHASH, 0, 0x77190ad9)).rejects.toThrow('blocked') })
    expect(ctx!.armed).toBe(false)
    expect(ctx!.armedUntil).toBeNull()
  })
})
