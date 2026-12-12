/// <reference types="node" />
// Orchestration test for the SigningMachine (issue #50) - the guard the /net ceremony never had.
// net-flow.test drives the WASM crypto directly; here we drive the RELAY STATE MACHINE: two
// SigningMachines, each with only its own share, exchange sreq|s1|sp|s2|signed over an in-memory
// bus (with the SAME fixpoint NetVault runs: a handler returning `false` is re-applied later), and
// must reach a verifying aggregate signature. A single-note self-contained ceremony, seeded by a
// helper sign-request, exactly as Architecture B drives it - proving the extracted machine keeps
// the proven money path's behavior, off the browser.
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it, vi, afterAll } from 'vitest'
import init, {
  Coordinator,
  identifierBytes,
  participantRound1,
  participantRound2WithRandomizer,
  pcztSighash,
  readPayment,
  DeviceKey,
  sealBody,
  sealTo,
} from './wasm-pkg/konclave_wasm.js'
import { bytesEqual, b64, unb64 } from './net'
import { dkg2of3, dkgFirstSpendKey, dkgOtherPczt, OTHER_EXPIRY, dkgProvenPczt, dkgVaultKey, fixtureVault, VECTOR_VIEWING_KEY, VECTOR_RECEIVERS } from './rekeyed-vault'
import { VECTOR_EXPIRY, honestExpiry, withExpiry, pinClock, unpinClock } from './test-vectors'
import { parseAlphas } from './signing'
import { bytesToHex, requestReader, RESPONSE_KIND, type RequestReader } from './net-sign'
import { OpenVaultError, describeSigningError } from './signing-refusal'
import { SigningMachine, refusalKey, type SignPreview, type SigningDeps } from './signing-machine'
import type { GateDecision } from './approved-payment'
import { codeAt, codeOf } from './source-scan'
import { OwnerSigning } from './owner-signing'
import { readSigned, type RecordStore } from './signed-record'

vi.mock('./wasm-pkg/konclave_wasm.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./wasm-pkg/konclave_wasm.js')>()
  const { standingInForTheVectorsKey } = await import('./rekeyed-vault')
  return { ...real, readForSigning: standingInForTheVectorsKey(real.readForSigning) }
})


beforeAll(pinClock)
afterAll(unpinClock)

beforeAll(async () => {
  await init(readFileSync(new URL('./wasm-pkg/konclave_wasm_bg.wasm', import.meta.url)))
})

// An in-memory relay room: opaque messages, each tagged with its sender. A device receives EVERY
// message (its own included) exactly as the mailbox echoes to the poller - the coordinator needs
// its own commitment back, so this is load-bearing, not a shortcut.
interface Wire { seq: number; from: string; data: string }
class Bus {
  readonly msgs: Wire[] = []
  private seq = 0
  /** A hostile relay or coordinator: rewrites what a device posts before the others read it. */
  tamper?: (data: string) => string
  post(from: string, data: string) { this.msgs.push({ seq: this.seq++, from, data: this.tamper ? this.tamper(data) : data }) }
}

interface Device {
  /** Every transaction this device claimed under its owner's consent, and what the consent answers. */
  claims: string[]
  claimAnswer: boolean
  /** What this device recorded as signed, and whether recording fails. */
  records: Array<[string, number, number]>
  recordFails: boolean
  /** The owner withdrew between the claim and the share. */
  recordWithdrawn?: boolean
  /** The record of what this device signed cannot be read when the claim asks it. */
  claimUnreadable?: boolean
  /** The owner withdraws once this many shares were recorded. */
  withdrawAfter?: number
  claimExpiries: number[]
  tag: string
  machine: SigningMachine
  consumed: Set<number>
  sig: { hex: string; ok: boolean } | null
  errors: string[]
  bus: Bus // the CURRENT signing room (a re-armed device moves to a fresh one per payment)
  /** #399: tags this device treats as UNPROVEN, i.e. an outsider that claimed an empty seat. */
  unprovenTags: Set<string>
  /** #281: what this device's gate answers for the request. Set it to 'mismatch' or 'unknown' to
   *  make the device refuse, which is what the money-gate tests do. */
  decision: GateDecision
  /** #610: the last preview this device showed. */
  what: SignPreview | null
  /** When set, answers for the request in place of `decision`. */
  gate?: (outputs: unknown[]) => GateDecision
  /** The viewing key this device is given (`undefined`: the vector's stand-in, `null`: none). */
  viewingKey?: string | null | Error
  /** The receivers this device recorded (`undefined`: the vector's own). */
  receivers?: string[] | null
  /** The tag this device's room named coordinator (SIGNER-SEAT1); null while no quorum completed.
   *  The harness defaults to seat 1's tag, 'A', so the ceremony tests read as before. */
  coordinator?: string | null
}

// #610: the fixture's payment and change as they sit on the wire, read in konclave-wasm's tests.
const hexb = (h: string): number[] => (h.match(/../g) ?? []).map((x) => parseInt(x, 16))
const varint = (v: number): number[] => {
  const out: number[] = []
  for (;;) {
    const b = v & 0x7f
    v = Math.floor(v / 128)
    if (v === 0) { out.push(b); return out }
    out.push(b | 0x80)
  }
}
const PAY = {
  label: 'u1wzd0dt6javuc5cm874tu8p9udwfhz9a6kxfhm25lwypzkx0mt34s4e58a7vepe2m2yhm7ve7z3mqhpmuv4d92hrwrmzp5pjpygh7jnl7',
  recipient: 'eb843eb1c03fb58b1f844c511913d20c16a1d61df9cd2b826c0f7d6d82b7746c91b64bb0117134c34fec8b',
  value: 100_000_000,
  enc200: '953a8a094e6cd4c29227f458586981a1d46a06cd447d9101d9c58c34984b6855',
}
const CHG = {
  anchor: '7d6a2ff335a409ff82621a72d6f7e8b2',
  recipient: '8dfd0a5e0d0d13315253b5906588e4f0bdabc07a1d91648ea5731d0e97d14fc38376da78a267f9a2dc190b',
  value: 99_960_000,
}
const wireOut = (anchor: string, recipient: string, value: number) => [...hexb(anchor), 1, ...hexb(recipient), 1, ...varint(value)]
const labelWire = (s: string) => [1, ...varint(s.length), ...Array.from(new TextEncoder().encode(s))]

/** Two devices take a request for `pczt`; both must refuse with `key` before any share moves. */
async function refusedWith(pczt: Uint8Array, key: string) {
  const { s0, s1, groupVk, pubkeys } = dkg2of3()
  const bus = new Bus()
  const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
  const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
  bus.post('helper', signRequestFor(pczt).json)
  await runCeremony(A, B, bus)
  expect(A.sig).toBeNull()
  expect(B.sig).toBeNull()
  expect(A.errors).toContain(key)
  expect(bus.msgs.some((m) => (m.from === 'A' || m.from === 'B') && m.data.includes('"s1"'))).toBe(false)
}

/** Replace the only occurrence of `needle` in `bytes` (the uniqueness is asserted, so the patch
 *  cannot land somewhere else). */
function patchOnce(bytes: Uint8Array, needle: number[], replacement: number[]): Uint8Array {
  const at: number[] = []
  for (let i = 0; i + needle.length <= bytes.length; i++) {
    if (needle.every((b, j) => bytes[i + j] === b)) at.push(i)
  }
  expect(at.length, 'the patched pattern occurs exactly once').toBe(1)
  const out = new Uint8Array(bytes.length - needle.length + replacement.length)
  out.set(bytes.subarray(0, at[0]))
  out.set(replacement, at[0]!)
  out.set(bytes.subarray(at[0]! + needle.length), at[0]! + replacement.length)
  return out
}

// A and B are the two devices most tests use. C is seat 3, used only by the #399 test, where the
// point is that seat 2 is held by a tag whose rejoin was never proven.
// #364 gave `parseAlphas` a reason to THROW that it did not have before: it used to answer the pool
// question itself and, on a transaction spending from both Orchard and Ironwood, quietly return only
// the Orchard half. It refuses now. The mixed PCZT that produces that refusal does not exist as a
// fixture and is not cheap to build, so the THROW is injected here instead - the machine's handling
// of it is the thing under test, not the wasm's decision, which is tested in Rust over all four
// pool combinations.
const alphaFault = vi.hoisted(() => ({ message: null as string | null }))
vi.mock('./signing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./signing')>()
  return {
    ...actual,
    parseAlphas: (pczt: Uint8Array, groupVk: Uint8Array) => {
      if (alphaFault.message) throw new Error(alphaFault.message)
      return actual.parseAlphas(pczt, groupVk)
    },
  }
})

// NU7's consensus branch id, the one `withExpiry` moves the vectors to: an oracle written out here,
// not read from the code under test.
const NU7 = 0x77190ad9

const SEATS: Record<string, number> = { A: 1, B: 2, C: 3 }

function makeDevice(
  tag: string,
  bus: Bus,
  mat: () => { keyPackage: Uint8Array; groupVk: Uint8Array; pubkeys: Uint8Array },
  // The tag -> seat map as THIS device knows it. It defaults to the full roster, which is what every
  // ceremony test wants; the #519 companion passes a partial one, because the live map is fed by each
  // peer's `rejoin` and a device genuinely does not know a peer's seat until that rejoin is processed.
  seats: Record<string, number> = SEATS,
  // How many shares complete a signature on this device. Two for every ceremony test but the one
  // that needs a third signer.
  threshold = 2,
  logs: string[] = [],
): Device {
  const dev: Device = { claims: [], claimAnswer: true, records: [], recordFails: false, claimExpiries: [], tag, machine: null as unknown as SigningMachine, consumed: new Set(), sig: null, errors: [], bus, unprovenTags: new Set(), decision: 'match', what: null }
  const deps: SigningDeps = {
    signingMaterial: mat,
    seatOf: (t) => seats[t],
    // #399: proven unless this device's harness says otherwise, so the existing ceremonies behave
    // exactly as before. The poison test flips one tag to unproven.
    seatIsProven: (t) => !dev.unprovenTags.has(t),
    mySeat: () => SEATS[tag]!,
    myTag: () => tag,
    coordinatorTag: () => (dev.coordinator === undefined ? 'A' : dev.coordinator),
    threshold: () => threshold,
    hasVault: () => true,
    send: async (m) => { dev.bus.post(tag, JSON.stringify(m)) },
    rawSend: async (data) => { dev.bus.post(tag, data); return true },
    onLog: (l) => { logs.push(l) },
    onError: (msg) => dev.errors.push(msg),
    onPhase: () => {},
    onWhat: (w) => { dev.what = w },
    onSignature: (hex, ok) => { dev.sig = { hex, ok } },
    tt: (k) => k,
    // #281: this harness exercises the CEREMONY, not the money gate. Permissive by default; the
    // refusal is asserted in its own test below, which overrides this.
    decideApproval: (outputs) => (dev.gate ? dev.gate(outputs) : dev.decision),
    ourReceivers: () => (dev.receivers === undefined ? VECTOR_RECEIVERS : dev.receivers),
    viewingKey: async () => {
      if (dev.viewingKey instanceof Error) throw dev.viewingKey
      return dev.viewingKey === undefined ? VECTOR_VIEWING_KEY : dev.viewingKey
    },
    claim: async (h, expiry) => { if (dev.claimUnreadable) throw new Error('[unreadable] blocked'); dev.claims.push(h); dev.claimExpiries.push(expiry); return dev.claimAnswer },
    record: async (h, expiry, branch) => { if (dev.recordFails) throw new Error('blocked'); if (dev.recordWithdrawn || (dev.withdrawAfter !== undefined && dev.records.length >= dev.withdrawAfter)) throw new Error('[withdrawn] no consent'); dev.records.push([h, expiry, branch]) },
  }
  dev.machine = new SigningMachine(deps)
  return dev
}

// A device that BEHAVES as the coordinator but whose relay tag holds no seat in anyone else's map.
// This is the #519 attacker: it can read the public round-1 commitments off the room, assemble a
// perfectly well-formed SigningPackage over them, and post it. Nothing about the package is wrong -
// the sighash is the honest one and the commitments are the live ones, so frost-core's own
// IncorrectCommitment check passes. The only thing wrong with it is who sent it.
function makeUnseatedCoordinator(tag: string, bus: Bus, mat: () => { keyPackage: Uint8Array; groupVk: Uint8Array; pubkeys: Uint8Array }): Device {
  const dev: Device = { claims: [], claimAnswer: true, records: [], recordFails: false, claimExpiries: [], tag, machine: null as unknown as SigningMachine, consumed: new Set(), sig: null, errors: [], bus, unprovenTags: new Set(), decision: 'match', what: null }
  const deps: SigningDeps = {
    signingMaterial: mat,
    // In ITS OWN view it holds seat 1. No peer map contains its tag, which is the whole point.
    seatOf: (t) => (t === tag ? 1 : SEATS[t]),
    seatIsProven: () => true,
    mySeat: () => 1, // it thinks it is the coordinator; no peer agrees
    myTag: () => tag,
    coordinatorTag: () => tag,
    threshold: () => 2,
    hasVault: () => true,
    send: async (m) => { dev.bus.post(tag, JSON.stringify(m)) },
    rawSend: async (data) => { dev.bus.post(tag, data); return true },
    onLog: () => {},
    onError: (msg) => dev.errors.push(msg),
    onPhase: () => {},
    onWhat: (w) => { dev.what = w },
    onSignature: (hex, ok) => { dev.sig = { hex, ok } },
    // #281: the attacker is not changing WHAT is paid - the package pays the approved transaction,
    // which is the point. Answering 'match' keeps this test measuring the sender check and nothing else;
    // a refusal here would make it pass for the wrong reason.
    decideApproval: () => dev.decision,
    ourReceivers: () => VECTOR_RECEIVERS,
    viewingKey: async () => VECTOR_VIEWING_KEY,
    claim: async () => true,
    record: async () => {},
    tt: (k) => k,
  }
  dev.machine = new SigningMachine(deps)
  return dev
}

