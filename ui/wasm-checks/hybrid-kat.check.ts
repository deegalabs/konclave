/// <reference types="node" />
// The same upstream vectors the native tests read (crates/xwing-box/tests/vectors), run through the
// built wasm32 module: X-Wing draft 06 and 11, NIST ACVP ML-KEM-768, the small-order refusal on both
// sides, and one round trip on the module's own random source. If the native run passes and this one
// fails, the difference is the target.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'

const PKG = process.env.HYBRID_WASM_PKG
if (!PKG) throw new Error('HYBRID_WASM_PKG is not set: build with --features hybrid and point it at the output')

const vectors = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../crates/xwing-box/tests/vectors/${name}`, import.meta.url), 'utf8'))
const hex = (s: string) => new Uint8Array((s.match(/../g) ?? []).map((b) => parseInt(b, 16)))
const toHex = (b: Uint8Array | undefined) => (b ? Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('') : 'none')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let w: any

beforeAll(async () => {
  const dir = resolve(PKG)
  w = await import(pathToFileURL(join(dir, 'konclave_wasm.js')).href)
  await w.default({ module_or_path: readFileSync(join(dir, 'konclave_wasm_bg.wasm')) })
})

type XV = { seed: string; eseed: string; ss: string; pk: string; ct: string }

describe('X-Wing upstream vectors on wasm32', () => {
  for (const file of ['xwing-draft06.json', 'xwing-draft11.json']) {
    it(file, () => {
      const vs: XV[] = vectors(file)
      expect(vs.length).toBe(3)
      for (const v of vs) {
        expect(toHex(w.hybridKatXwingPublicKey(hex(v.seed)))).toBe(v.pk)
        const out: Uint8Array = w.hybridKatXwingEncapsulate(hex(v.pk), hex(v.eseed))
        expect(toHex(out.slice(0, 1120))).toBe(v.ct)
        expect(toHex(out.slice(1120))).toBe(v.ss)
        expect(toHex(w.hybridKatXwingDecapsulate(hex(v.seed), hex(v.ct)))).toBe(v.ss)
      }
    })
  }
})

describe('ML-KEM-768 ACVP vectors on wasm32', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const groups = (name: string) => vectors(name).testGroups.filter((g: any) => g.parameterSet === 'ML-KEM-768')

  it('25 key generations, 25 encapsulations, 10 decapsulations', () => {
    let n = 0
    for (const g of groups('acvp-ml-kem-keygen.json')) {
      for (const t of g.tests) {
        const out: Uint8Array = w.hybridKatMlKem768KeyGen(hex(t.d), hex(t.z))
        expect(toHex(out.slice(0, 1184))).toBe(t.ek.toLowerCase())
        expect(toHex(out.slice(1184))).toBe(t.dk.toLowerCase())
        n++
      }
    }
    for (const g of groups('acvp-ml-kem-encapdecap.json')) {
      for (const t of g.tests) {
        if (g.function === 'encapsulation') {
          const out: Uint8Array = w.hybridKatMlKem768Encapsulate(hex(t.ek), hex(t.m))
          expect(toHex(out.slice(0, 1088))).toBe(t.c.toLowerCase())
          expect(toHex(out.slice(1088))).toBe(t.k.toLowerCase())
          expect(toHex(w.hybridKatMlKem768Decapsulate(hex(t.dk), out.slice(0, 1088)))).toBe(t.k.toLowerCase())
        } else {
          expect(toHex(w.hybridKatMlKem768Decapsulate(hex(g.dk), hex(t.c)))).toBe(t.k.toLowerCase())
        }
        n++
      }
    }
    expect(n).toBe(25 + 25 + 10)
  })
})

describe('small-order X25519 half on wasm32', () => {
  it('is refused on encapsulation and on decapsulation', () => {
    const v: XV = vectors('xwing-draft06.json')[0]
    const pk = hex(v.pk)
    pk.fill(0, 1184)
    expect(() => w.hybridKatXwingEncapsulate(pk, new Uint8Array(64).fill(7))).toThrow(/SmallOrderX25519/)
    const ct = hex(v.ct)
    ct.fill(0, 1088)
    expect(w.hybridKatXwingDecapsulate(hex(v.seed), ct)).toBeUndefined()
  })
})

describe('the random source on wasm32', () => {
  it('encapsulates with crypto.getRandomValues and decapsulates the same secret', () => {
    expect(w.hybridKatOsRngRoundTrip()).toBe(true)
  })
})
