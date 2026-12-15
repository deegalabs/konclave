/// <reference types="node" />
import { afterEach, describe, expect, it } from 'vitest'
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
// The rule lives in the script (#1279). This runs it on the repo, and plants one defect per rule in a
// copy to show each check can fail.
// @ts-expect-error - a plain .mjs script, deliberately not part of the app's TS build
import { ALLOWLIST, checkVectorNotes, checkVectorSources, checkViewingKeys, VECTOR_DIRS, viewingKeys } from '../../scripts/check-vector-sources.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '')

const dirs: string[] = []
function copyOf(dir: string): string {
  const d = mkdtempSync(join(tmpdir(), 'vectors-'))
  dirs.push(d)
  cpSync(join(ROOT, dir), d, { recursive: true })
  return d
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const allowlist = (): { file: string; key: string; source: string }[] =>
  JSON.parse(readFileSync(join(ROOT, ALLOWLIST), 'utf8')).literals

// A syntactically plausible key no file of the repo holds: only its shape matters to the scan.
const PLANTED = 'uview1' + 'q'.repeat(189)

describe('every committed vector says where it came from', () => {
  it('the repo holds', () => {
    expect(checkVectorSources(ROOT)).toEqual([])
  })

  it.each(VECTOR_DIRS as string[])('a file %s/NOTES.md does not name is refused', (dir) => {
    const d = copyOf(dir)
    writeFileSync(join(d, 'new_vector.pczt'), 'PCZT')
    expect(checkVectorNotes(d).join('\n')).toMatch(/new_vector\.pczt: no line in NOTES\.md/)
  })

  it('a NOTES.md line for a file that is gone is refused', () => {
    const d = copyOf(VECTOR_DIRS[0])
    rmSync(join(d, 'ironwood_single_spend.sig0.raw'))
    expect(checkVectorNotes(d).join('\n')).toMatch(/names ironwood_single_spend\.sig0\.raw, which is not there/)
  })

  it('the signer folder holds byte-identical copies, as its NOTES.md says', () => {
    const [wasm, signer] = VECTOR_DIRS as [string, string]
    for (const f of readdirSync(join(ROOT, signer)).filter((f) => f !== 'NOTES.md')) {
      expect(readFileSync(join(ROOT, signer, f)).equals(readFileSync(join(ROOT, wasm, f))), f).toBe(true)
    }
  })

  it('a folder with no NOTES.md is refused', () => {
    const d = copyOf(VECTOR_DIRS[1])
    rmSync(join(d, 'NOTES.md'))
    expect(checkVectorNotes(d)).toEqual([`${d}: no NOTES.md`])
  })
})

describe('a viewing key literal is only where the reviewed list says', () => {
  it('a placeholder is not a key, a real-length encoding is', () => {
    expect(viewingKeys('uview1x uview1example uviewtest1sealufvk uview1z2nst9y9')).toEqual([])
    expect(viewingKeys(`"${PLANTED}"`)).toEqual([PLANTED])
    expect(viewingKeys(`uviewtest1${'q'.repeat(189)}`)).toHaveLength(1)
  })

  it('a key in a file the list does not name is refused', () => {
    const d = mkdtempSync(join(tmpdir(), 'ufvk-'))
    dirs.push(d)
    writeFileSync(join(d, 'fixture.json'), JSON.stringify({ ufvk: PLANTED }))
    expect(checkViewingKeys(d, ['fixture.json'], []).join('\n')).toMatch(/fixture\.json: viewing key literal uview1qqqqqqqqqq\.\.\. is not in/)
  })

  it('a second key in a listed file is refused: the list names keys, not files', () => {
    const list = allowlist()
    const e = list[0]
    if (!e) throw new Error(`${ALLOWLIST} is empty`)
    const d = mkdtempSync(join(tmpdir(), 'ufvk-'))
    dirs.push(d)
    const src = readFileSync(join(ROOT, e.file), 'utf8')
    writeFileSync(join(d, 'same.txt'), `${src}\n${PLANTED}\n`)
    const moved = list.filter((x) => x.file === e.file).map((x) => ({ ...x, file: 'same.txt' }))
    const problems = checkViewingKeys(d, ['same.txt'], moved)
    expect(problems).toEqual([`same.txt: viewing key literal ${PLANTED.slice(0, 16)}... is not in ${ALLOWLIST}`])
  })

  it('a list entry that matches nothing is reported, so the list cannot grow stale', () => {
    const problems = checkViewingKeys(ROOT, [], [{ file: 'nowhere.rs', key: 'uview1abc', source: 'x' }])
    expect(problems.join('\n')).toMatch(/nowhere\.rs uview1abc matches nothing/)
  })

  it('every list entry says where its key came from', () => {
    for (const e of allowlist()) expect(e.source.length, `${e.file} ${e.key}`).toBeGreaterThan(20)
  })
})
