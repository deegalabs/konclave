import { describe, expect, it } from 'vitest'
// The rule lives in the script, which the CI `wasm` job runs on the real `cargo tree` of each guarded
// crate (#1078). This file feeds the same functions planted outputs, with the same deny list, to show
// the check fails on a denied crate or feature and on a tree that is not the crate's.
// @ts-expect-error - a plain .mjs script, deliberately not part of the app's TS build
import { denied, parseTree, readDeny, treeArgs } from '../../scripts/check-crate-deps.mjs'

type Pinned = { name: string; git: string; rev: string }
type Deny = { guarded: string[]; paths: Record<string, (string | Pinned)[]>; crates: string[]; features: Record<string, string[]> }
const deny: Deny = readDeny()

// Shaped like `cargo tree ... --format '{p}|{f}'` on konclave-seal, including a repeated `(*)` line.
const CLEAN = [
  'konclave-seal v0.1.0 (/repo/konclave-seal)|pczt,receivers,share-sig',
  'chacha20poly1305 v0.10.1|alloc,default,getrandom,rand_core',
  'getrandom v0.2.17|js,js-sys,std,wasm-bindgen',
  'getrandom v0.2.17|js,js-sys,std,wasm-bindgen (*)',
  'serde_derive v1.0.228 (proc-macro)|default',
  'tokio v1.48.0|rt,sync',
].join('\n')
// konclave-wasm's graph starts at itself and reaches konclave-seal by path, which `paths` allows.
const WASM = `konclave-wasm v0.1.0 (/repo/konclave-wasm)|\n${CLEAN}`

