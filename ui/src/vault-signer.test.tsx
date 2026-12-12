/// <reference types="node" />
// The provider half of the #610 refusal wording, which the panel tests reach only through a mocked
// `useVaultSigner`. The provider used to keep its own flag of whether the gate's last refusal was
// "could not load what was approved", set from the decision, and only the harmless direction of that
// mapping had a test (#610 third review: `decision !== 'match'` passed the whole suite and would have
// worded a real mismatch as "reload"). The machine now words each answer itself, tested both ways in
// signing-machine.test.ts, so what is left here is that the provider hands the gate's answer through
// untouched and names nothing as change before it knows the vault's receivers.
//
// Server rendering runs no effects, so this reaches the state BEFORE the approval loads; the
// pass-through itself is pinned on the source, as signer-per-vault.test.ts does for this file.
import { describe, expect, it, vi } from 'vitest'
import { codeOf } from './source-scan'
import { renderToStaticMarkup } from 'react-dom/server'

const captured: { decide?: (o: unknown[]) => string } = {}
vi.mock('./useBackgroundSigner', () => ({
  useBackgroundSigner: (_u: unknown, _g: unknown, decide: (o: unknown[]) => string) => {
    captured.decide = decide
    return { ready: false, phase: 'idle', error: '', what: null, setProposal: () => {}, unarm: async () => {} }
  },
}))
vi.mock('./api', () => ({ getVault: async () => null, getProposalDetail: async () => null, IS_NET: true }))
vi.mock('./storage', () => ({ listVaults: async () => [] }))
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./wasm-pkg/konclave_wasm.js', () => ({ uaReceiver: () => '' }))

const { VaultSignerProvider, useVaultSigner } = await import('./VaultSigner')
import type { useBackgroundSigner } from './useBackgroundSigner'

