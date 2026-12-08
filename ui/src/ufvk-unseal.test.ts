import { beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import init, { DeviceKey, sealBody, sealTo } from './wasm-pkg/konclave_wasm.js'
import { asEnvelope, openEnvelope } from './envelope'
import { hexToBytes } from './bytes'
import { codeOf } from './source-scan'

// #481. The helper serves the viewing key SEALED once the vault has a registered device, so the
// browser's own extensions and any TLS-terminating proxy read ciphertext instead of the key that
// decrypts every payslip the vault ever sent.
//
// This drives the DEVICE half against an envelope Rust wrote, so it fails if either end changes the
// shape. The format has one reader, in Rust, and the browser asks it.

const KIND = 'konclave-ufvk-sealed'
const PUB = 'ab'.repeat(32)

beforeAll(async () => {
  await init(readFileSync(fileURLToPath(new URL('./wasm-pkg/konclave_wasm_bg.wasm', import.meta.url))))
})

describe('the sealed viewing key', () => {
  it('is not an envelope when the helper sent the plaintext compat shape', () => {
    // A vault with no registered device still gets the plain object, and the caller must be able to
    // tell WITHOUT a throw - that fallback is what keeps an unmigrated vault working (#63's rule).
    expect(asEnvelope({ ufvk: 'uview1x', birthday: 1 }, KIND)).toBeNull()
    expect(asEnvelope(null, KIND)).toBeNull()
    expect(asEnvelope({ kind: 'something-else', body: 'aa', boxes: {} }, KIND)).toBeNull()
    expect(asEnvelope({ kind: KIND, body: 'aa' }, KIND), 'boxes is required').toBeNull()
  })

  it('recognises an envelope of the right kind', () => {
    const env = asEnvelope({ kind: KIND, body: 'aabb', boxes: { [PUB]: 'ccdd' } }, KIND)
    expect(env?.body).toBe('aabb')
  })

  // The envelope is opened by Rust, through the device key's binding, and what opens here is a wire
  // Rust wrote: the sealed v1 request the coordinator's real writer produced, whose envelope shape is
  // the viewing key's (`orchestrator::envelope::seal_to_devices`). The kind is not part of what is
  // authenticated, so the fixture is relabelled to the viewing key's.
  const fx = JSON.parse(
    readFileSync(fileURLToPath(new URL('../../orchestrator/tests/fixtures/sign_request_v1_sealed.json', import.meta.url)), 'utf8'),
  ) as { device_secret_hex: string; other_secret_hex: string; plaintext: string; wire: string }
  const wire = JSON.stringify({ ...JSON.parse(fx.wire), kind: KIND })
  const key = (hex: string) => DeviceKey.fromSecret(hexToBytes(hex))

  it('opens an envelope Rust sealed, for each device it was sealed to', () => {
    for (const s of [fx.device_secret_hex, fx.other_secret_hex]) {
      const plain = openEnvelope(key(s), KIND, wire)
      expect(plain && new TextDecoder().decode(plain)).toBe(fx.plaintext)
    }
  })

  it('returns null when there is no box for this device, rather than throwing', () => {
    // A device that is registered on the vault but not named in THIS envelope must degrade to "I
    // cannot read it", never to an exception the caller has to remember to catch.
    expect(openEnvelope(key('44'.repeat(32)), KIND, wire)).toBeNull()
  })

  it('returns null for a tampered body, a box that is not this device\'s and another kind', () => {
    const w = JSON.parse(wire) as { body: string; boxes: Record<string, string> }
    const flipped = w.body[5] === 'a' ? 'b' : 'a'
    expect(openEnvelope(key(fx.device_secret_hex), KIND, JSON.stringify({ ...w, body: w.body.slice(0, 5) + flipped + w.body.slice(6) }))).toBeNull()
    // Swapping the two devices' boxes: each is sealed TO the other device, so this device cannot
    // decrypt what now sits in its slot. That is the key, not the AAD; the AAD has its own case below.
    const [a, b] = Object.keys(w.boxes) as [string, string]
    expect(openEnvelope(key(fx.other_secret_hex), KIND, JSON.stringify({ ...w, boxes: { ...w.boxes, [a]: w.boxes[b], [b]: w.boxes[a] } }))).toBeNull()
    expect(openEnvelope(key(fx.device_secret_hex), 'something-else', wire)).toBeNull()
  })

  it('refuses a box that decrypts for this device but was sealed under another device\'s AAD', () => {
    // A box really sealed to THIS device's key, so the key opens it; only the AAD is wrong (another
    // device's public key, as a box lifted from that slot would carry). With the AAD the control
    // opens, so the refusal below is the AAD's and nothing else's.
    const me = key(fx.device_secret_hex)
    const other = key(fx.other_secret_hex)
    const hex = (u: Uint8Array) => Array.from(u, (x) => x.toString(16).padStart(2, '0')).join('')
    const bodyKey = new Uint8Array(32).fill(5)
    const body = hex(sealBody(bodyKey, new TextEncoder().encode('secret')))
    const envelope = (aad: Uint8Array) =>
      JSON.stringify({ kind: KIND, body, boxes: { [hex(me.publicBytes())]: hex(sealTo(me.publicBytes(), bodyKey, aad)) } })
    const opened = openEnvelope(me, KIND, envelope(me.publicBytes()))
    expect(opened && new TextDecoder().decode(opened), 'control: the right AAD opens').toBe('secret')
    expect(openEnvelope(me, KIND, envelope(other.publicBytes()))).toBeNull()
    expect(openEnvelope(me, KIND, envelope(new Uint8Array(0)))).toBeNull()
  })

  it('has no TypeScript copy of the box: envelope.ts opens through the binding and names no primitive', () => {
    const src = codeOf('./envelope.ts')
    expect(src).toMatch(/\.openEnvelope\(/)
    expect(src).not.toMatch(/openBody|sealBody|hexToBytes|\.open\(/)
  })
})