describe('the crates that hold or touch the share carry no network client', () => {
  it('guards konclave-seal and konclave-wasm', () => {
    expect(deny.guarded).toEqual(expect.arrayContaining(['konclave-seal', 'konclave-wasm']))
  })

  it('reads every target with every feature on, normal edges only', () => {
    expect(treeArgs('konclave-wasm')).toEqual(['tree', '--locked', '-e', 'normal', '--prefix', 'none', '--target', 'all', '--all-features', '--format', '{p}|{f}', '-p', 'konclave-wasm'])
  })

  it('a clean graph holds, and wasm may reach seal by path', () => {
    expect(denied('konclave-seal', parseTree(CLEAN), deny)).toEqual([])
    expect(denied('konclave-wasm', parseTree(WASM), deny)).toEqual([])
  })

  it('a path dependency not in "paths" is refused, even with no dependency of its own', () => {
    const tree = `${CLEAN}\nkonclave-http v0.1.0 (/repo/konclave-http)|`
    expect(denied('konclave-seal', parseTree(tree), deny)).toEqual(['konclave-seal: depends on konclave-http, which is not from crates.io and not in "paths"'])
    const git = `${CLEAN}\nfoo v0.1.0 (https://github.com/x/foo#abc123)|default`
    expect(denied('konclave-seal', parseTree(git), deny)).toEqual(['konclave-seal: depends on foo, which is not from crates.io and not in "paths"'])
    // cargo prints a path proc-macro as `name v (proc-macro) (/path)`: only a bare ` (proc-macro)` is exempt.
    const pm = `${CLEAN}\npm v0.1.0 (proc-macro) (/repo/pm)|`
    expect(denied('konclave-seal', parseTree(pm), deny)).toEqual(['konclave-seal: depends on pm, which is not from crates.io and not in "paths"'])
  })

  it.each(['reqwest', 'ureq', 'hyper', 'tungstenite', 'web-sys'])('a graph with %s is refused', (crate) => {
    const tree = `${CLEAN}\n${crate} v1.0.0|default`
    expect(denied('konclave-seal', parseTree(tree), deny)).toEqual([`konclave-seal: depends on ${crate}, a network or HTTP client`])
  })

  it('a network feature of an allowed crate is refused', () => {
    const net = CLEAN.replace('tokio v1.48.0|rt,sync', 'tokio v1.48.0|net,rt,sync')
    expect(denied('konclave-seal', parseTree(net), deny)).toEqual([`konclave-seal: enables tokio's "net" feature, a network channel`])
  })

  it('a feature name that only contains a denied one is not a match', () => {
    const tree = CLEAN.replace('tokio v1.48.0|rt,sync', 'tokio v1.48.0|netlink,rt,sync')
    expect(denied('konclave-seal', parseTree(tree), deny)).toEqual([])
  })

  it('an empty output, or the graph of another crate, is refused rather than passed', () => {
    expect(denied('konclave-seal', parseTree(''), deny)).toEqual(['konclave-seal: cargo tree did not return this crate\'s graph'])
    expect(denied('konclave-wasm', parseTree(CLEAN), deny)).toEqual(['konclave-wasm: cargo tree did not return this crate\'s graph'])
  })

  it('a line in another format is an error, not a skipped line', () => {
    expect(() => parseTree('konclave-seal v0.1.0\n└── reqwest v0.12.0')).toThrow(/unexpected/)
  })

  describe('a git dependency is admitted only by its exact source, never by its name (plan C, A1)', () => {
    const URL = 'https://github.com/zcash/librustzcash'
    const REV = '39f34953b88c54302d71ee3a1aae5140a28f3bdd'
    const pinned: Deny = { ...deny, paths: { ...deny.paths, 'konclave-seal': [{ name: 'pczt', git: URL, rev: REV }, 'local-only'] } }
    const line = (src: string) => `${CLEAN}\npczt v0.10.0 (${src})|orchard`
    const refused = ['konclave-seal: depends on pczt, which is not from crates.io and not in "paths"']

    it('the pinned source holds', () => {
      expect(denied('konclave-seal', parseTree(line(`${URL}?rev=${REV}#39f34953`)), pinned)).toEqual([])
    })
    it('the same name at another rev is refused', () => {
      const other = '39f34953b88c54302d71ee3a1aae5140a28f3bde'
      expect(denied('konclave-seal', parseTree(line(`${URL}?rev=${other}#39f34953`)), pinned)).toEqual(refused)
      expect(denied('konclave-seal', parseTree(line(`${URL}?rev=${REV}#deadbeef`)), pinned)).toEqual(refused)
      expect(denied('konclave-seal', parseTree(line(`${URL}?branch=main#39f34953`)), pinned)).toEqual(refused)
      expect(denied('konclave-seal', parseTree(line(`${URL}#39f34953`)), pinned)).toEqual(refused)
    })
    it('the same name from another repository, or by path, is refused', () => {
      expect(denied('konclave-seal', parseTree(line(`https://github.com/attacker/librustzcash?rev=${REV}#39f34953`)), pinned)).toEqual(refused)
      expect(denied('konclave-seal', parseTree(line(`${URL}.evil?rev=${REV}#39f34953`)), pinned)).toEqual(refused)
      expect(denied('konclave-seal', parseTree(line('/somewhere/pczt')), pinned)).toEqual(refused)
    })
    it('a name entry admits a path dependency but never a git one', () => {
      const local = (src: string) => `${CLEAN}\nlocal-only v0.1.0 (${src})|`
      expect(denied('konclave-seal', parseTree(local('/repo/local-only')), pinned)).toEqual([])
      expect(denied('konclave-seal', parseTree(local(`${URL}?rev=${REV}#39f34953`)), pinned)).toEqual([
        'konclave-seal: depends on local-only, which is not from crates.io and not in "paths"',
      ])
    })
    it('a pinned entry must name a full 40-hex rev and a URL with no query', () => {
      const bad = (e: unknown) => ({ ...deny, paths: { ...deny.paths, 'konclave-seal': [e] } })
      expect(() => readDeny(undefined, bad({ name: 'pczt', git: URL, rev: '39f34953' }))).toThrow(/paths/)
      expect(() => readDeny(undefined, bad({ name: 'pczt', git: `${URL}?rev=${REV}`, rev: REV }))).toThrow(/paths/)
      expect(() => readDeny(undefined, bad({ name: 'pczt', rev: REV }))).toThrow(/paths/)
      expect(readDeny(undefined, bad({ name: 'pczt', git: URL, rev: REV })).paths['konclave-seal']).toHaveLength(1)
    })
  })
})
