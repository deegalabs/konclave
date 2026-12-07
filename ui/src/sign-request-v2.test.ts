// The browser's one reader of a signing request (#821): the WASM binding opens the sealed fixture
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

describe('signing request, read in WASM', () => {
  it('each device it was sealed to reads the hand-written request', () => {
    for (const s of [fx.device_secret_hex, fx.other_secret_hex]) {
      const r = key(s).readSignRequest(fx.wire)
      expect(bytesToHex(r.sighash)).toBe('11'.repeat(32))
      expect(r.content && bytesToHex(r.content)).toBe('22'.repeat(32))
      expect(bytesToHex(r.pczt)).toBe('01020304')
      expect(r.sealed).toBe(true)
    }
  })

  it('refuses a device it was not sealed to, a tampered body, and a malformed request', () => {
    expect(() => key('44'.repeat(32)).readSignRequest(fx.wire)).toThrow(/no box/)
    const w = JSON.parse(fx.wire) as { body: string }
    const flipped = (w.body[5] === 'A' ? 'B' : 'A')
    const tampered = JSON.stringify({ ...w, body: w.body.slice(0, 5) + flipped + w.body.slice(6) })
    expect(() => key(fx.device_secret_hex).readSignRequest(tampered)).toThrow(/tampered/)
    // A v2 body relabelled as a sealed v1 is read as the v1 envelope, whose body is hex: refused.
    const v1 = JSON.stringify({ ...w, kind: 'net-sign-request-sealed' })
    expect(() => key(fx.device_secret_hex).readSignRequest(v1)).toThrow(/envelope/)
    expect(() => key(fx.device_secret_hex).readSignRequest('{"kind":"net-sign-request","sighash":"00"}')).toThrow(/v1/)
    expect(() => key(fx.device_secret_hex).readSignRequest('{"kind":"net-sign-response"}')).toThrow(/not a signing request/)
  })

  // Written by the coordinator's real v1 writer (orchestrator/tests/sign_request_read_roundtrip.rs).
  it('reads a sealed v1 the coordinator wrote, and opens its envelope', () => {
    const v1 = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../orchestrator/tests/fixtures/sign_request_v1_sealed.json', import.meta.url)), 'utf8'),
    ) as { device_secret_hex: string; other_secret_hex: string; plaintext: string; wire: string }
    for (const s of [v1.device_secret_hex, v1.other_secret_hex]) {
      const r = key(s).readSignRequest(v1.wire)
      expect([bytesToHex(r.sighash), r.content, bytesToHex(r.pczt), r.sealed]).toEqual(['5a'.repeat(32), undefined, '01020304', true])
      expect(new TextDecoder().decode(key(s).openEnvelope('net-sign-request-sealed', v1.wire))).toBe(v1.plaintext)
    }
    expect(() => key('44'.repeat(32)).readSignRequest(v1.wire)).toThrow(/no box/)
    expect(() => key(v1.device_secret_hex).openEnvelope('konclave-ufvk-sealed', v1.wire)).toThrow(/kind/)
  })

  it('a plaintext v1 is read as never sealed, whatever it claims', () => {
    const wire = JSON.stringify({
      kind: 'net-sign-request', sighash: '11'.repeat(32), spends: [{ index: 0, alpha: '33'.repeat(32) }],
      pczt_hex: 'aabb', sealed: true,
    })
    const r = key(fx.device_secret_hex).readSignRequest(wire)
    expect([r.sealed, r.content, bytesToHex(r.pczt)]).toEqual([false, undefined, 'aabb'])
  })

  // Who may use the bindings (#821). The reader of a signing request is `requestReader` in net-sign.ts
  // and the viewing key's is `readUfvkAnswer` in helper.ts; a second caller would be a second reader,
  // which is what the bindings exist to prevent. `openEnvelope` is matched only off an object (`.x`,
  // `['x']`, `{ x } =`), and no caller of it is left.
  const READS_A_REQUEST = /\breadSignRequest\b/
  const OPENS_AN_ENVELOPE = /\.openEnvelope\b|\[\s*['"`]openEnvelope['"`]\s*\]|\b(?:const|let|var)\s*\{[^}]*\bopenEnvelope\b[^}]*\}\s*=/
  // `content` as a property or a destructured name: the device decodes the hash and consults it
  // nowhere until the armed proposal binds it (#567 S5), and what is not read cannot be read wrong.
  const READS_CONTENT = /\.content\b|\[\s*['"`]content['"`]\s*\]|\b(?:const|let|var)\s*\{[^}]*\bcontent\b[^}]*\}\s*=/
  // A request's kind next to a JSON.parse: the shape of a second parser of it.
  const PARSES_A_REQUEST = (c: string) => /JSON\.parse/.test(c) && /net-sign-request/.test(c)

  it('the scans catch a call, a bracket and a destructuring, a content read and a parse, and not the browser reader', () => {
    for (const c of ['key.readSignRequest(w)', "k['readSignRequest'](w)", 'const { readSignRequest } = k']) {
      expect(READS_A_REQUEST.test(c), c).toBe(true)
    }
    for (const c of ['key.openEnvelope(kind, w)', "k['openEnvelope'](kind, w)", 'const { openEnvelope } = key']) {
      expect(OPENS_AN_ENVELOPE.test(c), c).toBe(true)
    }
    for (const c of ["import { openEnvelope } from './envelope'", 'openEnvelope(env, key, pub)']) {
      expect(OPENS_AN_ENVELOPE.test(c), c).toBe(false)
    }
    for (const c of ['r.content', "r['content']", 'const { content } = r', 'let { sighash, content } = r']) {
      expect(READS_CONTENT.test(c), c).toBe(true)
    }
    for (const c of ['const content = 1', 'contentType', "{ content: 'x' }"]) expect(READS_CONTENT.test(c), c).toBe(false)
    expect(PARSES_A_REQUEST("JSON.parse(x); const k = 'net-sign-request-sealed'")).toBe(true)
    expect(PARSES_A_REQUEST("JSON.stringify({ kind: 'net-sign-request' })")).toBe(false)
  })

  const appFiles = () => {
    const dir = fileURLToPath(new URL('.', import.meta.url))
    const out: string[] = []
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = `${d}/${e.name}`
        if (e.isDirectory()) { if (e.name !== 'wasm-pkg') walk(p) }
        else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p)
      }
    }
    walk(dir)
    // The scan read the app, not an empty folder.
    expect(out.length).toBeGreaterThan(100)
    return out.map((p) => ({ name: p.slice(dir.length).replace(/^\/+/, ''), code: codeAt(p) }))
  }
  const hits = (re: (c: string) => boolean) => appFiles().filter((f) => re(f.code)).map((f) => f.name)

  it('only net-sign.ts reads a signing request through the binding', () => {
    expect(hits((c) => READS_A_REQUEST.test(c))).toEqual(['net-sign.ts'])
  })
  it('nothing in the app opens an envelope through the binding (the viewing key uses readUfvkAnswer, #642)', () => {
    expect(hits((c) => OPENS_AN_ENVELOPE.test(c))).toEqual([])
  })
  it('nothing in the app reads the content hash of a request (until #567 S5)', () => {
    expect(hits((c) => READS_CONTENT.test(c))).toEqual([])
  })
  it('no file parses a request itself: a request kind and a JSON.parse never meet in the app', () => {
    expect(hits(PARSES_A_REQUEST)).toEqual([])
  })
  it('every driver reads a request with the one reader: the hook hands the room as it came, /net builds the reader', () => {
    const hook = codeAt(fileURLToPath(new URL('./useBackgroundSigner.ts', import.meta.url)))
    expect(hook).toMatch(/session\.onMessage\(m\.from, m\.data, hist\)/)
    expect(hook).toMatch(/requestReader\(deviceKey,/)
    expect(hook).toMatch(/\breadRequest,/)
    expect(codeAt(fileURLToPath(new URL('./screens/NetVault.tsx', import.meta.url)))).toMatch(/requestReader\(deviceCommsKey\(/)
  })
})
