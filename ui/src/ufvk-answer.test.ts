import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import init, { DeviceKey, sealBody, sealTo } from './wasm-pkg/konclave_wasm.js'
import { getUfvk, setCoordMode } from './helper'
import { hexToBytes, bytesToHex } from './bytes'
import { codeOf } from './source-scan'

// #481, #642. The helper serves the viewing key sealed once the vault has a registered device, so
// the browser's own extensions and any TLS-terminating proxy read ciphertext instead of the key that
// decrypts every payslip. The shape is read in ONE place, in Rust (`konclave_seal::ufvk::read_answer`);
// these tests drive it through `getUfvk`, the way the app asks, with hand-written answers.

const KIND = 'konclave-ufvk-sealed'
const PLAIN = { ufvk: 'uview1abc', birthday: 3_400_000 }

beforeAll(async () => {
  await init(readFileSync(fileURLToPath(new URL('./wasm-pkg/konclave_wasm_bg.wasm', import.meta.url))))
})
beforeEach(() => {
  const m = new Map<string, string>()
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() { return m.size },
    clear: () => m.clear(),
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    removeItem: (k: string) => { m.delete(k) },
    setItem: (k: string, v: string) => { m.set(k, String(v)) },
  }
  setCoordMode('custom', 'https://coordinator.invalid')
})
afterEach(() => {
  vi.restoreAllMocks()
  delete (globalThis as unknown as { localStorage?: Storage }).localStorage
})

/** Make the coordinator answer `/api/vault/ufvk` with `body`. */
function answers(body: unknown) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  )
}
const device = () => DeviceKey.fromSecret(hexToBytes('07'.repeat(32)))
/** An envelope built from the seal primitives, kind as given: never from the writer. */
function sealed(kind: string, plain: unknown, to: DeviceKey) {
  const bodyKey = new Uint8Array(32).fill(5)
  const pub = to.publicBytes()
  return {
    kind,
    body: bytesToHex(sealBody(bodyKey, new TextEncoder().encode(JSON.stringify(plain)))),
    boxes: { [bytesToHex(pub)]: bytesToHex(sealTo(pub, bodyKey, pub)) },
  }
}

describe('the viewing-key answer, read by getUfvk', () => {
  it('a newer kind is logged and answers null, never read as absent without a trace', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    answers({ kind: 'konclave-ufvk-sealed-v2', body: 'zz', boxes: {} })
    expect(await getUfvk('00', device())).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toMatch(/newer format/)
    // Without a device it is the same: the clear kind decides.
    expect(await getUfvk('00')).toBeNull()
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('a newer kind that carries a plaintext key is still an update, never the key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    answers({ kind: 'konclave-ufvk-sealed-v2', ufvk: 'x', birthday: 1 })
    expect(await getUfvk('00', device())).toBeNull()
    expect(await getUfvk('00')).toBeNull()
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('a sealed kind never falls back to a plaintext key beside it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const d = device()
    // No body or boxes at all.
    answers({ kind: KIND, ufvk: 'x' })
    expect(await getUfvk('00', d)).toBeNull()
    expect(await getUfvk('00')).toBeNull()
    // A real envelope with a key added in the clear: no device, another device, a broken body.
    const env = { ...sealed(KIND, PLAIN, d), ufvk: 'x' }
    answers(env)
    expect(await getUfvk('00')).toBeNull()
    expect(await getUfvk('00', DeviceKey.fromSecret(hexToBytes('08'.repeat(32))))).toBeNull()
    answers({ ...env, body: 'zz' })
    expect(await getUfvk('00', d)).toBeNull()
    // The right device reads what is sealed, not what is in the clear.
    answers(env)
    expect(await getUfvk('00', d)).toEqual(PLAIN)
    expect(warn).not.toHaveBeenCalled()
  })

  it('a device that was freed answers null, not a rejection', async () => {
    const d = device()
    answers(PLAIN)
    d.free()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await getUfvk('00', d)).toBeNull()
    // It says so, with a fixed code, and carries nothing from the wire or from the error.
    expect(warn.mock.calls).toEqual([['viewing key: the answer could not be read [unreadable]']])
  })

  it('an absent answer and a refusal stay null without a log line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const body of [null, {}, { ufvk: '' }, { ufvk: 5 }, [], 'x']) {
      answers(body)
      expect(await getUfvk('00', device()), JSON.stringify(body)).toBeNull()
    }
    expect(warn).not.toHaveBeenCalled()
  })

  it('the plaintext of an unmigrated vault still reads, with or without a device', async () => {
    answers(PLAIN)
    expect(await getUfvk('00')).toEqual(PLAIN)
    expect(await getUfvk('00', device())).toEqual(PLAIN)
  })

  it('a sealed answer with no device is refused', async () => {
    answers(sealed(KIND, PLAIN, device()))
    expect(await getUfvk('00')).toBeNull()
  })

  it('a sealed v1 answer opens to the same keys as the plaintext', async () => {
    answers(sealed(KIND, PLAIN, device()))
    expect(await getUfvk('00', device())).toEqual(PLAIN)
    // Sealed to another device: no box for this one.
    answers(sealed(KIND, PLAIN, DeviceKey.fromSecret(hexToBytes('08'.repeat(32)))))
    expect(await getUfvk('00', device())).toBeNull()
  })

  it('a scan floor that is not a height is no floor, plain or sealed', async () => {
    for (const bad of [-1, 1.5, '7', null]) {
      answers({ ufvk: 'k', birthday: bad })
      expect((await getUfvk('00'))?.birthday, `plain ${bad}`).toBeUndefined()
      answers(sealed(KIND, { ufvk: 'k', birthday: bad }, device()))
      expect((await getUfvk('00', device()))?.birthday, `sealed ${bad}`).toBeUndefined()
    }
    answers({ ufvk: 'k', birthday: 0 })
    expect((await getUfvk('00'))?.birthday).toBe(0)
  })

  it('has no TypeScript copy of the shape: helper.ts asks the binding and names no kind or primitive', () => {
    const src = codeOf('./helper.ts')
    expect(src).toMatch(/readUfvkAnswer/)
    expect(src).not.toMatch(/konclave-ufvk-sealed|openBody|sealBody|\.openEnvelope\(/)
  })
})
