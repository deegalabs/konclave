// One address rule (#1187, #1189, #1186, #1292): the screen reads a destination through the seal's
// verdict, by the coordinator's codes, and words each refusal as its own case.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { addressRefusal, classifyAddress, humanError } from './api'
import { destinationCode, destinationRefusalKey, REFUSAL_CODES } from './destination'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { codeAt } from './source-scan'
import * as A from './test-addresses'

const t = (k: string) => (en as Record<string, string>)[k] ?? k

describe('the verdict the screen reads is the seal one', () => {
  it('names each case, the brief\'s six among them', () => {
    expect(destinationCode(A.ZU_ORCHARD)).toBe('shielded') // zu with Orchard: payable
    expect(destinationCode(A.TU_ORCHARD)).toBe('shielded') // tu with a transparent item and Orchard
    // "A tu with only 0x04" cannot exist: tu1 means a transparent item. Revision 2 with 0x04 alone is zu1.
    expect(A.ZU_PQ_ONLY.startsWith('zu1')).toBe(true)
    expect(destinationCode(A.ZU_PQ_ONLY)).toBe('no_orchard_receiver')
    // A tu whose receivers a vault reads are all transparent is a transparent destination, as t1 is.
    expect(destinationCode(A.TU_PQ_AND_P2PKH)).toBe('transparent')
    expect(destinationCode(A.TU_P2PKH_ONLY)).toBe('transparent')
    expect(destinationCode(A.TEX)).toBe('tex_address')
    expect(destinationCode(A.UTEST)).toBe('wrong_network')
    expect(destinationCode(A.U1[0])).toBe('shielded')
    expect(destinationCode(A.UA_ORCHARD_AND_UNKNOWN)).toBe('shielded')
    expect(destinationCode(A.UA_UNKNOWN_ONLY)).toBe('no_orchard_receiver')
    expect(destinationCode(A.SAPLING)).toBe('sapling_destination')
    expect(destinationCode(A.T1)).toBe('transparent')
    expect(destinationCode(A.T3)).toBe('transparent')
    expect(destinationCode(A.SPROUT)).toBe('sprout_destination')
    expect(destinationCode('u1notanaddress')).toBe('invalid_address')
  })

  it('a valid address the vault cannot pay is never called invalid', () => {
    for (const a of [A.ZU_PQ_ONLY, A.TEX, A.UTEST, A.SPROUT, A.UA_UNKNOWN_ONLY]) {
      expect(classifyAddress(a), a).toBe('refused')
      const r = addressRefusal(a)
      expect(r, a).not.toBeNull()
      expect(r, a).not.toBe('invalid_address')
      // Its words are its own: in the field, the payroll cell and an error, never the invalid case's.
      for (const where of ['field', 'cell', 'error'] as const) {
        expect(destinationRefusalKey(r!, where), `${a} ${where}`).not.toBe(destinationRefusalKey('invalid_address', where))
      }
    }
    expect(classifyAddress('u1notanaddress')).toBe('unknown')
    expect(addressRefusal('u1notanaddress')).toBe('invalid_address')
    // A transparent tu is refused on the web path as transparent, as a t1 is, and never as invalid.
    expect(addressRefusal(A.TU_P2PKH_ONLY, true)).toBe('transparent')
    expect(addressRefusal(A.T1, true)).toBe('transparent')
    expect(addressRefusal(A.ZU_ORCHARD)).toBeNull()
    expect(addressRefusal(A.TU_ORCHARD)).toBeNull()
  })

  it('a coordinator or bridge refusal code is worded as its case', () => {
    expect(humanError(t as never, 'tex_address')).toBe(en['payment.toTex'])
    expect(humanError(t as never, 'no_orchard_receiver')).toBe(en['error.notOrchard'])
    expect(humanError(t as never, 'wrong_network')).toBe(en['error.wrongNetwork'])
  })
})

describe('one list of codes', () => {
  it('the screen knows exactly the codes the seal answers with', () => {
    const seal = readFileSync(resolve(__dirname, '../../konclave-seal/src/destination.rs'), 'utf8')
    const at = seal.indexOf('pub fn code(')
    const block = seal.slice(at, seal.indexOf('pub fn', at + 6))
    const codes = [...block.matchAll(/Refusal::\w+ => "([a-z_]+)"/g)].map((m) => m[1])
    expect(new Set(codes)).toEqual(new Set(REFUSAL_CODES))
  })

  it('every refusal has its words in both languages', () => {
    for (const r of [...REFUSAL_CODES, 'transparent', 'own', 'checking'] as const) {
      for (const where of ['field', 'cell', 'error'] as const) {
        const k = destinationRefusalKey(r, where)
        expect(en, k).toHaveProperty([k])
        expect(ptBR, k).toHaveProperty([k])
      }
    }
  })
})

describe('no second reader of an address', () => {
  // The UI used to decide by the first characters. Only destination.ts may ask what an address is.
  const src = resolve(__dirname)
  const files: string[] = []
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n)
      if (statSync(p).isDirectory()) { if (n !== 'wasm-pkg' && n !== 'node_modules') walk(p) }
      else if (/\.(ts|tsx)$/.test(n) && !/\.test\.tsx?$/.test(n) && !p.includes('test-')) files.push(p)
    }
  }
  walk(src)
  it('no source outside destination.ts calls the verdict or reads an address prefix', () => {
    const offenders: string[] = []
    for (const f of files) {
      if (f.endsWith('/destination.ts')) continue
      const s = codeAt(f)
      if (/destinationVerdict\s*\(/.test(s)) offenders.push(f + ': destinationVerdict')
      if (/startsWith\(\s*['"](u1|zu1|tu1|utest1|zs|zs1|t1|t3|tm|tex1|ztestsapling)['"]/.test(s)) offenders.push(f + ': prefix')
    }
    expect(offenders).toEqual([])
  })
})
