// Where every committed test vector came from, checked rather than remembered (#1279).
//
// Two rules, both on what git tracks:
//   1. every file in a vector folder (VECTOR_DIRS) has a line in that folder's NOTES.md, a list item
//      that opens with the file name in backticks, and NOTES.md names no file the folder lacks;
//   2. a unified full viewing key written out as a literal (`uview1...` or `uviewtest1...`, long
//      enough to be a real encoding, not a placeholder like `uview1x`) appears only where the
//      reviewed list `scripts/viewing-key-literals.allowlist.json` says, by file and key prefix.
//      A list entry that no longer matches anything is reported too, so the list stays short.
//
// The rule lives here; ui/src/vector-sources.test.ts runs it on the repo in CI and plants one defect
// per rule to show each check can fail. There is no command line on purpose: the test is the gate.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** The folders whose every file needs a recorded source. */
export const VECTOR_DIRS = ['konclave-wasm/tests/vectors', 'konclave-signer/tests/vectors']

/** The reviewed list of viewing key literals, relative to the repo root. */
export const ALLOWLIST = 'scripts/viewing-key-literals.allowlist.json'

/**
 * A unified viewing key literal. The shortest real encoding (Orchard only) is 195 characters; 60 of
 * the bech32 alphabet after the prefix already rules out every placeholder the tests use.
 */
const UFVK = /uview(?:test)?1[02-9ac-hj-np-z]{60,}/g

/** Names a NOTES.md records: each list item that opens with a name in backticks. */
export function notedNames(notes) {
  return new Set([...notes.matchAll(/^\s*[-*]\s+`([^`\s]+)`/gm)].map((m) => m[1]))
}

/** Problems with one vector folder: files without a line, lines without a file. */
export function checkVectorNotes(dir) {
  const notesPath = join(dir, 'NOTES.md')
  if (!existsSync(notesPath)) return [`${dir}: no NOTES.md`]
  const noted = notedNames(readFileSync(notesPath, 'utf8'))
  const files = readdirSync(dir).filter((f) => f !== 'NOTES.md' && statSync(join(dir, f)).isFile())
  const problems = []
  for (const f of files) if (!noted.has(f)) problems.push(`${dir}/${f}: no line in NOTES.md`)
  for (const n of noted) if (!files.includes(n)) problems.push(`${dir}/NOTES.md names ${n}, which is not there`)
  return problems
}

/** Every viewing key literal in a text. */
export function viewingKeys(text) {
  return [...text.matchAll(UFVK)].map((m) => m[0])
}

/**
 * Problems with viewing key literals across `files` (paths relative to `root`): a literal the list
 * does not name for that file, and a list entry nothing matches.
 */
export function checkViewingKeys(root, files, allowlist) {
  const used = new Set()
  const problems = []
  for (const file of files) {
    const buf = readFileSync(join(root, file))
    if (buf.subarray(0, 8000).includes(0)) continue // binary
    for (const key of viewingKeys(buf.toString('utf8'))) {
      const i = allowlist.findIndex((e) => e.file === file && key.startsWith(e.key))
      if (i < 0) problems.push(`${file}: viewing key literal ${key.slice(0, 16)}... is not in ${ALLOWLIST}`)
      else used.add(i)
    }
  }
  allowlist.forEach((e, i) => {
    if (!used.has(i)) problems.push(`${ALLOWLIST}: ${e.file} ${e.key} matches nothing`)
  })
  return problems
}

/** The files git tracks under `root`, outside vendored code. */
export function trackedFiles(root) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 })
    .split('\0')
    .filter((f) => f && !f.startsWith('vendor/') && existsSync(join(root, f)))
}

/** Both rules on a repo checkout. */
export function checkVectorSources(root) {
  const allowlist = JSON.parse(readFileSync(join(root, ALLOWLIST), 'utf8')).literals
  return [
    ...VECTOR_DIRS.flatMap((d) => checkVectorNotes(join(root, d)).map((p) => p.replace(`${root}/`, ''))),
    ...checkViewingKeys(root, trackedFiles(root), allowlist),
  ]
}