// The device's one reader, as the pump of both drivers holds it. The machine takes a request already
// read; every request these tests post is a plaintext one, which any device key reads.
let reader: RequestReader | undefined
const readerKey = () => DeviceKey.fromSecret(new Uint8Array(32).fill(7))
const readRequest: RequestReader = (data) => (reader ??= requestReader(readerKey()))(data)

// A THIRD PARTY's sealer, from the public key alone: this is what anyone who can read the wire can do,
// which is the point of the tests that use it. It is test-side on purpose: the wire it writes is only
// worth anything because the Rust reader accepts it (each test asserts that first), and the wires
// Rust itself wrote are read in net-sign.test.ts. The v1 envelope is `orchestrator::envelope`'s shape,
// the v2 one is `konclave_seal::sign_request`'s (`konclave-sign-request-v2\0`, sighash, content flag
// and hash, a 4-byte length, the PCZT).
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const toB64 = (b: Uint8Array) => Buffer.from(b).toString('base64')
function sealedV1(innerJson: string, extraBoxTo: Uint8Array[] = []): string {
  const key = new Uint8Array(32).fill(9)
  const pubs = [readerKey().publicBytes(), ...extraBoxTo]
  const boxes: Record<string, string> = {}
  for (const p of pubs) boxes[toHex(p)] = toHex(sealTo(p, key, p))
  return JSON.stringify({ kind: 'net-sign-request-sealed', body: toHex(sealBody(key, new TextEncoder().encode(innerJson))), boxes })
}
function sealedV2(sighash: Uint8Array, pczt: Uint8Array, content?: Uint8Array): string {
  const len = new Uint8Array(4)
  new DataView(len.buffer).setUint32(0, pczt.length)
  const plain = Uint8Array.from([
    ...new TextEncoder().encode('konclave-sign-request-v2\0'), ...sighash, content ? 1 : 0, ...(content ?? []), ...len, ...pczt,
  ])
  const key = new Uint8Array(32).fill(8)
  const p = readerKey().publicBytes()
  return JSON.stringify({ kind: 'net-sign-request-v2', body: toB64(sealBody(key, plain)), boxes: { [toHex(p)]: toB64(sealTo(p, key, p)) } })
}

// A helper's Architecture-B sign-request over the vault's proven PCZT (sighash = the PCZT's real
// sighash, so each device's on-device H1 check passes by construction).
function signRequestFor(pczt: Uint8Array, spendsOf: Uint8Array = pczt, listedUnder: Uint8Array = dkgVaultKey()): { json: string; spendCount: number } {
  const spends = parseAlphas(spendsOf, listedUnder).map((s) => ({ index: s.index, alpha: bytesToHex(s.alpha) }))
  return {
    json: JSON.stringify({ kind: 'net-sign-request', sighash: bytesToHex(pcztSighash(pczt)), spends, pczt_hex: bytesToHex(pczt) }),
    spendCount: spends.length,
  }
}

// One device drains the bus to a fixpoint: apply every not-yet-consumed message; a `false` return
// leaves it unconsumed to be retried on the next sweep (exactly NetVault's advance()).
async function pump(dev: Device, bus: Bus) {
  let progressed = true
  while (progressed) {
    progressed = false
    for (const m of bus.msgs) {
      if (dev.consumed.has(m.seq)) continue
      const req = readRequest(m.data)
      if (req && await dev.machine.tryHelperRequest(req)) { dev.consumed.add(m.seq); progressed = true; continue }
      if (req) continue // pending, as both drivers leave it (SIGNER-SEAT1)
      let parsed: { type?: string }
      try { parsed = JSON.parse(m.data) as { type?: string } } catch { dev.consumed.add(m.seq); continue }
      if (parsed.type && ['sreq', 's1', 'sp', 's2', 'signed'].includes(parsed.type)) {
        const ok = await dev.machine.handle(parsed as never, m.from)
        if (ok) { dev.consumed.add(m.seq); progressed = true }
      } else {
        dev.consumed.add(m.seq)
      }
    }
  }
  // Mirrors both drivers: the drain is done, so let the machine act on all of it (#399).
  await dev.machine.afterDrain()
}

// Drive both devices until the bus stops growing (the ceremony quiesces).
async function runCeremony(a: Device, b: Device, bus: Bus) {
  let prev = -1
  for (let round = 0; bus.msgs.length !== prev && round < 60; round++) {
    prev = bus.msgs.length
    await pump(a, bus)
    await pump(b, bus)
  }
}

