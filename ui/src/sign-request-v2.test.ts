// The browser's one decoder for a SignRequest v2 (#821): the WASM binding opens the sealed fixture
// the Rust tests open (konclave-seal/tests/fixtures/sign_request_v2.json), whose plaintext is a
// hand-written request, and is compared with the literal values written here.
import { beforeAll, describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import init, { DeviceKey } from './wasm-pkg/konclave_wasm.js'
import { bytesToHex, hexToBytes } from './bytes'
import { codeAt } from './source-scan'

beforeAll(async () => {
  const wasm = readFileSync(fileURLToPath(new URL('./wasm-pkg/konclave_wasm_bg.wasm', import.meta.url)))
  await init(wasm)
})

const fx = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../konclave-seal/tests/fixtures/sign_request_v2.json', import.meta.url)), 'utf8'),
) as { device_secret_hex: string; other_secret_hex: string; wire: string }

const key = (hex: string) => DeviceKey.fromSecret(hexToBytes(hex))

describe('SignRequest v2, opened in WASM', () => {
  it('each device it was sealed to reads the hand-written request', () => {
    for (const s of [fx.device_secret_hex, fx.other_secret_hex]) {
      const r = key(s).openSignRequest(fx.wire)
      expect(bytesToHex(r.sighash)).toBe('11'.repeat(32))
      expect(r.content && bytesToHex(r.content)).toBe('22'.repeat(32))
      expect(bytesToHex(r.pczt)).toBe('01020304')
    }
  })

  it('refuses a device it was not sealed to, a tampered body, and anything not a v2 wire', () => {
    expect(() => key('44'.repeat(32)).openSignRequest(fx.wire)).toThrow(/no box/)
    const w = JSON.parse(fx.wire) as { body: string }
    const flipped = (w.body[5] === 'A' ? 'B' : 'A')
    const tampered = JSON.stringify({ ...w, body: w.body.slice(0, 5) + flipped + w.body.slice(6) })
    expect(() => key(fx.device_secret_hex).openSignRequest(tampered)).toThrow(/tampered/)
    const v1 = JSON.stringify({ ...w, kind: 'net-sign-request-sealed' })
    expect(() => key(fx.device_secret_hex).openSignRequest(v1)).toThrow(/kind/)
    expect(() => key(fx.device_secret_hex).openSignRequest('{"kind":"net-sign-request","sighash":"00"}')).toThrow(/unknown field `sighash`/)
  })

  // Until the signer is switched over (the next slice), nothing in the app opens a v2 request: a
  // coordinator cannot reach this decoder before the device-side checks that must come with it.
  it('has no caller in the app yet', () => {
    const dir = fileURLToPath(new URL('.', import.meta.url))
    const callers: string[] = []
    let read = 0
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = `${d}/${e.name}`
        if (e.isDirectory()) { if (e.name !== 'wasm-pkg') walk(p) }
        else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && (read++, codeAt(p).includes('openSignRequest'))) callers.push(p)
      }
    }
    walk(dir)
    // The scan read the app, not an empty folder.
    expect(read).toBeGreaterThan(100)
    expect(callers).toEqual([])
  })
})