describe('the provider hands the gate its answer (#610)', () => {
  it('before the approval loads the answer is unknown, and nothing is called change', () => {
    let ctx: ReturnType<typeof useVaultSigner> | null = null
    function Probe() {
      ctx = useVaultSigner()
      return null
    }
    renderToStaticMarkup(<VaultSignerProvider><Probe /></VaultSignerProvider>)
    expect(captured.decide).toBeTypeOf('function')
    expect(captured.decide!([{ value: 1, recipient: 'aa', address: null, memo: '' }])).toBe('unknown')
    expect(ctx!.isOurReceiver('8dfd0a5e')).toBe(false)
  })

  it('passes the gate decision through untouched, so no second rule words a refusal', () => {
    const src = codeOf('./VaultSigner.tsx')
    expect(src).toMatch(/\(outputs: PcztOutput\[\]\): GateDecision => gateDecision\(approvalRef\.current, outputs\),/)
    expect(src).toMatch(/useBackgroundSigner\(unlocked, gate, decideApproval, claim, record, endConsent, ourReceivers\)/) // and hands it on as is
    expect(src).toMatch(/isOurReceiver: \(recipient\) => paysOurselves\(recipient, ourReceiversRef\.current\),/)
  })

  // The hops this test cannot run: the hook hands the decision to the session (whose own test runs
  // both refusals), and the lab, which has no proposal, answers `unknown`. A wrapper at either one
  // turned the money gate off with every test green (#610 fifth review).
  it('contributes its share only on its own owner\'s signature, through the tested rule', () => {
    expect(codeOf('./VaultSigner.tsx')).toMatch(/isArmed: \(\) => owner\.current\.allows\(activeIdRef\.current\) && !deviceRefusal\(vaultIdRef\.current\),/)
  })

  it('signs at one instant, and the screen asks the session whether that signature would send', () => {
    // The owner's window and the room's count start from the same clock read (#626), and "Sign and
    // send" comes from the session's own rule.
    expect(codeOf('./VaultSigner.tsx')).toMatch(/const now = Date\.now\(\)\s*owner\.current\.give\(active\.id, now, \{ again: !!opts\?\.again \}\)[\s\S]*?bg\.clearError\(\)[\s\S]*?await bg\.arm\(active\.id, now\)/)
    expect(codeOf('./useBackgroundSigner.ts')).toMatch(/wouldComplete: \(\) => sessionRef\.current\?\.wouldComplete\(\) \?\? false,/)
    expect(codeOf('./useBackgroundSigner.ts')).toMatch(/arm: async \(proposal: string, at: number\) => \{ await sessionRef\.current\?\.arm\(proposal, at\) \}/)

    // And the count follows time, not only messages.
    expect(codeOf('./useBackgroundSigner.ts')).toMatch(/setInterval\(\(\) => \{\s*const s = sessionRef\.current\s*if \(!s\) return\s*setArmedSeats\(s\.armedSeats\(\)\)\s*setClock\(\(n\) => n \+ 1\)\s*\}, 15_000\)/)
  })

  it('the hook hands the decision to the session as is, and the lab never answers match', () => {
    expect(codeOf('./useBackgroundSigner.ts')).toMatch(/new BackgroundSession\(\{\s*decideApproval,\s/)
    expect(codeOf('./screens/BackgroundSignerLab.tsx')).toMatch(/useBackgroundSigner\(unlocked, gate, \(\) => 'unknown', \(\) => false, async \(\) => \{ throw new Error\('the lab never signs'\) \}, \(\) => \{\}, \(\) => null\)/)
  })
})

// The hook takes the money gate with no default, so a caller that leaves it out does not compile.
type HookArgs = Parameters<typeof useBackgroundSigner>
// @ts-expect-error the money gate is required
export const twoArgs: HookArgs = [null, () => false]

// The live path from the owner to the machine: the provider's claim and record reach the session the
// hook builds, and nothing in between swaps them for a stand-in. The session onwards is exercised
// end to end in background-session.test.ts.
describe('reopening the same payment keeps what the confirm says', () => {
  it('the earlier attempt and its time survive closing and reopening that payment', () => {
    // "Open the book" closes the panel; the confirm met after it must still say until when.
    expect(codeOf('./VaultSigner.tsx')).toMatch(/setSignedBefore\(\(cur\) => \(cur && cur\.proposal === p\.id \? cur : null\)\)/)
  })
})

describe("the owner's claim and record reach the signer", () => {
  it('the provider passes its own claim and record, made from OwnerSigning', () => {
    const src = codeOf('./VaultSigner.tsx')
    expect(src).toMatch(/useBackgroundSigner\(unlocked, gate, decideApproval, claim, record, endConsent, ourReceivers\)/)
    // The receivers it hands on are the record's own, the list the money gate decides change by.
    expect(src).toMatch(/const ourReceivers = useMemo\(\(\) => \(\) => ourReceiversRef\.current, \[\]\)/)
    // With the key of what the gate matched (#567 bridge): the same payment under a new id is recognised.
    expect(src).toMatch(/const r = await owner\.current\.claim\(vaultId, proposalId, sighashHex, expiry, paid\)/)
    // Which vault and proposal the claim is for is read when the machine asks, before anything is
    // awaited: a member who moves to another proposal meanwhile does not bind its consent to this one.
    const body = src.slice(src.indexOf('async (sighashHex: string, expiry: number) =>'))
    const firstAwait = body.indexOf('await ')
    expect(body.indexOf("const vaultId = vaultIdRef.current ?? ''")).toBeGreaterThan(-1)
    expect(body.indexOf("const vaultId = vaultIdRef.current ?? ''")).toBeLessThan(firstAwait)
    expect(body.indexOf('const proposalId = activeIdRef.current')).toBeGreaterThan(-1)
    expect(body.indexOf('const proposalId = activeIdRef.current')).toBeLessThan(firstAwait)
    expect(src).toMatch(/const paid = approved && approved\.length \? await paidKey\(approved\) : undefined/)
    expect(src).toMatch(/async \(sighashHex: string, expiry: number, branch: number\) => \{\s*try \{\s*await owner\.current\.record\(sighashHex, expiry, branch\)/)
    // A record that spent the click ends the arming the screen shows (record-failed-unarms.dom.test.tsx).
    expect(src).toMatch(/if \(!owner\.current\.allows\(activeIdRef\.current\)\) \{ setArmedProposal\(null\); setArmedAt\(null\) \}\s*throw e/)
    expect(src).toMatch(/return r === 'ok'/)
  })
  // After a lapse: the screen is told, with the block, and an earlier txid only when this device
  // checked it signed it (a coordinator's txid is never shown on its word).
  it('a lapse reaches the screen, and a txid is shown only when the device confirmed it', () => {
    const src = codeOf('./VaultSigner.tsx')
    expect(src).toMatch(/if \(r === 'lapsed' && lapsed\)/)
    expect(src).toMatch(/const ours = cand \? await txidIsOurs\(cand, lapsed\.hashes \?\? \[\]\) : false/)
    expect(src).toMatch(/lapsedTxid: ours \? cand : null/)
    expect(src).not.toMatch(/lapsedTxid: cand\b/)
    const panel = codeOf('./screens/SigningPanel.tsx')
    expect(panel).toMatch(/lapsedAt=\{signedBefore\?\.lapsedAt \?\? null\}/)
    expect(panel).toMatch(/lapsedTxid=\{signedBefore\?\.lapsedTxid \?\? null\}/)
    expect(panel).toMatch(/sameOutputs=\{signedBefore\?\.sameOutputs \?\? false\}/)
    expect(panel).toMatch(/sameAt=\{signedBefore\?\.sameAt\}/)
    expect(src).toMatch(/lapsedAt: null, sameOutputs: !!last\.sameOutputs, sameAt: last\.sameAt \}/)
    expect(src).toMatch(/lapsedOf: \{ k: ours \? 1 : 0, n: lapsed\.earlier\.length \}, sameOutputs: !!lapsed\.sameOutputs, sameAt: lapsed\.sameAt \}/)
  })
  it('the hook hands the receivers it was given to the session, read when the request arrives', () => {
    // The session is built once, in an effect, so the receivers cannot be captured then: they go
    // through a ref kept current on every render, which is what lets the list that loads later count.
    // (The session onwards is exercised with a real list in background-session.test.ts.)
    const src = codeOf('./useBackgroundSigner.ts')
    expect(src).toMatch(/const receiversRef = useRef\(ourReceivers\)\s*receiversRef\.current = ourReceivers/)
    expect(src).toMatch(/ourReceivers: \(\) => receiversRef\.current\(\),/)
    expect(src).not.toMatch(/ourReceivers: \(\) => null/)
  })
  it('the hook hands them to the session unchanged', () => {
    expect(codeOf('./useBackgroundSigner.ts')).toMatch(/new BackgroundSession\(\{\s*decideApproval,\s*claim,\s*record,\s/)
  })
})