describe('SigningMachine - relay orchestration (the /net ceremony state machine)', () => {
  it('two devices, each with only its own share, reach a verifying aggregate signature', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys })) // seat 1 = coordinator
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys })) // seat 2

    // A helper (Architecture B) publishes a sign-request over the vault's own proven PCZT. Its
    // sighash is the PCZT's real sighash, so each device's on-device H1 check passes by construction.
    const pczt = withExpiry(dkgProvenPczt())
    const spends = parseAlphas(pczt, dkgVaultKey()).map((s) => ({ index: s.index, alpha: bytesToHex(s.alpha) }))
    const requestJson = JSON.stringify({
      kind: 'net-sign-request',
      sighash: bytesToHex(pcztSighash(pczt)),
      spends,
      pczt_hex: bytesToHex(pczt),
    })
    bus.post('helper', requestJson)

    await runCeremony(A, B, bus)

    // Both devices independently reached a VERIFYING signature (each checks under ak+alpha itself).
    expect(A.errors).toEqual([])
    expect(B.errors).toEqual([])
    expect(A.sig?.ok).toBe(true)
    expect(B.sig?.ok).toBe(true)
    // The two devices agree on the same aggregate signature.
    expect(A.sig?.hex).toBe(B.sig?.hex)
    expect(A.sig!.hex).toHaveLength(128) // 64-byte RedPallas signature

    // The coordinator handed the aggregate back to the helper RAW (the Architecture-B response).
    const response = bus.msgs.find((m) => {
      try { return (JSON.parse(m.data) as { kind?: string }).kind === RESPONSE_KIND } catch { return false }
    })
    expect(response).toBeDefined()
    const resp = JSON.parse(response!.data) as { sigs: { index: number; sig: string }[] }
    expect(resp.sigs).toHaveLength(spends.length)
  })

  it('a SEALED request does not re-broadcast the PCZT to the relay, yet still signs (#63)', async () => {
    // The leak the live test caught: sealing the helper request is not enough - the coordinator's
    // `sreq` re-broadcast the PCZT in cleartext, and the PCZT decodes to recipient + amount. When
    // the request is sealed (every device registered, so every device opened it and holds the PCZT),
    // the coordinator must NOT re-broadcast it; each device uses the PCZT it already has.
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys })) // seat 1
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))

    const pczt = withExpiry(dkgProvenPczt())
    const spends = parseAlphas(pczt, dkgVaultKey()).map((s) => ({ index: s.index, alpha: bytesToHex(s.alpha) }))
    // Only a wire that was really SEALED reads as sealed (a plaintext one never does, whatever it
    // claims): so this one is sealed to the device, as the coordinator does once every seat registered.
    const wire = sealedV1(JSON.stringify({
      kind: 'net-sign-request', sighash: bytesToHex(pcztSighash(pczt)), spends, pczt_hex: bytesToHex(pczt),
    }))
    expect(readRequest(wire)?.sealed).toBe(true)
    bus.post('helper', wire)

    await runCeremony(A, B, bus)

    // THE POINT: no `sreq` may carry a PCZT (that is the leak), and the ceremony still completes.
    const sreqs = bus.msgs
      .map((m) => { try { return JSON.parse(m.data) as { type?: string; pczt?: string } } catch { return {} } })
      .filter((p) => p.type === 'sreq')
    expect(sreqs.length).toBeGreaterThan(0)
    for (const s of sreqs) expect(s.pczt).toBeUndefined() // the PCZT is not re-broadcast
    expect(A.sig?.ok).toBe(true)
    expect(B.sig?.ok).toBe(true) // the participant signed using the PCZT it already held
    expect(A.sig?.hex).toBe(B.sig?.hex)
  })

  it('a proven seat wins even when it commits AFTER the unproven one (#399)', async () => {
    // The ordering a sort alone does NOT survive, and the reason the fix is not just a sort.
    //
    // The coordinator would otherwise build its package the moment it holds `t` commitments, so when
    // the unproven seat commits first the preference never sees the proven one. Deferring once and
    // retrying at the END of the drain is what closes it: by then every commitment that arrived in
    // the same sweep has landed.
    //
    // The retry cannot be "return the message unconsumed". That relies on some OTHER message
    // progressing in the same drain, and the commitment that reaches threshold usually arrives
    // alone - the loop then exits with nothing to retry and the ceremony dies waiting. That version
    // was written, and the all-unproven test below is what caught it.
    const { s0, s1, s2, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const C = makeDevice('C', bus, () => ({ keyPackage: s2.keyPackage(), groupVk, pubkeys }))
    A.unprovenTags.add('B')

    const pczt = withExpiry(dkgProvenPczt())
    bus.post('helper', signRequestFor(pczt).json)
    await pump(B, bus)          // the unproven seat commits first
    await pump(A, bus)          // the coordinator reaches threshold and picks, with only 1 and 2 in hand
    for (let i = 0; i < 6; i++) for (const d of [A, B, C]) await pump(d, bus)

    const sp = bus.msgs.map((m) => { try { return JSON.parse(m.data) as { type?: string; signers?: number[] } } catch { return {} } })
      .find((m) => m.type === 'sp')
    expect(sp!.signers, 'the proven seat wins even arriving late').toEqual([1, 3])
  })

  it('and a vault where NOTHING can prove itself still signs (#399)', async () => {
    // The constraint the fix above has to satisfy, and the test that caught the first attempt.
    //
    // A vault whose members all run a build that does not sign its rejoin has NO proven seats. Any
    // scheme that WAITS for one hangs such a vault forever, turning a transient denial of service
    // into a permanent one. The deferral is therefore bounded at one, after which the coordinator
    // proceeds with whatever it has - exactly the behaviour that shipped before this change.
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    A.unprovenTags.add('A')
    A.unprovenTags.add('B')

    const pczt = withExpiry(dkgProvenPczt())
    bus.post('helper', signRequestFor(pczt).json)
    await runCeremony(A, B, bus)

    expect(A.sig?.ok, 'an all-unproven vault must still produce a verifying signature').toBe(true)
  })

  it('the H1 sighash-binding refusal fires when the wire sighash does not match the PCZT', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))

    const pczt = withExpiry(dkgProvenPczt())
    // A hostile coordinator forwards an sreq whose `msg` is NOT this PCZT's sighash.
    const wrongSighash = new Uint8Array(32).fill(7)
    bus.post('A', JSON.stringify({ type: 'sreq', msg: b64(wrongSighash), pczt: b64(pczt) }))

    await runCeremony(A, B, bus)

    // Every device refuses (no signature produced); the machine surfaced the mismatch error.
    expect(A.sig).toBeNull()
    expect(B.sig).toBeNull()
    expect(B.errors.length).toBeGreaterThan(0)
  })

  it('an sp from a tag that holds no seat is refused, and no share leaves (#519)', async () => {
    // Round 2 accepted a SigningPackage from anyone who could write to the room.
    //
    // `handle` passes `fromTag` to `onS1` and `onS2` and dropped it for `onSp`, so the only things
    // checked were the ceremony tag, the spend index, that the wire msg equalled the locally derived
    // sighash (#355, which holds), and that this seat was listed. Never WHO sent it.
    //
    // Replaying an OLD package does not work, and that is worth knowing: frost-core refuses it with
    // IncorrectCommitment, because the nonces of a fresh ceremony produce a different commitment. So
    // the attack is not a replay. It is an outsider assembling a package over the commitments that
    // are PUBLIC in the room right now - which is what `makeUnseatedCoordinator` does here.
    //
    // No theft: the transaction stays the approved one, because #355 refuses a msg this device did
    // not derive itself. What it costs is the ceremony. The single-use nonce is spent on the
    // attacker's package, `sentS2` then blocks a second share, and the honest coordinator arrives to
    // a device with nothing left to give. The legitimate send dies.
    //
    // The last assertion is the one that matters. A refusal that has already emitted a share is not
    // a refusal.
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys })) // seat 2
    const X = makeUnseatedCoordinator('X', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))

    const pczt = withExpiry(dkgProvenPczt())
    bus.post('helper', signRequestFor(pczt).json)
    // The named coordinator's request, which is the only kind B takes up now: X's own is not read.
    bus.post('A', JSON.stringify({ type: 'sreq', msg: b64(pcztSighash(pczt)), pczt: b64(pczt) }))

    // B starts and publishes its commitment. X reads it and coordinates over the live commitments.
    for (let i = 0; i < 6; i++) { await pump(B, bus); await pump(X, bus) }

    const sp = bus.msgs.find((m) => m.data.includes('"sp"'))
    expect(sp, 'the unseated tag did assemble and post a SigningPackage').toBeTruthy()
    expect(sp?.from, 'and it came from a tag that holds no seat').toBe('X')

    const shares = bus.msgs.filter((m) => m.from === 'B' && m.data.includes('"s2"')).length
    expect(shares, 'B must not contribute a share to a package from a tag that holds no seat').toBe(0)
  })

  it('an sp from the named coordinator is taken even before its rejoin seats it (#519, SIGNER-SEAT1)', async () => {
    // The false positive the fix has to avoid, and it is not hypothetical: `seatOf` is fed by the
    // peer's `rejoin`, NOT by its `s1`, so a legitimate coordinator's package can reach a device
    // before the rejoin that seats it. `background-session` re-drives the signer after every rejoin
    // precisely for this ("a pending signing message may now know this sender's seat"), which only
    // works if the message was returned UNCONSUMED. Refusing an unknown sender outright would
    // consume it and lose the honest send for good - trading #519 for an outage.
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys })) // seat 1, coordinates
    // B's map does not contain A. Everything else about B is normal.
    const bSeats: Record<string, number> = { B: 2, C: 3 }
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }), bSeats)

    const req = signRequestFor(withExpiry(dkgProvenPczt()))
    bus.post('helper', req.json)
    for (let i = 0; i < 6; i++) { await pump(A, bus); await pump(B, bus) }

    // SIGNER-SEAT1: the coordinator is the TAG the room named, so B can place A's package before A's
    // rejoin seats it, and signs at once. What stays held is a sender that is neither named nor
    // seated: an unknown tag, not a known coordinator (the unseated-attacker test above).
    expect(bus.msgs.some((m) => m.from === 'A' && m.data.includes('"sp"')), 'the coordinator did post a package').toBe(true)
    expect(B.errors, 'and B raised no error over it').toEqual([])
    expect(bus.msgs.filter((m) => m.from === 'B' && m.data.includes('"s2"')).length, 'and B signed it before any rejoin seated A').toBeGreaterThan(0)

    bSeats.A = 1
    await runCeremony(A, B, bus)

    // One share per spend: each real Orchard spend is its own ceremony, so a two-spend transaction
    // legitimately produces two `s2` from the same device.
    expect(bus.msgs.filter((m) => m.from === 'B' && m.data.includes('"s2"')).length, 'B signs every spend once it can place the sender').toBe(req.spendCount)
    expect(A.sig?.ok, 'and the ceremony completes to a VERIFYING signature').toBe(true)
  })

  it('a seated peer that is not the coordinator cannot open round 2 either (#519)', async () => {
    // The attack test uses a tag seated NOWHERE. This one is the other half: a tag every peer HAS
    // seated, just not at the coordinator's seat. It is the stronger case - the sender is a real
    // member of the vault - and it is the one that says the check reads the seat rather than merely
    // asking whether the sender is known.
    const { s1, s2, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys })) // seat 2
    // C holds seat 3 in everyone's map, and behaves as though it coordinates. The real seat 1 never
    // joins, so the only package in the room is C's - B has no honest one to prefer over it.
    const C = makeDevice('C', bus, () => ({ keyPackage: s2.keyPackage(), groupVk, pubkeys }))
    C.coordinator = 'C' // in its own view; every peer's room named seat 1's tag

    const pczt = withExpiry(dkgProvenPczt())
    bus.post('helper', signRequestFor(pczt).json)
    // The named coordinator's request (seat 1's tag), the only kind B takes up: C's own is not read.
    bus.post('A', JSON.stringify({ type: 'sreq', msg: b64(pcztSighash(pczt)), pczt: b64(pczt) }))
    for (let i = 0; i < 8; i++) { await pump(B, bus); await pump(C, bus) }

    const sp = bus.msgs.find((m) => m.data.includes('"sp"'))
    expect(sp?.from, 'the seated non-coordinator did post a package').toBe('C')
    expect(bus.msgs.filter((m) => m.from === 'B' && m.data.includes('"s2"')).length, 'and B refused it').toBe(0)
    expect(B.errors, 'refused out loud, because a known sender at the wrong seat is a real refusal').toContain('net.err.notCoordinator')
  })

  it('the money gate refuses a request that does not pay what the quorum approved (#281)', async () => {
    // The other half of H1, and the one that was stubbed `() => true` on the path that ships.
    //
    // H1 proves a device signs the sighash of the PCZT it holds. It says NOTHING about whether that
    // PCZT is the approved one - a coordinator that assembles a valid transaction to its own
    // address produces a request every H1 check passes. The only thing standing there was a human
    // noticing an address in a preview.
    //
    // Here the request is internally consistent: real PCZT, correct sighash, honest wire. It simply
    // is not what this device's owner approved. Both devices must refuse, and neither may emit a
    // share - a refusal that still contributed one is not a refusal.
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    A.decision = 'mismatch'
    B.decision = 'mismatch'

    const pczt = withExpiry(dkgProvenPczt())
    bus.post('helper', signRequestFor(pczt).json)
    await runCeremony(A, B, bus)

    expect(A.sig).toBeNull()
    expect(B.sig).toBeNull()
    expect(A.machine.isDone()).toBe(false)
    expect(A.errors.length).toBeGreaterThan(0)
    // Nothing this device sent may carry a share: refusing after contributing is not refusing.
    expect(bus.msgs.some((m) => m.from === 'A' && m.data.includes('"s1"'))).toBe(false)
  })

  it('claims the transaction under the owner\'s consent once, after every check, with its own sighash', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const pczt = withExpiry(dkgProvenPczt())
    bus.post('helper', signRequestFor(pczt).json)
    await runCeremony(A, B, bus)
    expect(A.sig?.ok).toBe(true)
    const local = Array.from(pcztSighash(pczt), (b) => b.toString(16).padStart(2, '0')).join('')
    expect(A.claims).toEqual([local])
    expect(B.claims).toEqual([local])
  })

  it('claims nothing for a transaction it refused', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    A.decision = 'mismatch'
    B.decision = 'mismatch'
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    expect(A.claims).toEqual([])
  })

  it('records what it signs before each share leaves, with its own sighash and the expiry it read', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const expiry = honestExpiry()
    const pczt = withExpiry(dkgProvenPczt(), expiry)
    bus.post('helper', signRequestFor(pczt).json)
    await runCeremony(A, B, bus)
    expect(A.sig?.ok).toBe(true)
    const local = Array.from(pcztSighash(pczt), (b) => b.toString(16).padStart(2, '0')).join('')
    // One ask per share, so one per spend: the ask is also where a withdrawn consent stops the next
    // share. The store keeps one entry per transaction however often it is asked.
    expect(A.records.length).toBe(parseAlphas(pczt, dkgVaultKey()).length)
    expect(A.records.length).toBeGreaterThan(1)
    for (const r of A.records) expect(r).toEqual([local, expiry, NU7])
    expect(A.claimExpiries).toEqual([expiry])
  })

  // The branch (and expiry) the record keeps is what THIS device read in the header it checked. Whatever
  // the request, the `sreq` the coordinator relays, or the sealed request names in its own metadata
  // (any field, any spelling) changes nothing: that is the coordinator's word, and a record written
  // from it would say what the device was told. The lie rides in all three places, so a driver that
  // read the branch from any of them is caught.
  const LIE = { branch: 0x37a5165b, branch_id: 0x37a5165b, b: 0x37a5165b, consensus_branch_id: 0x37a5165b, expiry: 7, expiry_height: 7 }
  const lyingBus = () => {
    const bus = new Bus()
    bus.tamper = (data) => {
      try {
        const m = JSON.parse(data) as { type?: string }
        return m.type === 'sreq' ? JSON.stringify({ ...m, ...LIE }) : data
      } catch { return data }
    }
    return bus
  }
  for (const sealed of [false, true]) {
    it(`records the branch it read from the transaction even when the ${sealed ? 'sealed ' : ''}request and the sreq name another (#638)`, async () => {
      const { s0, s1, groupVk, pubkeys } = dkg2of3()
      const bus = lyingBus()
      const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
      const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
      const expiry = honestExpiry()
      const pczt = withExpiry(dkgProvenPczt(), expiry)
      const honest = JSON.parse(signRequestFor(pczt).json) as Record<string, unknown>
      const lying = JSON.stringify({ ...honest, ...LIE })
      bus.post('helper', sealed ? sealedV1(lying) : lying)
      await runCeremony(A, B, bus)
      // The lie was really on the wire for the devices to read.
      const sreqs = bus.msgs.map((m) => { try { return JSON.parse(m.data) as Record<string, unknown> } catch { return {} } }).filter((p) => p.type === 'sreq')
      expect(sreqs.length).toBeGreaterThan(0)
      for (const s of sreqs) expect(s.branch).toBe(LIE.branch)
      expect(A.sig?.ok).toBe(true)
      for (const dev of [A, B]) {
        expect(dev.records.length).toBeGreaterThan(0)
        for (const r of dev.records) expect([r[1], r[2]]).toEqual([expiry, NU7])
      }
    })
  }

  it('refuses to record under a branch it could not read (the reading carries none)', () => {
    const src = codeOf('./signing-machine.ts')
    expect(src).toMatch(/if \(!validBranch\(read\.branch\)\) \{/)
    expect(src.indexOf('validBranch(read.branch)')).toBeLessThan(src.indexOf('this.branch = read.branch'))
  })

  it('a record refused because its owner withdrew lets no share leave, and is not called a storage failure', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    A.recordWithdrawn = true
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    expect(A.sig).toBeNull()
    expect(A.errors).not.toContain('net.err.recordFailed')
    expect(bus.msgs.some((m) => m.from === 'A' && m.data.includes('"s2"'))).toBe(false)
  })

  it('a withdrawal in the middle of a payment of several spends stops the shares that follow', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const pczt = withExpiry(dkgProvenPczt())
    expect(parseAlphas(pczt, dkgVaultKey()).length).toBeGreaterThan(1)
    A.withdrawAfter = 1
    bus.post('helper', signRequestFor(pczt).json)
    await runCeremony(A, B, bus)
    expect(A.sig).toBeNull()
    const sharesFromA = bus.msgs.filter((m) => m.from === 'A' && m.data.includes('"s2"')).length
    expect(sharesFromA).toBe(1)
  })

  it('a record it cannot read lets no share leave, and says so, not that it signed before', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    A.claimUnreadable = true
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    expect(A.sig).toBeNull()
    expect(A.errors).toContain('net.err.recordUnreadable')
    expect(A.errors).not.toContain('net.err.signedAnother')
    expect(bus.msgs.some((m) => m.from === 'A' && m.data.includes('"s2"'))).toBe(false)
  })

  it('a record it cannot write lets no share leave, and says why', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    A.recordFails = true
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    expect(A.sig).toBeNull()
    // A record it could not keep ends this device's part: the final refusal, as a withdrawal does.
    expect(A.errors).toContain('net.err.recordFailed')
    expect(A.errors.every((k) => describeSigningError(k, (x) => x).kind === 'refusal')).toBe(true)
    expect(bus.msgs.some((m) => m.from === 'A' && m.data.includes('"s2"'))).toBe(false)
  })

  // L1: the owner's real OwnerSigning, a payment of several spends, the first record failing. A
  // `signed` for spend 0 made without this device (seats 1 and 3) moves it on to spend 1 with a fresh
  // nonce; the storage is back by then, and the click whose record failed must cover no share of it.
  it('a click whose record failed covers no share of a later spend of the same transaction (L1)', async () => {
    const { s0, s1, s2, groupVk, pubkeys } = dkg2of3()
    const pczt = withExpiry(dkgProvenPczt())
    expect(parseAlphas(pczt, dkgVaultKey()).length).toBeGreaterThan(1)
    // A valid signature of spend 0 by seats 1 and 3, made in another room.
    const side = new Bus()
    const A2 = makeDevice('A', side, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const C2 = makeDevice('C', side, () => ({ keyPackage: s2.keyPackage(), groupVk, pubkeys }))
    side.post('helper', signRequestFor(pczt).json)
    await runCeremony(A2, C2, side)
    const signed0 = side.msgs.find((m) => m.from === 'A' && m.data.includes('"signed"') && m.data.includes('"k":0'))
    expect(signed0, 'spend 0 was signed without B').toBeDefined()
    // B's owner signs once; B's store refuses the first write.
    const data = new Map<string, string>()
    let blocked = true
    const store: RecordStore = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { if (blocked) throw new Error('blocked'); data.set(k, v) } }
    const owner = new OwnerSigning(store)
    owner.give('p1', Date.now())
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const d = (B.machine as unknown as { d: SigningDeps }).d
    d.claim = async (h, expiry) => (await owner.claim('v1', 'p1', h, expiry)) === 'ok'
    d.record = (h, expiry, branch) => owner.record(h, expiry, branch)
    bus.post('helper', signRequestFor(pczt).json)
    await runCeremony(A, B, bus)
    expect(B.errors).toContain('net.err.recordFailed')
    const s2From = (k: number) => bus.msgs.filter((m) => m.from === 'B' && m.data.includes('"s2"') && m.data.includes(`"k":${k}`)).length
    expect(s2From(0)).toBe(0)
    blocked = false
    bus.post('A', signed0!.data)
    await runCeremony(A, B, bus)
    expect(bus.msgs.some((m) => m.from === 'B' && m.data.includes('"s1"') && m.data.includes('"k":1')), 'B reached spend 1').toBe(true)
    expect(bus.msgs.some((m) => m.from === 'A' && m.data.includes('"sp"') && m.data.includes('"k":1')), 'and was asked for its share').toBe(true)
    expect(s2From(1), 'no share of spend 1 from B').toBe(0)
    expect(readSigned(store, 'v1', 'p1')).toEqual([])
  })

  it('a claim the consent refuses contributes no share, and says why', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    A.claimAnswer = false
    B.claimAnswer = false
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    expect(A.sig).toBeNull()
    expect(bus.msgs.some((m) => m.from === 'A' && m.data.includes('"s1"'))).toBe(false)
    expect(A.errors).toContain('net.err.signedAnother')
  })

  it('and it signs the same request once that device DOES approve it (#281)', async () => {
    // The companion, so the refusal above cannot pass by simply breaking the ceremony. Same PCZT,
    // same wire, same devices - only the approval answer differs.
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))

    const pczt = withExpiry(dkgProvenPczt())
    bus.post('helper', signRequestFor(pczt).json)
    await runCeremony(A, B, bus)

    expect(A.sig?.ok).toBe(true)
  })

  it('a device refuses a fee above ZIP 317 before any share moves, even when the outputs match (#610)', async () => {
    // The fixture's fee is 20000 zatoshis, 4 actions at 5000; its value balance sits on the wire as
    // the varint a0 9c 01. A coordinator that keeps every approved output and returns less change
    // raises exactly that number. The request stays internally consistent - the helper computes the
    // sighash over the inflated transaction - and the gate answers yes, because the outputs are the
    // approved ones. What has to stop it is the device reading the fee itself.
    const pczt = patchOnce(withExpiry(dkgProvenPczt()), [0xa0, 0x9c, 0x01], [0xa8, 0xc3, 0x01]) // 20000 -> 25000
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))

    bus.post('helper', signRequestFor(pczt).json)
    await runCeremony(A, B, bus)

    expect(A.sig).toBeNull()
    expect(B.sig).toBeNull()
    expect(A.errors).toContain('net.err.feeTooHigh')
    expect(bus.msgs.some((m) => (m.from === 'A' || m.from === 'B') && m.data.includes('"s1"'))).toBe(false)
  })

  it('the preview shows every paying output and the fee, as the device read them (#610)', async () => {
    // It used to show the first output that carried an address: one recipient of a payroll, and
    // never the fee. Change shows with no address, because the vault pays itself.
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))

    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)

    expect(A.what?.feeZat).toBe(20_000)
    expect(A.what?.outputs.map((o) => o.zat)).toEqual([PAY.value, CHG.value])
    expect(A.what?.outputs[0]?.addr).toBe(PAY.label)
    expect(A.what?.outputs[1]?.addr).toBeNull()
    // The receiver rides along, so the screen can tell the vault's own change from an unlabelled
    // payment to someone else; the label alone cannot (device-reading.ts).
    expect(A.what?.outputs.map((o) => o.recipient)).toEqual([PAY.recipient, CHG.recipient])
  })

  // The gate answers three ways, and the member is told different things: "this is not what was
  // approved" says to tell the others, "could not load what was approved" says to reload. The machine
  // reports which, so the panel never has to work it out from state kept beside the gate (#610 review,
  // where the mapping lived in the provider and only its harmless direction had a test).
  for (const [decision, key] of [['mismatch', 'net.err.notApproved'], ['unknown', 'net.err.approvalUnknown']] as const) {
    it(`a gate that answers ${decision} refuses with ${key}, and signs nothing (#610)`, async () => {
      const { s0, s1, groupVk, pubkeys } = dkg2of3()
      const bus = new Bus()
      const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
      const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
      A.decision = decision
      B.decision = decision
      bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
      await runCeremony(A, B, bus)
      expect(A.errors).toEqual([key])
      expect(B.errors).toEqual([key])
      expect(A.sig).toBeNull()
      expect(bus.msgs.some((m) => (m.from === 'A' || m.from === 'B') && m.data.includes('"s1"'))).toBe(false)
    })
  }

  it('a refusal by the money gate still shows what the device read (#610)', async () => {
    // The refusal asks the member to compare the payment with the proposal, so the reading has to
    // be on screen when the gate says no.
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    A.decision = 'mismatch'
    B.decision = 'mismatch'
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    expect(A.errors).toContain('net.err.notApproved')
    expect(A.what?.outputs.map((o) => o.zat)).toEqual([PAY.value, CHG.value])
  })

  it('a refused second payment does not keep showing the first one as what the device read (#610)', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus1 = new Bus()
    const A = makeDevice('A', bus1, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus1, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus1.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus1)
    expect(A.what).not.toBeNull()

    const bus2 = new Bus()
    for (const dev of [A, B]) {
      dev.machine.rearm()
      dev.bus = bus2
      dev.consumed = new Set()
      dev.sig = null
      dev.errors = []
    }
    bus2.post('helper', signRequestFor(patchOnce(withExpiry(dkgProvenPczt()), [0xa0, 0x9c, 0x01], [0xa8, 0xc3, 0x01])).json)
    await runCeremony(A, B, bus2)
    expect(A.errors).toContain('net.err.feeTooHigh')
    expect(A.what, 'the panel renders this under the refusal').toBeNull()
  })

  // Each code the WASM refuses with reaches the member as its own message, through the real machine
  // and the real WASM, and nothing is signed. The patches are the fixture's own wire bytes, read in
  // konclave-wasm's tests: an output is `out_ciphertext tail ++ Some(recipient) ++ Some(value)`.
  it('a change output claiming another receiver is refused as an output mismatch (#610)', async () => {
    const pczt = patchOnce(withExpiry(dkgProvenPczt()), wireOut(CHG.anchor, CHG.recipient, CHG.value), wireOut(CHG.anchor, PAY.recipient, CHG.value))
    await refusedWith(pczt, 'net.err.outputMismatch')
  })

  it('a label that is not an address is refused as a label mismatch (#610)', async () => {
    await refusedWith(patchOnce(withExpiry(dkgProvenPczt()), labelWire(PAY.label), labelWire('Alice')), 'net.err.labelMismatch')
  })

  it('a payment its recipient cannot open is refused as an output mismatch (#610)', async () => {
    const slice = hexb(PAY.enc200)
    await refusedWith(patchOnce(withExpiry(dkgProvenPczt()), slice, slice.map((b) => b ^ 0xff)), 'net.err.outputMismatch')
  })

  // A refusal has to be the end of that transaction on this device, not a pause. The machine marked
  // the ceremony started and loaded its spends BEFORE the gate decided, so a `signed` for spend 0,
  // posted by anyone into the room, moved a refusing device on to spend 1 and the rest of the very
  // transaction it had refused, and the coordinating seat returned their signatures to the helper.
  // The decisive check: after the refusal, nothing this device sends may carry a commitment, a share
  // or a signature, whatever arrives.
  for (const [why, pczt, gate, key] of [
    ['the money gate', () => withExpiry(dkgProvenPczt()), 'mismatch', 'net.err.notApproved'],
    ['the fee rule', () => patchOnce(withExpiry(dkgProvenPczt()), [0xa0, 0x9c, 0x01], [0xa8, 0xc3, 0x01]), 'match', 'net.err.feeTooHigh'],
  ] as const) {
    it(`a refusal by ${why} stays a refusal when a forged "signed" arrives (#610)`, async () => {
      const { s0, s1, groupVk, pubkeys } = dkg2of3()
      const bus = new Bus()
      const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
      const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
      A.decision = gate
      B.decision = gate
      bus.post('helper', signRequestFor(pczt()).json)
      await runCeremony(A, B, bus)
      expect(A.errors).toContain(key)
      const refusedAt = bus.msgs.length

      bus.post('evil', JSON.stringify({ type: 'signed', sig: b64(new Uint8Array(64)), ok: true, k: 0 }))
      await runCeremony(A, B, bus)

      const after = bus.msgs.slice(refusedAt).filter((m) => m.from === 'A' || m.from === 'B')
      expect(after.map((m) => m.data.slice(0, 40)), 'nothing signed after the refusal').toEqual([])
      expect(A.sig).toBeNull()
      expect(B.sig).toBeNull()
    })
  }

  // Each spend is checked against THIS vault's key before the device takes part. The transaction
  // below is the fixture with the randomizer of its first spend changed to another valid value: its
  // sighash does not cover the randomizer, so the sighash check passes and only this check refuses.
  const alpha0 = hexb('63267dad44b3621cd5246056295def55bd012cb053de4ba7af406e35d4ba4734')
  const notThisKey = () => patchOnce(withExpiry(dkgProvenPczt()), alpha0, [5, ...Array(31).fill(0)])

  it('a spend that is not under this vault\'s key is refused before round one, in neutral words', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    // The device read an earlier payment: its reading must be gone when this refusal shows.
    A.what = { outputs: [{ zat: 1, addr: null, recipient: null }], feeZat: 1 }
    bus.post('helper', signRequestFor(notThisKey(), withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    expect(A.errors).toEqual(['net.err.notBuiltForVault'])
    expect(A.what, 'no earlier reading is left under the refusal').toBeNull()
    expect(A.sig).toBeNull()
    expect(B.sig).toBeNull()
    expect(bus.msgs.some((m) => (m.from === 'A' || m.from === 'B') && m.data.includes('"s1"'))).toBe(false)
  })

  it('and a valid package that follows does not make the device sign it', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus.post('helper', signRequestFor(notThisKey(), withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    const refusedAt = bus.msgs.length
    // The honest transaction, under the same tag, arrives afterwards.
    const honest = withExpiry(dkgProvenPczt())
    bus.post('A', JSON.stringify({ type: 'sreq', msg: b64(pcztSighash(honest)), pczt: b64(honest) }))
    await runCeremony(A, B, bus)
    const after = bus.msgs.slice(refusedAt).filter((m) => m.from === 'A' || m.from === 'B')
    expect(after.filter((m) => m.data.includes('"s1"') || m.data.includes('"s2"')), 'no commitment or share leaves').toEqual([])
    expect(A.sig).toBeNull()
    expect(B.sig).toBeNull()
  })

  it('the engine sentence goes to the log, not to the screen', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const logs: string[] = []
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }), undefined, 2, logs)
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus.post('helper', signRequestFor(notThisKey(), withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    expect(A.errors.join(' ')).not.toMatch(/\[rk\]|\[alpha\]/)
    expect(logs.some((l) => l.includes('[rk]'))).toBe(true)
  })

  it('a device whose record of the vault key is not its package\'s key refuses everything', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const wrong = groupVk.slice()
    wrong[0] = wrong[0]! ^ 1
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk: wrong, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    expect(A.errors).toEqual(['net.err.vaultRecordMismatch'])
    expect(bus.msgs.some((m) => m.from === 'A' && m.data.includes('"s1"'))).toBe(false)
  })

  // The comparison of the record with the package is the only thing that refuses here: the record
  // names ANOTHER vault (the seeded 3-of-4) and the transaction is built for THAT vault, so every
  // spend is under the key the record gives. A device that took the record's word would read it.
  it('a record that names another vault, with a transaction built for that vault, is refused by the comparison alone', async () => {
    const other = fixtureVault(3, 4)!
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk: other.groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const pczt = withExpiry(other.pczt())
    expect(parseAlphas(pczt, other.groupVk).length, 'the transaction is readable under the key on record').toBeGreaterThan(0)
    bus.post('helper', signRequestFor(pczt, pczt, other.groupVk).json)
    await runCeremony(A, B, bus)
    expect(A.errors).toEqual(['net.err.vaultRecordMismatch'])
    expect(bus.msgs.some((m) => m.from === 'A' && m.data.includes('"s1"'))).toBe(false)
  })

  // The refusal is the end of that transaction on this device. The first request arrives inline
  // (no stored helper request to read again), and a different, valid one follows with another
  // sighash: nothing may leave.
  it('after the refusal, a valid request with another sighash does not make the device sign', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const bad = notThisKey()
    bus.post('A', JSON.stringify({ type: 'sreq', msg: b64(pcztSighash(bad)), pczt: b64(bad) }))
    await runCeremony(A, B, bus)
    expect(B.errors).toEqual(['net.err.notBuiltForVault'])
    const refusedAt = bus.msgs.length
    const honest = withExpiry(dkgProvenPczt(), honestExpiry() + 1)
    expect(bytesEqual(pcztSighash(honest), pcztSighash(bad))).toBe(false)
    bus.post('A', JSON.stringify({ type: 'sreq', msg: b64(pcztSighash(honest)), pczt: b64(honest) }))
    await runCeremony(A, B, bus)
    const after = bus.msgs.slice(refusedAt).filter((m) => m.from === 'A' || m.from === 'B')
    expect(after.filter((m) => m.data.includes('"s1"') || m.data.includes('"s2"')), 'no commitment or share leaves').toEqual([])
    expect(B.sig).toBeNull()
  })

  it('a spend with an empty randomizer is refused as well', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const logs: string[] = []
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }), undefined, 2, logs)
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    // Its key is the vault's own (consistent with the empty value), so only that check sees it.
    const empty = patchOnce(patchOnce(withExpiry(dkgProvenPczt()), alpha0, Array(32).fill(0)), Array.from(dkgFirstSpendKey()), Array.from(groupVk))
    bus.post('helper', signRequestFor(empty, withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    expect(A.errors).toEqual(['net.err.notBuiltForVault'])
    expect(logs.some((l) => l.includes('[alpha]')), 'refused for the randomizer, not for the key').toBe(true)
    expect(A.sig).toBeNull()
  })

  // Final review of #610. After a final refusal the device has nothing left to say about that
  // transaction: a forged package posted afterwards under another seat's tag used to make it report
  // `notCoordinator`, which replaced the refusal on the panel (the panel keeps the last error), took
  // the reading off the screen and offered a retry, which is what the coordinator the refusal
  // exposes would want.
  it('a forged message after a refusal does not replace the refusal (#610)', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    A.decision = 'mismatch'
    B.decision = 'mismatch'
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    bus.post('B', JSON.stringify({ type: 'sp', signers: [1, 2], sp: b64(new Uint8Array(32)), msg: b64(new Uint8Array(32)), k: 0 }))
    await runCeremony(A, B, bus)
    expect(A.errors).toEqual(['net.err.notApproved'])
    expect(B.errors).toEqual(['net.err.notApproved'])
  })

  // Each barrier against signing a refused transaction, proven on its own. The forged-"signed" tests
  // above pass while either one holds; these two fail when the one they name is removed.
  async function runThree(A: Device, B: Device, C: Device, bus: Bus) {
    let prev = -1
    for (let r = 0; bus.msgs.length !== prev && r < 60; r++) {
      prev = bus.msgs.length
      await pump(A, bus)
      await pump(B, bus)
      await pump(C, bus)
    }
  }

  it('a coordinating seat that refused does not coordinate the seats that approved (`cleared`, #610)', async () => {
    const { s0, s1, s2, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const C = makeDevice('C', bus, () => ({ keyPackage: s2.keyPackage(), groupVk, pubkeys }))
    A.decision = 'mismatch' // seat 1 refuses; seats 2 and 3 approve
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await runThree(A, B, C, bus)
    expect(A.errors).toContain('net.err.notApproved')
    // A's only post is the `sreq` it sends before it has read the transaction.
    const fromA = bus.msgs.filter((m) => m.from === 'A' && !m.data.includes('"sreq"')).map((m) => m.data.slice(0, 40))
    expect(fromA, 'nothing from the refusing coordinator after the sreq').toEqual([])
    expect(B.sig).toBeNull()
    expect(C.sig).toBeNull()
  })

  it('a "signed" from the coordinating seat that does not verify here is neither recorded nor followed (#610)', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    // Posted under the coordinator's own tag (the relay lets a poster name itself), before the run.
    bus.post('A', JSON.stringify({ type: 'signed', sig: b64(new Uint8Array(64).fill(7)), ok: true, k: 0 }))
    await runCeremony(A, B, bus)
    expect(A.sig?.ok).toBe(true)
    const resp = bus.msgs.find((m) => m.from === 'A' && m.data.includes(RESPONSE_KIND))
    expect(resp, 'the coordinator answered the helper').toBeDefined()
    expect(resp!.data.includes('0707070707'), 'the forged signature is not in the answer').toBe(false)
  })

  it('refusalKey maps each bracketed code, with or without the Error: prefix (#610)', () => {
    expect(refusalKey('[fee] x')).toBe('net.err.feeTooHigh')
    expect(refusalKey('[clock] x')).toBe('net.err.feeClock')
    expect(refusalKey('Error: [commitment] x')).toBe('net.err.outputMismatch')
    expect(refusalKey('[undecryptable] x')).toBe('net.err.outputMismatch')
    expect(refusalKey('[dummy] action 1 still carries a dummy spending key')).toBe('net.err.unexpectedShape')
    expect(refusalKey('[label] x')).toBe('net.err.labelMismatch')
    expect(refusalKey('[shape] x')).toBe('net.err.unexpectedShape')
    expect(refusalKey('[expiry] x')).toBe('net.err.expiry')
    expect(refusalKey('[network] x')).toBe('net.err.network')
    expect(refusalKey('[locktime] x')).toBe('net.err.locktime')
    expect(refusalKey('[viewingkey] x')).toBe('net.err.viewingKey')
    expect(refusalKey('[viewingkeywrong] x')).toBe('net.err.viewingKeyWrong')
    expect(refusalKey('[receivers] x')).toBe('net.err.approvalUnknown')
    expect(refusalKey('failed to parse PCZT')).toBe('net.err.unreadablePczt')
  })

  it('a transaction this device cannot confirm by its own clock gets no share, and says why', async () => {
    // The vector as it is: a testnet transaction, valid far beyond the window a payment built now
    // on mainnet allows. Whoever held it signed could broadcast it much later.
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt(), VECTOR_EXPIRY)).json)
    await runCeremony(A, B, bus)
    expect(A.sig).toBeNull()
    expect(A.errors).toContain('net.err.expiry')
    expect(bus.msgs.some((m) => m.from === 'A' && m.data.includes('"s1"'))).toBe(false)
  })

  // A payment that spends a note is bound, spend by spend, to the vault's viewing key. A device
  // with none says so and signs nothing; one that was handed a key that is not the vault's refuses
  // too, so a key the coordinator chose can only stop a signature, never change what is signed.
  const WRONG_KEY = 'uview1z2nst9y9367acqqykyws80hrc3df87ffnwvtvx3ggf3tvx342sncxxfztdgfk67a0xk4c0wptspqyc4k59ucqrtxgdka96ktjudm5gr65d8aaq6js0jpwrfryrafzu82axyezm9e6y5r96z7hk8a04zpvs5896xeze9pmpwwymh5h7xeae79wscp2c08j'
  for (const [what, key, shown] of [['no viewing key', null, 'net.err.viewingKey'], ['a key that is not the vault\u2019s', WRONG_KEY, 'net.err.viewingKeyWrong']] as const) {
    it(`refuses, before any share moves, with ${what}`, async () => {
      const { s0, s1, groupVk, pubkeys } = dkg2of3()
      const bus = new Bus()
      const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
      const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
      A.viewingKey = key
      B.viewingKey = key
      bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
      await runCeremony(A, B, bus)
      expect(A.sig).toBeNull()
      expect(A.errors).toContain(shown)
      expect(bus.msgs.some((m) => (m.from === 'A' || m.from === 'B') && m.data.includes('"s1"'))).toBe(false)
    })
  }

  // What the member is told depends on why there is no usable key, because the advice differs: out of
  // reach (try again), not this vault's (do not, tell the others), this device's own record missing
  // (reload), and a vault that never serves one (protect it first).
  const refusedFor = async (set: (d: Device) => void, key: string) => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    set(A)
    set(B)
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    expect(A.sig).toBeNull()
    expect(A.errors).toContain(key)
    expect(bus.msgs.some((m) => (m.from === 'A' || m.from === 'B') && m.data.includes('"s1"'))).toBe(false)
  }
  const OTHER_RECEIVERS = [
    '0d'.repeat(43),
    '0e'.repeat(43),
  ]
  it('a key that does not derive the receivers this device recorded is not this vault\u2019s: do not retry', async () => {
    // The vector's own key, and the receivers of another vault. Only the reading's key check, which
    // the export reaches through `read_for_signing_keyed`, can refuse this: nothing else here differs.
    await refusedFor((d) => { d.receivers = OTHER_RECEIVERS }, 'net.err.viewingKeyWrong')
  })
  it('a device with no recorded receivers cannot check the key and says its record did not load', async () => {
    await refusedFor((d) => { d.receivers = null }, 'net.err.approvalUnknown')
  })
  it('a vault that never serves its key is told apart from one out of reach', async () => {
    await refusedFor((d) => { d.viewingKey = new OpenVaultError() }, 'net.err.viewingKeyOpenVault')
    await refusedFor((d) => { d.viewingKey = null }, 'net.err.viewingKey')
  })

  // The key is a viewing key: it reads the vault's history. Not in the log, not in an error, not in
  // the console, whether the ceremony runs or is refused.
  it('never lets the viewing key into a log line, an error or the console', async () => {
    const seen: string[] = []
    const logs: string[] = []
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { seen.push(a.map(String).join(' ')) }),
    )
    try {
      for (const set of [(_d: Device) => {}, (d: Device) => { d.viewingKey = 'uview1' + 'q'.repeat(60) }, (d: Device) => { d.receivers = OTHER_RECEIVERS }]) {
        const { s0, s1, groupVk, pubkeys } = dkg2of3()
        const bus = new Bus()
        const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }), undefined, 2, logs)
        const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }), undefined, 2, logs)
        set(A)
        set(B)
        bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
        await runCeremony(A, B, bus)
        seen.push(...A.errors, ...B.errors)
      }
    } finally {
      spies.forEach((x) => x.mockRestore())
    }
    seen.push(...logs)
    expect(seen.length).toBeGreaterThan(0)
    for (const line of seen) {
      expect(line).not.toMatch(/uview/)
      expect(line).not.toContain(VECTOR_VIEWING_KEY)
    }
  })
  it('the machine and the one place that gets the key put neither in a log, an error or the console', () => {
    for (const f of ['./signing-machine.ts', './vault-receivers.ts']) {
      const risky = codeOf(f)
        .split('\n')
        .filter((l) => /(onLog|onError|console\.|\.log\()/.test(l) && /(ufvk|keys\b|viewingKey\(|\bheld\b)/.test(l))
      expect(risky, f).toEqual([])
    }
  })

  it('a viewing key that cannot be fetched is no viewing key, not a crash', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const viewingKey = vi.fn(async () => { throw new Error('offline') })
    ;(A.machine as unknown as { d: { viewingKey: () => Promise<string | null> } }).d.viewingKey = viewingKey
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    expect(viewingKey).toHaveBeenCalled()
    expect(A.errors).toContain('net.err.viewingKey')
    expect(A.sig).toBeNull()
  })

  // The key is asked for asynchronously. A `rearm` while that answer is pending (the member moved to
  // the next proposal) starts a new ceremony; what the pending answer was for belongs to the old one
  // and must not start, or be kept, in the new one.
  const gatedKey = (dev: Device, gateCall: number) => {
    let calls = 0
    let release: () => void = () => {}
    const held = new Promise<void>((r) => { release = r })
    ;(dev.machine as unknown as { d: { viewingKey: () => Promise<string | null> } }).d.viewingKey = async () => {
      calls++
      if (calls === gateCall) await held
      return VECTOR_VIEWING_KEY
    }
    return { calls: () => calls, release: () => release() }
  }
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 0))
    expect(cond()).toBe(true)
  }
  const internals = (dev: Device) => dev.machine as unknown as { started: boolean; heldReqs: Map<string, unknown> }

  it('a rearm while the key is asked for in onSreq does not start the old ceremony in the new one', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    // B's first ask is the held request's; the second is onSreq's, held until after the rearm.
    const gate = gatedKey(B, 2)
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await pump(A, bus)
    expect(bus.msgs.some((m) => m.from === 'A' && m.data.includes('"sreq"'))).toBe(true)
    const draining = pump(B, bus)
    await until(() => gate.calls() >= 2)
    B.machine.rearm()
    gate.release()
    await draining
    expect(internals(B).started).toBe(false)
    expect(B.errors).toEqual([])
    // The next payment, in its own room, signs.
    for (const d of [A, B]) {
      d.machine.rearm()
      d.consumed = new Set()
    }
    const next = new Bus()
    A.bus = next
    B.bus = next
    next.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, next)
    expect(A.sig?.ok).toBe(true)
    expect(B.sig?.ok).toBe(true)
  })

  it('a rearm while the key is asked for in tryHelperRequest keeps nothing of the old request', async () => {
    const { s0, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const gate = gatedKey(A, 1)
    const asking = A.machine.tryHelperRequest(readRequest(signRequestFor(withExpiry(dkgProvenPczt())).json)!)
    await until(() => gate.calls() >= 1)
    A.machine.rearm()
    gate.release()
    expect(await asking).toBe(false)
    expect(internals(A).heldReqs.size).toBe(0)
    expect(bus.msgs.some((m) => m.data.includes('"sreq"'))).toBe(false)
  })

  // The claim and the record are asked for asynchronously too, and a `rearm` can land while either is out.
  const held = <T,>(answer: T) => {
    let calls = 0
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    return { fn: async () => { calls++; await gate; return answer }, calls: () => calls, release: () => release() }
  }
  const typeFrom = (bus: Bus, from: string, type: string) =>
    bus.msgs.some((m) => { try { return m.from === from && (JSON.parse(m.data) as { type?: string }).type === type } catch { return false } })

  it('a rearm while the claim is out clears nothing and sends no commitment into the next ceremony', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const claim = held(true)
    ;(B.machine as unknown as { d: { claim: () => Promise<boolean> } }).d.claim = claim.fn
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await pump(A, bus)
    const draining = pump(B, bus)
    await until(() => claim.calls() >= 1)
    B.machine.rearm()
    claim.release()
    await draining
    expect((B.machine as unknown as { cleared: boolean }).cleared).toBe(false)
    expect(typeFrom(bus, 'B', 's1')).toBe(false)
    expect(B.errors).toEqual([])
  })

  it('a rearm while the record is out answers no package and says no mismatch in the next ceremony', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    for (let i = 0; i < 20 && !typeFrom(bus, 'A', 'sp'); i++) {
      await pump(A, bus)
      if (typeFrom(bus, 'A', 'sp')) break
      await pump(B, bus)
    }
    expect(typeFrom(bus, 'A', 'sp'), 'the package is on the bus').toBe(true)
    const record = held(undefined)
    ;(B.machine as unknown as { d: { record: () => Promise<void> } }).d.record = record.fn
    const draining = pump(B, bus)
    await until(() => record.calls() >= 1)
    B.machine.rearm()
    record.release()
    await draining
    expect(typeFrom(bus, 'B', 's2')).toBe(false)
    expect(B.errors).toEqual([])
  })

  it('the machine reads what it signs on through readForSigning alone', () => {
    const src = codeOf('./signing-machine.ts')
    expect(src).toMatch(/JSON\.parse\(readForSigning\(pczt, this\.d\.ourReceivers\(\), ufvk, deviceGroupKey\(this\.d\.signingMaterial\(\)\)\)\)/)
    // ...with the key from the one place a device gets it, and never from the request.
    expect(src).toMatch(/ufvk: await this\.d\.viewingKey\(\)/)
    expect(src).not.toMatch(/readPayment\(/)
  })

  it('every awaiting spend is checked against the vault key BEFORE the payment is read', () => {
    // The device's count of what a payment needs treats a spend that awaits a signature as the
    // vault's own; it relies on `parseAlphas` (the rk check, `spends_to_sign_for`) having refused any
    // that is not, so the order is part of the rule. Moving the reading above it, or letting a refusal
    // fall through, leaves the count to something that never checked.
    const src = codeOf('./signing-machine.ts')
    const check = src.indexOf('parseAlphas(pczt')
    const read = src.indexOf('readForSigning(pczt')
    expect(check, 'the spends are checked in the machine').toBeGreaterThan(-1)
    expect(read, 'the payment is read in the machine').toBeGreaterThan(-1)
    expect(check).toBeLessThan(read)
    const between = src.slice(check, read)
    // A refusal of the spends returns before the reading (`vet`), and its caller reports it.
    expect(between).toMatch(/catch \(err\) \{\s*return \{ stage: 'spends'/)
  })

  it('an unreadable set of spends is refused OUT LOUD, never thrown into the void (#364)', async () => {
    // `pump()` is try/FINALLY with no catch, and nothing above it catches either - not
    // `background-signer.feed`, not `background-session.onMessage`. So an uncaught throw here leaves
    // the relay subscription with an unhandled rejection and the member with NOTHING on screen.
    // Trading a wrong signature for a silent stall is not a fix, which is why the refusal has to be
    // reported rather than raised.
    const { s0, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    // Built BEFORE the fault is armed: the helper's request is assembled with the same reader, and
    // a request that could not be built is a different test.
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)

    alphaFault.message = 'mixed Orchard+Ironwood spends are not supported by this bridge'
    try {

      // The assertion that matters: this must not reject.
      await expect(pump(A, bus)).resolves.toBeUndefined()

      expect(A.errors.length, 'the device must say it refused').toBeGreaterThan(0)
      expect(
        A.errors.join(' '),
        'and the engine reason must reach the member - "a refusal that does not say why costs hours"',
      ).toContain('mixed Orchard+Ironwood')
      expect(
        bus.msgs.some((m) => m.from === 'A' && m.data.includes('"s1"')),
        'and no commitment may leave a device that refused',
      ).toBe(false)
    } finally {
      alphaFault.message = null
    }
  })

  it('H1 round 2: a coordinator cannot swap the message in the SigningPackage (#354)', async () => {
    // The `sreq` check binds round 1 to the sighash this device computed from its OWN PCZT. Round 2
    // used to hand that back: `onSp` overwrote the local sighash with the coordinator's wire value,
    // unchecked, and the share is computed over the coordinator's SigningPackage. So an honest
    // device displayed the transaction it had verified and signed the one it was handed.
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))

    const pczt = withExpiry(dkgProvenPczt())
    bus.post('helper', signRequestFor(pczt).json)
    // Let round 1 happen, then intercept: replace the coordinator's `sp` with one claiming a
    // DIFFERENT message. The SigningPackage bytes are left alone, so only the claim changes - which
    // is exactly the part the device used to trust.
    await pump(A, bus)  // A binds to the request and posts its round-1 commitment
    await pump(B, bus)  // B does the same
    await pump(A, bus)  // A now has both commitments and posts the SigningPackage
    const sp = bus.msgs.find((m) => { try { return (JSON.parse(m.data) as { type?: string }).type === 'sp' } catch { return false } })
    expect(sp).toBeDefined()
    const body = JSON.parse(sp!.data) as { msg: string }
    body.msg = b64(new Uint8Array(32).fill(9))
    sp!.data = JSON.stringify(body)

    await runCeremony(A, B, bus)

    // B refuses rather than signing a message its own PCZT does not commit to.
    expect(B.errors.length).toBeGreaterThan(0)
    expect(bus.msgs.some((m) => { try { return (JSON.parse(m.data) as { type?: string }).type === 's2' && m.from === 'B' } catch { return false } })).toBe(false)
  })

  it('H1 round 2: a SigningPackage built over ANOTHER message is refused, though the claim beside it is right', async () => {
    // The test above changes the CLAIM (`msg`) and leaves the package alone. This is the other half,
    // and the one that matters: `msg` and `sp` travel as two independent fields, and the share is
    // computed over the message INSIDE `sp`. Checking the claim says nothing about the package. So a
    // coordinator that leaves `msg` honest and builds `sp` over a transaction of its own got a share
    // from an honest device, over a message that device never derived and never showed its owner.
    //
    // The forged package is built the way only the coordinator seat can build one: over the LIVE
    // round-1 commitments, which are public in the room, so frost-core's own check of the signer's
    // commitment passes. Nothing about it is malformed. The only thing wrong is what it signs.
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))

    const pczt = withExpiry(dkgProvenPczt())
    bus.post('helper', signRequestFor(pczt).json)
    await pump(A, bus)  // A binds to the request and posts its round-1 commitment
    await pump(B, bus)  // B does the same
    await pump(A, bus)  // A now has both commitments and posts the SigningPackage

    const typeOf = (m: Wire) => { try { return (JSON.parse(m.data) as { type?: string }).type } catch { return undefined } }
    const sp = bus.msgs.find((m) => typeOf(m) === 'sp')
    expect(sp).toBeDefined()
    const body = JSON.parse(sp!.data) as { sp: string; msg: string; signers: number[] }
    const honestMsg = body.msg

    const other = new Uint8Array(32).fill(9)
    const forged = new Coordinator(groupVk, pubkeys, other)
    for (const seat of body.signers) {
      const tag = Object.keys(SEATS).find((t) => SEATS[t] === seat)!
      const s1msg = bus.msgs.find((m) => m.from === tag && typeOf(m) === 's1')!
      forged.addCommitment(identifierBytes(seat), unb64((JSON.parse(s1msg.data) as { commit: string }).commit))
    }
    forged.prepare()
    body.sp = b64(forged.signingPackage())
    sp!.data = JSON.stringify(body)
    // The claim is untouched, and it is the sighash B derived from its own PCZT.
    expect(body.msg).toBe(honestMsg)
    expect(bytesEqual(unb64(body.msg), pcztSighash(pczt))).toBe(true)

    // Only B is driven from here. It is the device under test, and A would try to aggregate a
    // share made over a package it did not build, which fails for a reason this test is not about.
    await pump(B, bus)

    expect(
      bus.msgs.some((m) => m.from === 'B' && typeOf(m) === 's2'),
      'B must not contribute a share to a package that signs something else',
    ).toBe(false)
    expect(B.errors.length, 'and B must say it refused').toBeGreaterThan(0)
  })

  it('the machine has ONE way to make a share, and it is the one that binds the message', () => {
    // The wasm exports two round-2 functions. Both take the device's message; the seed one exists
    // for the self-contained demos (round2-callers.test.ts pins who calls it) and the randomizer
    // one is the real-transaction path. The money path must only ever reach the second. Comments are
    // stripped before looking, since a scan that can be satisfied by a comment checks nothing.
    const code = codeOf('./signing-machine.ts')
    expect(code).not.toMatch(/\bparticipantRound2\(/)
    const calls = code.match(/\bparticipantRound2WithRandomizer\(([\s\S]*?)\)\n/g) ?? []
    expect(calls.length, 'one call site').toBe(1)
    expect(calls[0], 'and it hands over the locally derived message').toContain('this.msg')
  })

  it('a message tagged for a DIFFERENT transaction is dropped, an untagged one is not (#354)', async () => {
    // The signing room is permanent per vault, so two payments signed around the same time share one
    // stream. `k` scopes a message to a spend within a transaction; `h` scopes it to the transaction.
    // An absent tag is from an older build and must still be accepted, or a rollout cuts devices off.
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))

    const pczt = withExpiry(dkgProvenPczt())
    bus.post('helper', signRequestFor(pczt).json)
    await runCeremony(A, B, bus)
    expect(A.sig?.ok).toBe(true)

    // Every message this ceremony put on the wire carries the same tag, and it is the sighash prefix
    // both devices derived independently.
    const tagged = bus.msgs
      .map((m) => { try { return JSON.parse(m.data) as { type?: string; h?: string } } catch { return null } })
      .filter((o): o is { type: string; h: string } => !!o?.h)
    expect(tagged.length).toBeGreaterThan(0)
    const expected = bytesToHex(pcztSighash(pczt)).slice(0, 16)
    for (const o of tagged) expect(o.h).toBe(expected)
  })

  it('re-arm: the SAME machines sign a SECOND payment (fresh room) to a new verifying signature', async () => {
    // The background signer (Stage 3) reuses one machine across payments. Prove a machine signs
    // payment 1, `rearm()`s, and signs payment 2 in its OWN fresh room to another verifying sig,
    // with fresh nonces (so even the same tx yields a different, valid signature). /net never calls
    // rearm(), so its once-per-session behavior is unchanged.
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus1 = new Bus()
    const A = makeDevice('A', bus1, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus1, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))

    // Payment 1.
    const pczt = withExpiry(dkgProvenPczt())
    bus1.post('helper', signRequestFor(pczt).json)
    await runCeremony(A, B, bus1)
    expect(A.machine.isDone()).toBe(true)
    expect(B.machine.isDone()).toBe(true)
    expect(A.sig?.ok).toBe(true)
    expect(B.sig?.ok).toBe(true)
    const sig1 = A.sig!.hex

    // Re-arm both devices into a NEW room (the provider's contract: never re-arm inside a used room).
    const bus2 = new Bus()
    for (const dev of [A, B]) {
      dev.machine.rearm()
      dev.bus = bus2
      dev.consumed = new Set()
      dev.sig = null
      dev.errors = []
      expect(dev.machine.isDone()).toBe(false) // rearm cleared the finished flag
    }

    // Payment 2 (same tx here; fresh nonces make the signature different but still valid).
    bus2.post('helper', signRequestFor(pczt).json)
    await runCeremony(A, B, bus2)
    expect(A.errors).toEqual([])
    expect(B.errors).toEqual([])
    expect(A.machine.isDone()).toBe(true)
    expect(A.sig?.ok).toBe(true)
    expect(B.sig?.ok).toBe(true)
    expect(A.sig?.hex).toBe(B.sig?.hex) // the two devices agree on payment 2's signature
    expect(A.sig!.hex).not.toBe(sig1) // fresh nonces -> a genuinely new ceremony, not a replay
  })
})

