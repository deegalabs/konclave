#!/usr/bin/env node
// The crates that hold or touch the share carry no network or HTTP client (#1078).
//
// `konclave-seal` and `konclave-wasm` hold or touch the share: the wasm module signs with it, and
// the seal crate is linked both into that module and natively into the coordinator. A dependency
// change that hands either one a network client would show only as a few lines in a Cargo.lock
// diff. This reads the RESOLVED graph of each guarded crate, `cargo tree -e normal` on every target
// and with every feature on, and fails if a crate or a crate feature in
// `scripts/signing-crates.deny.json` is in it.
//
// What it does not cover, and where that lives:
//   - what the built `.wasm` can call at run time: `scripts/check-wasm-pkg.mjs` (the imports and the
//     JS glue), which also stops a crate that reaches the network through `js-sys` alone;
//   - build scripts run at build time: `-e normal` leaves build dependencies out, as they do not end
//     up in the shipped code (proc-macros are normal dependencies and stay in the graph);
//   - a crates.io crate that opens a socket under a name not on the list: the list names the known
//     clients and transports, it is not a proof. A new name goes in the JSON file, reviewed. A crate
//     NOT from crates.io (a path or git dependency, such as this repository's own konclave-http,
//     which binds sockets with no dependency at all) is refused unless `paths` lists it.
//
// The check and its test (`ui/src/crate-deps-check.test.ts`) read the same JSON file and the same
// functions, so the rule exists once.
//
// Usage: node scripts/check-crate-deps.mjs
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
export const DENY_FILE = join(HERE, 'signing-crates.deny.json')

/** The deny list: `{ guarded, paths: Record<crate, string[]>, crates: string[], features: Record<string, string[]> }`. */
export function readDeny(file = DENY_FILE) {
  const d = JSON.parse(readFileSync(file, 'utf8'))
  const strings = (a) => Array.isArray(a) && a.length > 0 && a.every((s) => typeof s === 'string' && s.length > 0)
  if (!strings(d.guarded)) throw new Error(`${file}: "guarded" must be a non-empty list of crate names`)
  if (!strings(d.crates)) throw new Error(`${file}: "crates" must be a non-empty list of crate names`)
  if (typeof d.features !== 'object' || d.features === null || !Object.values(d.features).every(strings)) {
    throw new Error(`${file}: "features" must map a crate name to a non-empty list of feature names`)
  }
  const paths = d.paths
  if (typeof paths !== 'object' || paths === null || Object.keys(paths).some((k) => !d.guarded.includes(k))
    || !d.guarded.every((g) => Array.isArray(paths[g]) && paths[g].every((s) => typeof s === 'string' && s !== ''))) {
    throw new Error(`${file}: "paths" must list, for every guarded crate, the non-crates.io packages it may depend on`)
  }
  return { guarded: d.guarded, paths, crates: d.crates, features: d.features }
}

/** The `cargo tree` arguments for one crate: one line per package, `name vX.Y.Z[ (path)]|f1,f2`. */
export function treeArgs(crate) {
  return ['tree', '--locked', '-e', 'normal', '--prefix', 'none', '--target', 'all', '--all-features', '--format', '{p}|{f}', '-p', crate]
}

/** Parse the output of `treeArgs`: the packages, whether each comes from outside crates.io (cargo
 *  prints a path or git source after the version), and the features enabled on each. */
export function parseTree(text) {
  const out = []
  for (const raw of text.split('\n')) {
    const line = raw.replace(/ \(\*\)$/, '').trim()
    if (!line) continue
    const bar = line.lastIndexOf('|')
    if (bar < 0) throw new Error(`cargo tree: unexpected line ${JSON.stringify(line)}`)
    const m = /^(\S+) v\S+( \(.+\))?$/.exec(line.slice(0, bar))
    if (!m) throw new Error(`cargo tree: unexpected package ${JSON.stringify(line)}`)
    const feats = line.slice(bar + 1)
    out.push({ name: m[1], local: !!m[2] && !/^ \(proc-macro\)$/.test(m[2]), features: feats ? feats.split(',') : [] })
  }
  return out
}

/** What in `crate`'s parsed tree breaks the deny list. Empty means it holds. */
export function denied(crate, packages, deny) {
  // A tree that does not start at the crate is not this crate's graph (an empty output, a renamed
  // crate, a changed format): refusing it keeps the check from passing because it read nothing.
  if (packages.length === 0 || packages[0].name !== crate) {
    return [`${crate}: cargo tree did not return this crate's graph`]
  }
  const found = new Set()
  for (const [i, p] of packages.entries()) {
    if (i > 0 && p.local && p.name !== crate && !(deny.paths[crate] ?? []).includes(p.name)) {
      found.add(`${crate}: depends on ${p.name}, which is not from crates.io and not in "paths"`)
    }
    if (deny.crates.includes(p.name)) found.add(`${crate}: depends on ${p.name}, a network or HTTP client`)
    for (const f of deny.features[p.name] ?? []) {
      if (p.features.includes(f)) found.add(`${crate}: enables ${p.name}'s "${f}" feature, a network channel`)
    }
  }
  return [...found].sort()
}

function main() {
  const deny = readDeny()
  const problems = []
  for (const crate of deny.guarded) {
    const r = spawnSync('cargo', treeArgs(crate), { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    if (r.status !== 0) {
      problems.push(`${crate}: cargo tree failed: ${(r.stderr || r.error?.message || `exit ${r.status}`).trim()}`)
      continue
    }
    const packages = parseTree(r.stdout)
    const found = denied(crate, packages, deny)
    problems.push(...found)
    if (found.length === 0) console.log(`${crate}: ${new Set(packages.map((p) => p.name)).size} crates in the graph, none on the deny list`)
  }
  if (problems.length > 0) {
    for (const p of problems) console.error(p)
    console.error(`\nThe list is ${DENY_FILE}. A crate that holds or touches the share does not get a network client.`)
    process.exit(1)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
