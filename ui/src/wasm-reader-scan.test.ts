import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { codeAt } from './source-scan'

// #821. The device reads a sealed message in ONE place each, in Rust, and the browser asks through
// one TypeScript module each. These scans pin that, because the rule is about what code is ABSENT:
// a second caller of the WASM opener, or a second place that names a signing request's wire, is a
// second implementation of a format both ends must agree on byte for byte.
const SRC = fileURLToPath(new URL('.', import.meta.url))

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) return n === 'wasm-pkg' ? [] : files(p)
    return /\.(ts|tsx)$/.test(n) && !/\.test\./.test(n) ? [p] : []
  })
}
const all = files(SRC).map((p) => ({ rel: relative(SRC, p), text: codeAt(p) }))

// What opens a sealed package through the WASM binding: a CALL of
// `.open` or `.openEnvelope` on anything, whatever the variable is called (`DeviceKey.open(sealed,
// aad)`): `x.open(`, `x?.open(`, `x.open?.(`, `x.open.call/apply/bind`, and the bracketed name. The
// app's two other `.open(` calls are named one by one in ALLOWED_OPEN (each a whole expression, not a
// suffix) and removed before the test, so a new call fails until someone decides it is not an opener.
// What a name scan cannot see: an alias (`const f = k.open`), a destructuring (`{ open } = k`) or
// `Reflect.apply`. The app reads `.open` as a plain field and destructures `open` from its own hooks,
// so matching those would flag code that opens nothing. The raw body opener `openBody` is out of the
// binding's exports (the test below reads the committed declarations), so no form reaches it; for
// `DeviceKey.open`, which the SDK's DKG still needs, review is the guard for those forms. The name
// `openBody` stays in OPENERS so a reintroduced export is caught at its call site too.
export const OPENERS = /\bopenBody\b|\.open(?:Envelope)?\s*(?:\?\.\s*)?(?:\(|\.\s*(?:call|apply|bind)\b)|\[\s*['"`](?:open|openBody|openEnvelope)['"`]\s*\]/
export const ALLOWED_OPEN = /(?<![\w$.])indexedDB\.open\s*\(|(?<![\w$.])owner\.current\.open\s*\(/g
export const opens = (text: string) => OPENERS.test(text.replace(ALLOWED_OPEN, ''))
// What names a signing request's wire: the reader, and the kind literals (v1, v1 sealed, v2).
export const REQUEST_WIRE = /readSignRequest|net-sign-request/
// What reads the viewing-key answer: the device's method, the no-device function, and the kind
// literal (written nowhere in the app: the registry in Rust owns it).
export const UFVK_READER = /readUfvkAnswer|konclave-ufvk-sealed/

const holders = (re: RegExp) => all.filter((f) => re.test(f.text)).map((f) => f.rel)

describe('the device opens and reads through one module each (#821)', () => {
  // The envelope opener has no caller left (#642): the viewing-key answer, its one user, is read by
  // `readUfvkAnswer`, so nothing in the app opens a raw envelope or a sealed package.
  it('nothing in the app calls the WASM opener', () => {
    expect(all.filter((f) => opens(f.text)).map((f) => f.rel)).toEqual([])
  })

  // The raw body opener is not in the binding at all: a device opens a request's body only inside
  // `readSignRequest`, in Rust. Read from the committed module's declarations, so the export coming
  // back under its own name fails here, however a caller reaches it. A wrapper exported under another
  // name is not caught by this; review is the guard for that.
  it('the binding exports no raw body opener', () => {
    const dts = readFileSync(new URL('./wasm-pkg/konclave_wasm.d.ts', import.meta.url), 'utf8')
    expect(dts).not.toMatch(/\bopenBody\b/)
  })

  it('only helper.ts reads the viewing-key answer', () => {
    expect(holders(UFVK_READER)).toEqual(['helper.ts'])
  })

  it('only net-sign.ts names a signing request: the reader and the kinds', () => {
    expect(holders(REQUEST_WIRE)).toEqual(['net-sign.ts'])
  })

  it('the patterns see what they are for', () => {
    for (const bad of ['k.openBody(a, b)', 'openBody(bodyKey, body)', 'x.openEnvelope("k", w)', 'deviceCommsKey(p).open(s, aad)', 'const key = DeviceKey.fromSecret(s); key.open(a, b)', 'deviceKey.open(a, b)', 'dk.open(a, b)', "k['openBody'](a, b)", 'k["open"](a, b)', 'k.open.call(k, a, b)', 'k.openEnvelope.apply(k, args)', 'k.open?.(a, b)', 'k?.open(a, b)', 'x.owner.current.open(a, b)', 'x.indexedDB.open(a, b)']) {
      expect(opens(bad), bad).toBe(true)
    }
    for (const fine of ['indexedDB.open(DB_NAME, DB_VERSION)', 'owner.current.open(p.id)', 'openEnvelope(device, KIND, env)', 'd.open = false', 'it.open ? a : b', 'const { open, setOpen } = group']) {
      expect(opens(fine), fine).toBe(false)
    }
    for (const bad of ['device.readUfvkAnswer(w)', 'readUfvkAnswerNoDevice(w)', "'konclave-ufvk-sealed'", "'konclave-ufvk-sealed-v2'"]) expect(UFVK_READER.test(bad), bad).toBe(true)
    for (const bad of ['key.readSignRequest(d)', "kind: 'net-sign-request'", "'net-sign-request-v2'"]) expect(REQUEST_WIRE.test(bad), bad).toBe(true)
  })

  // NetVault's detection of a signing request lives inside its relay pump, which no existing NetVault
  // test drives (its tests render the screen, none feeds it a room), so there is no behaviour test
  // short of a new harness. This is a pin on the code instead: the page treats a message as a request
  // when the reader RETURNS one, and consumes it unanswered. Inverting either fails it.
  it('NetVault consumes a message the reader returned, and only that', () => {
    const net = all.find((f) => f.rel === 'screens/NetVault.tsx')!.text
    expect(net).toMatch(/isRequest\s*=\s*requestReader\([^;]*\)\(msg\.data\)\s*!==\s*null/)
    expect(net).toMatch(/if\s*\(isRequest\)\s*return true/)
  })
})