describe('who coordinates is asked in one place (#519)', () => {
  // The defect this repo produces most is one rule with two implementations and only one of them
  // updated (#424, #425, #439, #349). #519 is its purest form: the coordinator's seat was written
  // into `coordinateIfReady` and simply never written into `onSp`, so for two rounds of hardening
  // every device answered "yes" to a package from anyone. The rule now has a name, and this asserts
  // the name is the only way to ask - a second bare literal is how the drift starts again.
  const SRC = codeOf('./signing-machine.ts')

  it('no seat is compared against a bare literal 1', () => {
    const offenders = SRC.split('\n')
      .map((line, i) => ({ line: line.trim(), n: i + 1 }))
      .filter(({ line }) => /\w*[sS]eat\w*\s*(\(\))?\s*[!=]==\s*1\b/.test(line))
      .map(({ line, n }) => `signing-machine.ts:${n}  ${line}`)

    expect(offenders, `these ask who coordinates with a literal instead of isCoordinator:\n${offenders.join('\n')}`).toEqual([])
  })

  // SIGNER-SEAT1: there is no fixed coordinator seat any more. The coordinator is the tag the room
  // named (the device whose signature completed the quorum), and the machine asks it in one place.
  it('no fixed coordinator seat is left in the machine', () => {
    expect(SRC).not.toMatch(/COORDINATOR_SEAT/)
  })

  it('every step that asks who coordinates goes through one method', () => {
    expect(SRC.match(/coordinatorTag\(\)/g)?.length ?? 0, 'read from the deps in exactly one place').toBe(1)
    expect(SRC).toMatch(/private isCoordinator\(tag: string\)/)
  })

  it('both ceremony drivers say who coordinates at their construction site', () => {
    expect(codeOf('./background-session.ts')).toMatch(/coordinatorTag: \(\) => this\.coordinatorTag\(\)/)
    expect(codeOf('./screens/NetVault.tsx')).toMatch(/coordinatorTag: \(\) =>/)
  })
})

