import { beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import init, { DeviceKey } from './wasm-pkg/konclave_wasm.js'
import { plainRequestJson, requestReader, type RejectReason } from './net-sign'
import { hexToBytes } from './bytes'

// The device's one reader of a signing request (#821), driven with wires written by Rust: the v2
// fixture konclave-seal's own tests open, and the sealed v1 the coordinator's real writer produced.
// Nothing here seals with a copy of the sealer.

const read = (rel: string) => JSON.parse(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'))
const v2 = read('../../konclave-seal/tests/fixtures/sign_request_v2.json') as { device_secret_hex: string; other_secret_hex: string; wire: string }
const v1 = read('../../orchestrator/tests/fixtures/sign_request_v1_sealed.json') as { device_secret_hex: string; other_secret_hex: string; wire: string }

beforeAll(async () => {
  await init(readFileSync(fileURLToPath(new URL('./wasm-pkg/konclave_wasm_bg.wasm', import.meta.url))))
})

const key = (hex: string) => DeviceKey.fromSecret(hexToBytes(hex))

describe('requestReader (#821)', () => {
  it('reads a v2 request sealed to this device, as sealed', () => {
    for (const s of [v2.device_secret_hex, v2.other_secret_hex]) {
      expect(requestReader(key(s))(v2.wire)).toEqual({ sighash: '11'.repeat(32), pcztHex: '01020304', sealed: true })
    }
  })

  it('reads a sealed v1 the coordinator wrote, as sealed', () => {
    expect(requestReader(key(v1.device_secret_hex))(v1.wire)).toEqual({ sighash: '5a'.repeat(32), pcztHex: '01020304', sealed: true })
  })

  it('a plaintext request reads as plaintext (M1)', () => {
    const wire = JSON.stringify({
      kind: 'net-sign-request', sighash: '11'.repeat(32), spends: [{ index: 0, alpha: '33'.repeat(32) }],
      pczt_hex: 'aabb', sealed: true,
    })
    expect(requestReader(key(v2.device_secret_hex))(wire)).toEqual({ sighash: '11'.repeat(32), pcztHex: 'aabb', sealed: false })
  })

  it('carries no version and no spends: what the device does not decide from is not there', () => {
    expect(Object.keys(requestReader(key(v2.device_secret_hex))(v2.wire)!).sort()).toEqual(['pcztHex', 'sealed', 'sighash'])
  })

  it('passes over another device and a tampered body, saying only a category (M6)', () => {
    const why: RejectReason[] = []
    const rd = (hex: string) => requestReader(key(hex), (w) => why.push(w))
    expect(rd('44'.repeat(32))(v2.wire)).toBeNull()
    const w = JSON.parse(v2.wire) as { body: string }
    const flipped = w.body[5] === 'A' ? 'B' : 'A'
    expect(rd(v2.device_secret_hex)(JSON.stringify({ ...w, body: w.body.slice(0, 5) + flipped + w.body.slice(6) }))).toBeNull()
    expect(why).toEqual(['no-box', 'tampered'])
  })

  it('says nothing about a message that is not a signing request', () => {
    const why: RejectReason[] = []
    const rd = requestReader(key(v2.device_secret_hex), (w) => why.push(w))
    for (const m of ['not json', '{"kind":"something-else"}', '{"type":"sreq"}', '[]', '', '{"kind":"sreq","sighash":"00"}']) expect(rd(m)).toBeNull()
    expect(why).toEqual([])
  })

  it('names a malformed request, by its kind, as malformed (M2)', () => {
    const why: RejectReason[] = []
    const rd = requestReader(key(v2.device_secret_hex), (w) => why.push(w))
    expect(rd('{"kind":"net-sign-request","sighash":"00"}')).toBeNull()
    expect(rd('{"kind":"net-sign-request-v2","body":"!"}')).toBeNull()
    expect(why).toEqual(['malformed', 'malformed'])
  })

  it('takes its category from what Rust decided, never from text the wire can supply (L1, M-1)', () => {
    const why: RejectReason[] = []
    const rd = requestReader(key(v2.device_secret_hex), (w) => why.push(w))
    // The kind is echoed in Rust's error: a forged kind must not pick a category, nor be logged.
    for (const kind of ['no box', 'no box tampered', 'tamper', 'tampered', '[no-box] x', '[tampered] ']) expect(rd(JSON.stringify({ kind }))).toBeNull()
    expect(why).toEqual([])
    // A field name and a box key are echoed too: these ARE requests by kind, and malformed.
    expect(rd('{"kind":"net-sign-request-v2","body":"","boxes":{},"tamper":1}')).toBeNull()
    expect(rd('{"kind":"net-sign-request-v2","body":"","boxes":{"tamper no box":"x"}}')).toBeNull()
    expect(why).toEqual(['malformed', 'malformed'])
  })

  // The category is read only at the START of the message. Rust always writes it first, so this pins
  // the TS side: a message that carries a category later on (an echo of the wire) names nothing.
  it('reads the category only at the start of the error message', () => {
    const why: RejectReason[] = []
    const throwing = (msg: string) => ({ readSignRequest: () => { throw new Error(msg) } }) as unknown as DeviceKey
    expect(requestReader(throwing('v1: bad [tampered] x'), (w) => why.push(w))('{}')).toBeNull()
    expect(requestReader(throwing('[tampered] body'), (w) => why.push(w))('{}')).toBeNull()
    expect(why).toEqual(['tampered'])
  })

  it('the lab writer is read back by the one reader, as never sealed', () => {
    const wire = plainRequestJson('11'.repeat(32), [{ index: 0, alpha: '33'.repeat(32) }], 'aabb')
    expect(requestReader(key(v2.device_secret_hex))(wire)).toEqual({ sighash: '11'.repeat(32), pcztHex: 'aabb', sealed: false })
  })

  it('the lab writer takes its kind from the registry: the one reader names it a request by kind', () => {
    // A wrong kind would read as "not a request" and say nothing; the registry's kind reads as
    // malformed once the body is spoiled, which only a signing request by kind can be.
    const why: RejectReason[] = []
    const wire = JSON.parse(plainRequestJson('00', [], 'aabb')) as { kind: string }
    expect(requestReader(key(v2.device_secret_hex), (w) => why.push(w))(JSON.stringify(wire))).toBeNull()
    expect(why).toEqual(['malformed'])
  })

  it('a request of a newer version says update, to the log only, and reads as null', () => {
    const why: RejectReason[] = []
    const rd = requestReader(key(v2.device_secret_hex), (w) => why.push(w))
    expect(rd('{"kind":"net-sign-request-v3","body":"!!","boxes":7}')).toBeNull()
    expect(rd('{"kind":"net-sign-request-v4294967295"}')).toBeNull()
    expect(why).toEqual(['update', 'update'])
    // A tampered v2 is still tampered, and room noise stays unreported.
    const w = JSON.parse(v2.wire) as { body: string }
    const flipped = w.body[5] === 'A' ? 'B' : 'A'
    expect(rd(JSON.stringify({ ...w, body: w.body.slice(0, 5) + flipped + w.body.slice(6) }))).toBeNull()
    expect(rd('{"kind":"sreq"}')).toBeNull()
    expect(why).toEqual(['update', 'update', 'tampered'])
  })

  it('passes update only from the start of the message', () => {
    const why: RejectReason[] = []
    const throwing = (msg: string) => ({ readSignRequest: () => { throw new Error(msg) } }) as unknown as DeviceKey
    expect(requestReader(throwing('x [update] y'), (w) => why.push(w))('{}')).toBeNull()
    expect(requestReader(throwing('[update] made by a newer version'), (w) => why.push(w))('{}')).toBeNull()
    expect(why).toEqual(['update'])
  })
})
