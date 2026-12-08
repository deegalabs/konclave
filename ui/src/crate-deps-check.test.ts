import { describe, expect, it } from 'vitest'
// The rule lives in the script, which the CI `wasm` job runs on the real `cargo tree` of each guarded
// crate (#1078). This file feeds the same functions planted outputs, with the same deny list, to show
// the check fails on a denied crate or feature and on a tree that is not the crate's.
// @ts-expect-error - a plain .mjs script, deliberately not part of the app's TS build
import { denied, parseTree, readDeny, treeArgs } from '../../scripts/check-crate-deps.mjs'

type Deny = { guarded: string[]; crates: string[]; features: Record<string, string[]> }
const deny: Deny = readDeny()

// Shaped like `cargo tree ... --format '{p}|{f}'` on konclave-seal, including a repeated `(*)` line.
const CLEAN = [
  'konclave-seal v0.1.0 (/repo/konclave-seal)|pczt,receivers,share-sig',
  'chacha20poly1305 v0.10.1|alloc,default,getrandom,rand_core',
  'getrandom v0.2.17|js,js-sys,std,wasm-bindgen',
  'getrandom v0.2.17|js,js-sys,std,wasm-bindgen (*)',
  'tokio v1.48.0|rt,sync',
  'web-sys v0.3.81|Crypto,Window',
].join('\n')

describe('the crates that hold or touch the share carry no network client', () => {
  it('guards konclave-seal and konclave-wasm', () => {
    expect(deny.guarded).toEqual(expect.arrayContaining(['konclave-seal', 'konclave-wasm']))
  })

  it('reads every target with every feature on, normal edges only', () => {
    expect(treeArgs('konclave-wasm')).toEqual(expect.arrayContaining(['--target', 'all', '--all-features', '--locked', '-p', 'konclave-wasm']))
    expect(treeArgs('konclave-wasm').join(' ')).toContain('-e normal')
  })

  it('a clean graph holds', () => {
    expect(denied('konclave-seal', parseTree(CLEAN), deny)).toEqual([])
  })

  it.each(['reqwest', 'ureq', 'hyper', 'tungstenite'])('a graph with %s is refused', (crate) => {
    const tree = `${CLEAN}\n${crate} v1.0.0|default`
    expect(denied('konclave-seal', parseTree(tree), deny)).toEqual([`konclave-seal: depends on ${crate}, a network or HTTP client`])
  })

  it('a network feature of an allowed crate is refused', () => {
    const tree = CLEAN.replace('web-sys v0.3.81|Crypto,Window', 'web-sys v0.3.81|Crypto,Request,Window')
    expect(denied('konclave-seal', parseTree(tree), deny)).toEqual([`konclave-seal: enables web-sys's "Request" feature, a network channel`])
    const net = CLEAN.replace('tokio v1.48.0|rt,sync', 'tokio v1.48.0|net,rt,sync')
    expect(denied('konclave-seal', parseTree(net), deny)).toEqual([`konclave-seal: enables tokio's "net" feature, a network channel`])
  })

  it('a feature name that only contains a denied one is not a match', () => {
    const tree = CLEAN.replace('web-sys v0.3.81|Crypto,Window', 'web-sys v0.3.81|Crypto,RequestCache,Window')
    expect(denied('konclave-seal', parseTree(tree), deny)).toEqual([])
  })

  it('an empty output, or the graph of another crate, is refused rather than passed', () => {
    expect(denied('konclave-seal', parseTree(''), deny)).toEqual(['konclave-seal: cargo tree did not return this crate\'s graph'])
    expect(denied('konclave-wasm', parseTree(CLEAN), deny)).toEqual(['konclave-wasm: cargo tree did not return this crate\'s graph'])
  })

  it('a line in another format is an error, not a skipped line', () => {
    expect(() => parseTree('konclave-seal v0.1.0\n└── reqwest v0.12.0')).toThrow(/unexpected/)
  })
})