describe('the coordinator is fixed for a ceremony once it starts (SIGNER-SEAT1)', () => {
  it('the device the room named coordinates, and a later change in the room does not move it', async () => {
    // A withdrawal by any seat resets the room's tally, and with it who it names. Read live, that would
    // let a member who never signed stall a send already under way (review I1).
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    A.coordinator = 'B'
    B.coordinator = 'B'
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await pump(B, bus); await pump(A, bus); await pump(B, bus)
    A.coordinator = null
    B.coordinator = null
    await runCeremony(A, B, bus)
    expect(bus.msgs.find((m) => m.data.includes('"type":"sp"'))?.from, 'B, the named device, built the package').toBe('B')
    expect(A.sig?.ok).toBe(true)
    expect(B.sig?.ok).toBe(true)
  })

  it('a device that does not know the coordinator yet leaves the request pending', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    A.coordinator = null
    B.coordinator = null
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    expect(bus.msgs.some((m) => m.data.includes('"type":"s1"')), 'nobody commits to a ceremony nobody coordinates').toBe(false)
    A.coordinator = 'A'
    B.coordinator = 'A'
    await runCeremony(A, B, bus)
    expect(A.sig?.ok).toBe(true)
  })

  it('a device on the old rule in the same room never gives a second share for one nonce', async () => {
    // A mixed vault (review I6): A still takes seat 1 as coordinator, B and C follow the room's C.
    const { s0, s1, s2, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const C = makeDevice('C', bus, () => ({ keyPackage: s2.keyPackage(), groupVk, pubkeys }))
    A.coordinator = 'A'
    B.coordinator = 'C'
    C.coordinator = 'C'
    const req = signRequestFor(withExpiry(dkgProvenPczt()))
    bus.post('helper', req.json)
    for (let i = 0; i < 12; i++) { await pump(A, bus); await pump(B, bus); await pump(C, bus) }
    for (const d of ['A', 'B', 'C']) {
      const shares = bus.msgs.filter((m) => m.from === d && m.data.includes('"type":"s2"'))
      const perSpend = new Map<number, number>()
      for (const m of shares) { const k = (JSON.parse(m.data) as { k: number }).k; perSpend.set(k, (perSpend.get(k) ?? 0) + 1) }
      for (const [k, n] of perSpend) expect(n, `${d} gave ${n} shares for spend ${k}`).toBe(1)
    }
  })
})

// The device reads the transaction it checks and signs the one it read. The request reaches a
// device twice (the sealed one from the helper, and the coordinator's own message, which may carry a
// transaction inline), so each test hands the two different transactions with a message that matches
// the one the signature would be made over. The gate answers `match` only for the approved payment.
describe('a device signs the transaction it checked', () => {
  // Another payment, built for the same vault (the Foundation's fixture). Its spends carry no value,
  // so a device refuses it at the reading, before the content gate is asked.
  const otherPczt = () => withExpiry(dkgOtherPczt(), honestExpiry(), OTHER_EXPIRY)
  const tagOf = (p: Uint8Array) => bytesToHex(pcztSighash(p)).slice(0, 16)
  const outputsOf = (p: Uint8Array) => JSON.stringify((JSON.parse(readPayment(p)) as { outputs: unknown[] }).outputs)

  async function run(helperPczt: Uint8Array, inlinePczt: Uint8Array, msgOf: Uint8Array) {
    const approved = withExpiry(dkgProvenPczt())
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const approvedOutputs = outputsOf(approved)
    for (const d of [A, B]) d.gate = (o) => (JSON.stringify(o) === approvedOutputs ? 'match' : 'mismatch')
    // Sealed, so the coordinator adds no message of its own and the one below is the only one.
    const spends = parseAlphas(helperPczt, dkgVaultKey()).map((s) => ({ index: s.index, alpha: bytesToHex(s.alpha) }))
    bus.post('helper', sealedV1(JSON.stringify({ kind: 'net-sign-request', sighash: bytesToHex(pcztSighash(helperPczt)), spends, pczt_hex: bytesToHex(helperPczt) })))
    bus.post('A', JSON.stringify({ type: 'sreq', msg: b64(msgOf), pczt: b64(inlinePczt) }))
    await runCeremony(A, B, bus)
    const s1Tags = bus.msgs
      .filter((m) => m.from === 'A' || m.from === 'B')
      .map((m) => { try { return JSON.parse(m.data) as { type?: string; h?: string } } catch { return {} } })
      .filter((p) => p.type === 's1')
      .map((p) => p.h)
    return { A, B, s1Tags, approvedTag: tagOf(approved) }
  }

  it('the first reading is of one transaction and the message of another: that request is refused, only the approved payment is signed', async () => {
    const approved = withExpiry(dkgProvenPczt())
    const other = otherPczt()
    const r = await run(approved, other, pcztSighash(other))
    expect(r.A.errors.length + r.B.errors.length, 'the request was refused').toBeGreaterThan(0)
    expect(r.s1Tags.every((h) => h === r.approvedTag), 'every commitment is for the approved payment').toBe(true)
    // The device holds the helper's request, so the sreq over another transaction is not taken for
    // it, and the coordinator's own request for the approved one then runs.
    expect(r.A.sig?.ok).toBe(true)
    expect(r.B.sig?.ok).toBe(true)
  })

  it('the helper request holds another transaction than the coordinator message: nothing is signed', async () => {
    const approved = withExpiry(dkgProvenPczt())
    const other = otherPczt()
    const r = await run(other, approved, pcztSighash(other))
    expect(r.A.errors.length + r.B.errors.length, 'the request was refused').toBeGreaterThan(0)
    // The other transaction is the Foundation's fixture, whose spends carry no value, so the reading
    // refuses it before the content gate is asked: a spend it cannot check is never signed. The gate
    // itself is tested where a device answers `mismatch` for a transaction it read.
    expect(r.A.errors).toContain('net.err.outputMismatch')
    expect(r.B.errors).toContain('net.err.outputMismatch')
    expect(r.s1Tags.every((h) => h === r.approvedTag), 'every commitment is for the approved payment').toBe(true)
    expect(r.A.sig).toBeNull()
    expect(r.B.sig).toBeNull()
  })
})

// F1 (#821): that a request OPENED is not that it came from the coordinator. Anyone who can read the
// wire has the devices' public keys and can seal a request to them, v1 or v2, for a transaction of
// their own. The device decides from the payment it approved, never from how the request arrived.
describe('a request sealed by a third party for a payment nobody approved is not signed (#821 F1)', () => {
  const outputsOf = (p: Uint8Array) => JSON.stringify((JSON.parse(readPayment(p)) as { outputs: unknown[] }).outputs)

  /** The member approved the payment of `approved`; a third party seals `wireFor(attackerPczt)`. */
  async function refused(wireFor: (p: Uint8Array) => string) {
    const approvedOutputs = outputsOf(withExpiry(dkgOtherPczt(), honestExpiry(), OTHER_EXPIRY))
    // A real, well-formed transaction that pays the vault's fixture payment: it passes the reading,
    // the sighash check and the fee bound, so the only thing standing between it and a share is
    // the question of whether it is the payment the member approved.
    const attacker = withExpiry(dkgProvenPczt())
    expect(outputsOf(attacker)).not.toBe(approvedOutputs)
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    for (const d of [A, B]) d.gate = (o) => (JSON.stringify(o) === approvedOutputs ? 'match' : 'mismatch')
    const wire = wireFor(attacker)
    // The reader took it: refusing an unreadable wire would pass this test for the wrong reason.
    expect(readRequest(wire)).toEqual({ sighash: bytesToHex(pcztSighash(attacker)), pcztHex: bytesToHex(attacker), sealed: true })
    bus.post('helper', wire)
    await runCeremony(A, B, bus)
    expect(A.errors).toEqual(['net.err.notApproved'])
    expect(B.errors).toEqual(['net.err.notApproved'])
    expect(A.sig).toBeNull()
    expect(B.sig).toBeNull()
    expect(bus.msgs.some((m) => (m.from === 'A' || m.from === 'B') && (m.data.includes('"s1"') || m.data.includes('"s2"')))).toBe(false)
  }
  const innerV1 = (p: Uint8Array) => JSON.stringify({
    kind: 'net-sign-request', sighash: bytesToHex(pcztSighash(p)),
    spends: parseAlphas(p, dkgVaultKey()).map((s) => ({ index: s.index, alpha: bytesToHex(s.alpha) })), pczt_hex: bytesToHex(p),
  })

  it('a sealed v1: no share', async () => { await refused((p) => sealedV1(innerV1(p))) })
  it('a sealed v2 with no content hash: no share, the same as v1', async () => { await refused((p) => sealedV2(pcztSighash(p), p)) })
  it('a sealed v2 carrying a content hash of its own: no share, the hash binds nothing yet', async () => {
    await refused((p) => sealedV2(pcztSighash(p), p, new Uint8Array(32).fill(0x22)))
  })
})

// A share that does not belong does not end the ceremony: the coordinator checks each share before
// it counts, and the valid one that follows completes the signature.
describe('SigningMachine - a share that does not check out is left out, the ceremony goes on', () => {
  const typeOf = (m: Wire) => { try { return (JSON.parse(m.data) as { type?: string }).type } catch { return undefined } }
  /** Start a 2-of-3 ceremony with A (seat 1, coordinator) and B (seat 2), and stop the moment the
   *  signing package is on the bus, before either share: that is where an extra share would arrive. */
  async function untilPackage() {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    for (let i = 0; i < 20 && !bus.msgs.some((m) => typeOf(m) === 'sp'); i++) {
      await pump(A, bus) // A assembles the package here, so B has not read it yet
      if (bus.msgs.some((m) => typeOf(m) === 'sp')) break
      await pump(B, bus)
    }
    expect(bus.msgs.some((m) => typeOf(m) === 'sp'), 'the package is on the bus').toBe(true)
    return { A, B, bus }
  }
  const junk = () => b64(new Uint8Array(32).fill(7))

  it('a share from a seat that is not in the package does not count toward the threshold', async () => {
    const { A, B, bus } = await untilPackage()
    // Seat 3 is seated, but the package names seats 1 and 2. Its share cannot belong to this signature.
    bus.post('C', JSON.stringify({ type: 's2', share: junk(), k: 0 }))
    await runCeremony(A, B, bus)
    expect(A.errors).toEqual([])
    expect(A.sig?.ok, 'the valid shares still complete it').toBe(true)
    expect(B.sig?.ok).toBe(true)
  })

  it('a share that does not verify is dropped, named, and the valid one that follows completes it', async () => {
    const { A, B, bus } = await untilPackage()
    // Under seat 2's own tag, before seat 2's valid share. It is well formed for the wire and wrong
    // for the signature, so only the aggregate can tell.
    bus.post('B', JSON.stringify({ type: 's2', share: junk(), k: 0 }))
    await runCeremony(A, B, bus)
    expect(A.errors, 'the coordinator says a share was refused, and from which seat').toEqual(['net.err.badShare 2'])
    expect(A.sig?.ok, "seat 2's valid share then completes the signature").toBe(true)
    expect(B.sig?.ok).toBe(true)
    expect(A.sig?.hex).toBe(B.sig?.hex)
  })

  it('a share that is not even base64 neither counts nor throws out of the drain', async () => {
    const { A, B, bus } = await untilPackage()
    bus.post('B', JSON.stringify({ type: 's2', share: '!!! not base64 !!!', k: 0 }))
    bus.post('B', JSON.stringify({ type: 's2', share: 42, k: 0 }))
    await runCeremony(A, B, bus)
    expect(A.sig?.ok, "seat 2's valid share still completes it").toBe(true)
    expect(B.sig?.ok).toBe(true)
  })

  it('the coordinator\'s own share is the one it computed', async () => {
    const { A, B, bus } = await untilPackage()
    // The coordinator's own share is the one it computed.
    bus.post('A', JSON.stringify({ type: 's2', share: junk(), k: 0 }))
    await runCeremony(A, B, bus)
    expect(A.errors, 'nothing was refused, so nothing is said').toEqual([])
    expect(A.sig?.ok).toBe(true)
    expect(B.sig?.ok).toBe(true)
  })

  it('with three signers, one bad share takes out that share only and the valid ones stay', async () => {
    // A device sends its share once. Taking every share out because one was bad would leave the
    // valid ones unable to come back: this is the case that shows it.
    const { s0, s1, s2, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const mat = (s: { keyPackage: () => Uint8Array }) => () => ({ keyPackage: s.keyPackage(), groupVk, pubkeys })
    const A = makeDevice('A', bus, mat(s0), SEATS, 3)
    const B = makeDevice('B', bus, mat(s1), SEATS, 3)
    const C = makeDevice('C', bus, mat(s2), SEATS, 3)
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    for (let i = 0; i < 30 && !bus.msgs.some((m) => typeOf(m) === 'sp'); i++) {
      await pump(A, bus)
      if (bus.msgs.some((m) => typeOf(m) === 'sp')) break
      await pump(B, bus)
      await pump(C, bus)
    }
    expect(bus.msgs.some((m) => typeOf(m) === 'sp'), 'the package is on the bus').toBe(true)
    bus.post('C', JSON.stringify({ type: 's2', share: junk(), k: 0 }))
    let prev = -1
    for (let i = 0; i < 60 && bus.msgs.length !== prev; i++) {
      prev = bus.msgs.length
      await pump(A, bus)
      await pump(B, bus)
      await pump(C, bus)
    }
    expect(A.errors, 'seat 3 is named, once').toEqual(['net.err.badShare 3'])
    expect(A.sig?.ok, "seat 3's valid share then completes it, with seat 2's kept").toBe(true)
  })

  it('a share of the wrong length, or not a scalar, never takes the seat: the valid one still completes it', async () => {
    const { A, B, bus } = await untilPackage()
    for (const bad of [new Uint8Array(0), new Uint8Array(5), new Uint8Array(33), new Uint8Array(32).fill(0xff)]) {
      bus.post('B', JSON.stringify({ type: 's2', share: b64(bad), k: 0 }))
    }
    await runCeremony(A, B, bus)
    expect(A.errors, 'said once for the seat, however many it sent').toEqual(['net.err.badShare 2'])
    expect(A.sig?.ok, "seat 2's valid share is the first one accepted").toBe(true)
    expect(B.sig?.ok).toBe(true)
  })

  it('with three signers, a part that does not check out under a seat does not cost that seat its place', async () => {
    const { s0, s1, s2, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const mat = (s: { keyPackage: () => Uint8Array }) => () => ({ keyPackage: s.keyPackage(), groupVk, pubkeys })
    const A = makeDevice('A', bus, mat(s0), SEATS, 3)
    const B = makeDevice('B', bus, mat(s1), SEATS, 3)
    const C = makeDevice('C', bus, mat(s2), SEATS, 3)
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    for (let i = 0; i < 30 && !bus.msgs.some((m) => typeOf(m) === 'sp'); i++) {
      await pump(A, bus)
      if (bus.msgs.some((m) => typeOf(m) === 'sp')) break
      await pump(B, bus)
      await pump(C, bus)
    }
    // Both devices read the package and answer; the part under seat 3 sits BEFORE its valid share
    // in the room, after seat 2's.
    await pump(B, bus)
    bus.post('C', JSON.stringify({ type: 's2', share: junk(), k: 0 }))
    let prev = -1
    for (let i = 0; i < 60 && bus.msgs.length !== prev; i++) {
      prev = bus.msgs.length
      await pump(A, bus)
      await pump(B, bus)
      await pump(C, bus)
    }
    expect(A.errors).toEqual(['net.err.badShare 3'])
    expect(A.sig?.ok, 'all three valid shares were kept, seat 3\'s the first it sent').toBe(true)
  })

  it('the coordinator\'s own share is taken from its own computation, whatever order the room delivers in', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    // A's own package comes back to it LATE, as a relay may deliver it: hold it.
    let hold = true
    const handle = A.machine.handle.bind(A.machine)
    A.machine.handle = (async (m: { type?: string }, from: string) =>
      hold && m.type === 'sp' ? false : handle(m as never, from)) as typeof A.machine.handle
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    for (let i = 0; i < 20 && !bus.msgs.some((m) => typeOf(m) === 'sp'); i++) {
      await pump(A, bus)
      if (bus.msgs.some((m) => typeOf(m) === 'sp')) break
      await pump(B, bus)
    }
    await pump(B, bus) // B answers the package
    bus.post('A', JSON.stringify({ type: 's2', share: junk(), k: 0 }))
    await pump(A, bus) // an extra part and B's share arrive before A's own package does
    hold = false
    await runCeremony(A, B, bus)
    expect(A.errors).toEqual([])
    expect(A.sig?.ok, 'its own share is the one it computed').toBe(true)
  })

  it('a package that is not the one the coordinator sent is not read', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    let hold = true
    const otherPkg = b64(new Uint8Array(40).fill(9))
    const handle = A.machine.handle.bind(A.machine)
    A.machine.handle = (async (m: { type?: string; sp?: string }, from: string) =>
      hold && m.type === 'sp' && m.sp !== otherPkg ? false : handle(m as never, from)) as typeof A.machine.handle
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    for (let i = 0; i < 20 && !bus.msgs.some((m) => typeOf(m) === 'sp'); i++) {
      await pump(A, bus)
      if (bus.msgs.some((m) => typeOf(m) === 'sp')) break
      await pump(B, bus)
    }
    // A package other than the one A sent arrives before A's own comes back.
    const sent = JSON.parse(bus.msgs.find((m) => typeOf(m) === 'sp')!.data) as { msg: string; k: number }
    bus.post('A', JSON.stringify({ type: 'sp', signers: [1, 2], sp: otherPkg, msg: sent.msg, k: sent.k }))
    await pump(A, bus)
    hold = false
    await runCeremony(A, B, bus)
    expect(A.errors, 'A signs only the package it sent').toEqual([])
    expect(A.sig?.ok).toBe(true)
  })

  it('the engine checks one share on its own, for its signer, under the spend\'s alpha', () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const id0 = identifierBytes(1)
    const id1 = identifierBytes(2)
    const msg = new Uint8Array(32).fill(3)
    const alpha = new Uint8Array(hexb('b2ad61e8bf0de877dd01c52356526adf39b036ffed2e0217ece19407e1717624'))
    const a = participantRound1(s0.keyPackage())
    const b = participantRound1(s1.keyPackage())
    const coord = new Coordinator(groupVk, pubkeys, msg)
    coord.addCommitment(id0, a.commitment())
    coord.addCommitment(id1, b.commitment())
    coord.prepare()
    const sp = coord.signingPackage()
    const share0 = participantRound2WithRandomizer(sp, a, s0.keyPackage(), alpha, msg)
    const share1 = participantRound2WithRandomizer(sp, b, s1.keyPackage(), alpha, msg)
    expect(() => coord.checkShare(id0, share0, alpha)).not.toThrow()
    expect(() => coord.checkShare(id1, share1, alpha)).not.toThrow()
    expect(() => coord.checkShare(id1, share0, alpha), 'seat 1\'s share offered for seat 2').toThrow()
    expect(() => coord.checkShare(id0, share0, new Uint8Array(32).fill(1)), 'under another alpha').toThrow()
    expect(() => coord.checkShare(id0, share0.slice(0, 31), alpha)).toThrow()
    coord.addShare(id0, share0)
    coord.addShare(id1, share1)
    expect(coord.aggregateWithRandomizer(alpha).length).toBe(64)
  })
})

// Only the coordinator opens a signing request on the room, as only it opens round 2: the `sreq`
// comes out of the coordinator and nowhere else (`tryHelperRequest`). A request from any other device is
// not taken, and a request the helper did not send does not replace the one in hand while a
// ceremony is under way.
describe('a signing request is the coordinator\'s', () => {
  const otherPczt = () => new Uint8Array(readFileSync(new URL('../../konclave-wasm/tests/vectors/orchard_mainnet_two_spend.proven.pczt', import.meta.url)))
  const typeOf = (m: Wire) => { try { return (JSON.parse(m.data) as { type?: string }).type } catch { return undefined } }
  const otherSreq = (p: Uint8Array) => JSON.stringify({ type: 'sreq', msg: b64(pcztSighash(p)), pczt: b64(p) })

  it('an sreq from a seated device that is not the coordinator starts nothing, and the valid one still runs', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    // Seat 3 is seated and is not the coordinator: a request from it is not taken.
    bus.post('C', otherSreq(otherPczt()))
    await runCeremony(A, B, bus)
    expect(B.errors, 'B says it ignored a request that is not the coordinator\'s').toContain('net.err.notCoordinator')
    expect(A.sig?.ok).toBe(true)
    expect(B.sig?.ok, 'B signed the approved transaction').toBe(true)
  })

  it('an sreq from a tag that holds no seat waits, unread, and starts nothing', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    bus.post('X', otherSreq(otherPczt()))
    await runCeremony(A, B, bus)
    expect(B.errors, 'a tag not seated yet is waited for, not reported').toEqual([])
    expect(A.sig?.ok).toBe(true)
    expect(B.sig?.ok, 'B signed the approved transaction').toBe(true)
  })

  it('a request that arrives while the device holds the helper\'s request does not replace it', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    // The device holds the helper's request already; a PCZT inline in a later request does not
    // replace it.
    bus.post('A', otherSreq(otherPczt()))
    await runCeremony(A, B, bus)
    expect(B.sig?.ok, 'B signed the transaction the helper asked for').toBe(true)
    expect(A.sig?.ok).toBe(true)
  })

  it('a raw request posted after the helper\'s does not displace it, and the coordinator asks once', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    // Anyone who can write to the room posts another raw request right behind the helper's.
    bus.post('Z', signRequestFor(otherPczt(), withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    expect(bus.msgs.filter((m) => m.from === 'A' && typeOf(m) === 'sreq'), 'the coordinator asked once').toHaveLength(1)
    expect(A.sig?.ok, 'A signed the approved transaction').toBe(true)
    expect(B.sig?.ok, 'B signed the approved transaction').toBe(true)
  })

  const tamper = (json: string, f: (r: Record<string, unknown>) => void) => {
    const r = JSON.parse(json) as Record<string, unknown>
    f(r)
    return JSON.stringify(r)
  }

  it('a raw request posted BEFORE the helper\'s, that no device would sign, is not the one asked for', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const honest = signRequestFor(withExpiry(dkgProvenPczt())).json
    // A few bytes of junk, and a request that names a transaction other than the one it carries.
    // (A readable transaction this vault would refuse, posted first while the coordinator is known,
    // is still asked for and refused, as before this change: that needs the round messages
    // authenticated, which is not this fix.)
    bus.post('Z', tamper(honest, (r) => { r.pczt_hex = '00'; r.sighash = 'ab'.repeat(32) }))
    bus.post('Z', tamper(honest, (r) => { r.sighash = 'ab'.repeat(32) }))
    bus.post('helper', honest)
    await runCeremony(A, B, bus)
    expect(A.sig?.ok, 'A signed the approved transaction').toBe(true)
    expect(B.sig?.ok, 'B signed the approved transaction').toBe(true)
  })

  it('a raw request that borrows the helper\'s sighash over other bytes does not take its place', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const honest = signRequestFor(withExpiry(dkgProvenPczt())).json
    const other = JSON.parse(signRequestFor(otherPczt(), withExpiry(dkgProvenPczt())).json) as { pczt_hex: string }
    bus.post('Z', tamper(honest, (r) => { r.pczt_hex = other.pczt_hex }))
    bus.post('helper', honest)
    await runCeremony(A, B, bus)
    expect(A.sig?.ok).toBe(true)
    expect(B.sig?.ok).toBe(true)
  })

  it('a request whose transaction is not the one it names, alone, is refused where the member sees it', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const honest = signRequestFor(withExpiry(dkgProvenPczt())).json
    bus.post('helper', tamper(honest, (r) => { r.sighash = 'ab'.repeat(32) }))
    await runCeremony(A, B, bus)
    expect(B.errors).toContain('net.err.sighashMismatch')
    expect(B.sig).toBeNull()
  })

  it('a first request with nothing to sign does not stop the coordinator asking for the real one', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const honest = signRequestFor(withExpiry(dkgProvenPczt())).json
    bus.post('Z', tamper(honest, (r) => { r.spends = []; r.sighash = 'cd'.repeat(32) }))
    bus.post('helper', honest)
    await runCeremony(A, B, bus)
    expect(A.sig?.ok).toBe(true)
    expect(B.sig?.ok).toBe(true)
  })

  it('a retry of the same proposal is answered with the newer transaction, not the one before it', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    const first = withExpiry(dkgProvenPczt())
    const retry = withExpiry(dkgProvenPczt(), honestExpiry() + 1)
    expect(bytesToHex(pcztSighash(first))).not.toBe(bytesToHex(pcztSighash(retry)))
    // Nobody is named yet when both arrive, as when the named sender went away between them.
    A.coordinator = null
    B.coordinator = null
    bus.post('helper', signRequestFor(first).json)
    bus.post('helper', signRequestFor(retry).json)
    await pump(A, bus)
    await pump(B, bus)
    A.coordinator = undefined
    B.coordinator = undefined
    await runCeremony(A, B, bus)
    expect(A.claims, 'the device claimed the newer transaction').toEqual([bytesToHex(pcztSighash(retry))])
    expect(B.sig?.ok).toBe(true)
  })

  it('a second helper request while a ceremony is under way is not taken up', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    for (let i = 0; i < 20 && !bus.msgs.some((m) => typeOf(m) === 'sp'); i++) {
      await pump(A, bus)
      if (bus.msgs.some((m) => typeOf(m) === 'sp')) break
      await pump(B, bus)
    }
    // The package is out, the ceremony is under way. Another raw request lands in the room.
    // (Another vault's vector: its spends are listed from this vault's, which a device only counts.)
    bus.post('helper', signRequestFor(otherPczt(), withExpiry(dkgProvenPczt())).json)
    await runCeremony(A, B, bus)
    expect(bus.msgs.filter((m) => m.from === 'A' && typeOf(m) === 'sreq'), 'the coordinator asked once').toHaveLength(1)
    expect(A.sig?.ok).toBe(true)
    expect(B.sig?.ok).toBe(true)
  })
})

// The nonces are spent INSIDE the wasm module, by the call that makes a share from
// them (konclave-wasm `NonceSlot`), and the machine holds only the handle. These pin what the
// machine adds: it never holds the nonces itself, and the handle does not outlive the share.
describe('SigningMachine - the round-1 handle', () => {
  const handleOf = (d: Device) => (d.machine as unknown as { round1: unknown }).round1
  const spOnBus = (bus: Bus) => bus.msgs.some((m) => m.from === 'A' && /"type":"sp"/.test(m.data))

  it('is held while a spend waits for its package, and freed once the share is made and at the end', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    for (let i = 0; i < 20 && !spOnBus(bus); i++) {
      await pump(A, bus)
      if (spOnBus(bus)) break
      await pump(B, bus)
    }
    expect(handleOf(B), 'B committed and waits for the package: it holds the handle').not.toBeNull()
    await runCeremony(A, B, bus)
    expect(A.sig?.ok).toBe(true)
    expect(B.sig?.ok).toBe(true)
    expect(handleOf(A), 'no handle outlives the ceremony').toBeNull()
    expect(handleOf(B)).toBeNull()
  })

  it('the handle is freed as soon as the share is made, before the ceremony ends', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    for (let i = 0; i < 20 && !spOnBus(bus); i++) {
      await pump(A, bus)
      if (spOnBus(bus)) break
      await pump(B, bus)
    }
    await pump(B, bus) // B reads the package and answers; A has not aggregated
    expect(bus.msgs.some((m) => m.from === 'B' && /"type":"s2"/.test(m.data)), 'B made its share').toBe(true)
    expect(B.sig, 'and the ceremony is not over for B').toBeNull()
    expect(handleOf(B), 'the nonce is spent, so the handle goes with it').toBeNull()
  })

  it('dropRound1 is safe with nothing held and twice, and rearm leaves nothing held', async () => {
    const { s0, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    expect(() => { A.machine.dropRound1(); A.machine.dropRound1() }).not.toThrow()
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    await pump(A, bus)
    expect(handleOf(A), 'A committed').not.toBeNull()
    A.machine.rearm()
    expect(handleOf(A)).toBeNull()
  })

  it('a package that arrives after the handle was dropped makes no share and throws nothing', async () => {
    const { s0, s1, groupVk, pubkeys } = dkg2of3()
    const bus = new Bus()
    const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
    const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
    bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
    for (let i = 0; i < 20 && !spOnBus(bus); i++) {
      await pump(A, bus)
      if (spOnBus(bus)) break
      await pump(B, bus)
    }
    B.machine.dropRound1() // the handle goes (a withdrawn consent, a reload) before the package is read
    await expect(pump(B, bus)).resolves.not.toThrow()
    expect(bus.msgs.some((m) => m.from === 'B' && /"type":"s2"/.test(m.data)), 'no share without the nonce').toBe(false)
  })

  it('a withdrawn consent frees the handle, and so does a record that could not be kept, and no later package is answered', async () => {
    for (const [flag, held] of [['recordWithdrawn', false], ['recordFails', false]] as const) {
      const { s0, s1, groupVk, pubkeys } = dkg2of3()
      const bus = new Bus()
      const A = makeDevice('A', bus, () => ({ keyPackage: s0.keyPackage(), groupVk, pubkeys }))
      const B = makeDevice('B', bus, () => ({ keyPackage: s1.keyPackage(), groupVk, pubkeys }))
      bus.post('helper', signRequestFor(withExpiry(dkgProvenPczt())).json)
      for (let i = 0; i < 20 && !spOnBus(bus); i++) {
        await pump(A, bus)
        if (spOnBus(bus)) break
        await pump(B, bus)
      }
      B[flag] = true
      await pump(B, bus)
      expect(bus.msgs.some((m) => m.from === 'B' && /"type":"s2"/.test(m.data)), `${flag}: no share`).toBe(false)
      expect(handleOf(B) !== null, `${flag}: handle held`).toBe(held)
      // A later package gets no share, whichever way the record failed.
      B.recordFails = false
      B.recordWithdrawn = false
      const sp = bus.msgs.find((m) => /"type":"sp"/.test(m.data))!
      bus.post(sp.from, sp.data)
      await pump(B, bus)
      expect(bus.msgs.some((m) => m.from === 'B' && /"type":"s2"/.test(m.data)), `${flag}: none afterwards`).toBe(false)
    }
  })

  it('nothing in the app, the SDK or the demos asks the module for the nonces', () => {
    const here = fileURLToPath(new URL('.', import.meta.url))
    const files: string[] = []
    const walkDir = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) {
          if (!['wasm-pkg', 'node_modules', 'dist', 'pkg'].includes(e.name)) walkDir(`${dir}/${e.name}`)
        } else if (/\.(ts|tsx)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) files.push(`${dir}/${e.name}`)
      }
    }
    walkDir(here)
    walkDir(`${here}../../sdk/src`)
    walkDir(`${here}../../sdk/examples`)
    expect(files.length, 'the scan found the sources').toBeGreaterThan(20)
    // Built from parts so that this file does not trip its own scan. Comments are stripped before
    // looking (a scan a comment can satisfy checks nothing).
    const call = new RegExp('\\.' + 'nonces' + '\\s*\\(')
    const offenders = files.filter((f) => call.test(codeAt(f)))
    expect(offenders).toEqual([])
    const demo = readFileSync(`${here}../../konclave-wasm/js-test/ceremony.html`, 'utf8')
    expect(call.test(demo), 'the browser test page too').toBe(false)
  })
})
