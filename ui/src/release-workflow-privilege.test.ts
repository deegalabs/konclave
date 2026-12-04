import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error - a plain .mjs script, deliberately not part of the app's TS build
import { LEG_KINDS } from '../../scripts/stage-installers.mjs'

// Who may write to the release, and who may sign, in desktop-release.yml. The code that builds the
// installers is largely not ours (the frontend packages, the crates behind tauri-cli and git-cliff,
// every build script of the desktop tree), so the jobs that run it hold a read-only token and nothing
// else, and keep no credential on disk; the one job that can write to the release and the one that can
// sign build nothing; each platform builds in a job of its own; and every file a job hands to another
// is fetched by the id that job reported. The release also installs nothing from a cache another
// workflow wrote. Read as text by job, like the other workflow tests, and the shell of four steps is
// run, two of them against a stand-in `gh`: the workflow runs only on a tag, so a mistake here would
// otherwise first show on a release.
const wf = readFileSync(new URL('../../.github/workflows/desktop-release.yml', import.meta.url), 'utf8')
/** Comments dropped, so a commented line can neither satisfy nor break a check. */
const code = (s: string) => s.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
const jobsText = code(wf.slice(wf.indexOf('\njobs:\n') + 1))
/** Every top-level job, by name, as text, as written. */
const written: Record<string, string> = Object.fromEntries(
  [...jobsText.matchAll(/\n  ([a-z][a-z-]*):\n([\s\S]*?)(?=\n  [a-z][a-z-]*:\n|$)/g)].map((m) => [m[1]!, m[2]!]),
)
/** The job of each platform's installers, by the runner's OS name, as stage-installers.mjs names them. */
const BUILD_JOBS: Record<string, string> = { Linux: 'build-linux', macOS: 'build-macos', Windows: 'build-windows' }
/** The build steps, written once under an anchor in the Linux job and named by the other two. */
const buildSteps = /\n    steps: &build-steps\n([\s\S]*)$/.exec(written['build-linux'] ?? '')?.[1] ?? ''
/** Every job with its steps in place of an alias, which is how GitHub reads them. */
const jobs: Record<string, string> = Object.fromEntries(
  Object.entries(written).map(([n, j]) => [n, j.replace(/\n    steps: \*build-steps(?=\n|$)/, `\n    steps:\n${buildSteps}`)]),
)
/** The job's own `permissions:` block, or '' when it has none and inherits the workflow's. */
const permissionsOf = (job: string) => /\n    permissions:\n((?: {6}\S.*\n?)+)/.exec(`\n${job}`)?.[1] ?? ''
/** The steps of a job, one string each. */
const stepsOf = (job: string) => job.split(/\n(?= {6}- )/).slice(1)
const step = (job: string, name: string) => {
  const s = stepsOf(jobs[job]!).find((x) => x.includes(`name: ${name}\n`))
  expect(s, `${job}: ${name}`).toBeDefined()
  return s!
}
/** The shell of a step's `run: |` block, unindented. */
const runOf = (s: string) => {
  const m = /\n {8}run: \|\n((?: {10}.*\n?|\n)+)/.exec(`${s}\n`)
  expect(m).not.toBeNull()
  return m![1]!.split('\n').map((l) => l.slice(10)).join('\n')
}
const builds = (job: string) => /pnpm install|\bcargo |uses: tauri-apps\/tauri-action@/.test(job)
const buildTools = /\bpnpm\b|\bnpm (?:i|install|ci)\b|\bnpx\b|\bcargo\b|\bpip\b/

describe('the release workflow gives write and signing access only to jobs that build nothing', () => {
  it('reads the job list it checks', () => {
    expect(Object.keys(jobs).sort()).toEqual(['attest', 'build-linux', 'build-macos', 'build-windows', 'notes', 'publish', 'web'])
  })

  it('builds each platform in a job of its own, from one list of steps', () => {
    expect(Object.keys(BUILD_JOBS).sort()).toEqual(Object.keys(LEG_KINDS).sort())
    expect(code(wf)).not.toMatch(/\bmatrix\b|\bstrategy:/)
    // Aliases only: GitHub refuses a merge key.
    expect(code(wf)).not.toMatch(/<<:/)
    // The one anchor and its two aliases: any other would carry a step where the text checks below
    // do not look.
    expect([...code(wf).matchAll(/(?:^|\n)[ -]*(?:[a-z-]+: )?([&*][A-Za-z][\w-]*)/g)].map((m) => m[1])).toEqual([
      '&build-steps',
      '*build-steps',
      '*build-steps',
    ])
    // Nothing set on a build job but these: an env or a step there would escape the checks, which
    // read the shared steps.
    for (const name of Object.values(BUILD_JOBS)) {
      expect([...code(written[name] ?? '').matchAll(/(?:^|\n)    ([a-z-]+):/g)].map((m) => m[1]), name).toEqual(['runs-on', 'permissions', 'outputs', 'steps'])
    }
    expect(buildSteps).toMatch(/uses: tauri-apps\/tauri-action@/)
    expect(written['build-linux']).toMatch(/\n    steps: &build-steps\n/)
    expect(written['build-macos']).toMatch(/\n    steps: \*build-steps\n*$/)
    expect(written['build-windows']).toMatch(/\n    steps: \*build-steps\n*$/)
    const runners: Record<string, string> = { Linux: 'ubuntu-22.04', macOS: 'macos-latest', Windows: 'windows-latest' }
    for (const [os, name] of Object.entries(BUILD_JOBS)) expect(written[name], name).toMatch(new RegExp(`(?:^|\\n)    runs-on: ${runners[os]}\\n`))
  })

  it('the workflow-level token is read-only', () => {
    expect(code(wf)).toMatch(/^permissions:\n  contents: read\n(?! )/m)
  })

  it('every job that builds holds a read-only token and nothing else', () => {
    const building = Object.entries(jobs).filter(([, j]) => builds(j))
    expect(building.map(([n]) => n).sort()).toEqual(['build-linux', 'build-macos', 'build-windows', 'notes', 'web'])
    for (const [name, job] of building) expect(permissionsOf(job), name).toBe('      contents: read\n')
  })

  it('no checkout in any job leaves a credential on the runner', () => {
    for (const [name, job] of Object.entries(jobs)) {
      for (const c of stepsOf(job).filter((s) => /uses: actions\/checkout@/.test(s))) {
        expect(c, name).toMatch(/\n\s+persist-credentials: false(?:\n|$)/)
      }
    }
  })

  it('only publish can write to the release and only attest can sign, and neither builds anything', () => {
    const writers = Object.entries(jobs).filter(([, j]) => /contents: write/.test(permissionsOf(j)))
    expect(writers.map(([n]) => n)).toEqual(['publish'])
    expect(permissionsOf(jobs.publish!)).toBe('      contents: write\n')
    const signers = Object.entries(jobs).filter(([, j]) => /id-token|attestations/.test(permissionsOf(j)))
    expect(signers.map(([n]) => n)).toEqual(['attest'])
    expect(permissionsOf(jobs.attest!)).toBe('      contents: read\n      id-token: write\n      attestations: write\n')
    for (const name of ['publish', 'attest']) {
      const j = jobs[name]!
      expect(j, name).not.toMatch(buildTools)
      for (const u of j.matchAll(/uses: ([^@\s]+)@/g)) expect(u[1], name).toMatch(/^actions\//)
    }
    // The signing job does not even check out the repository: it runs no script of ours or anyone's.
    expect(jobs.attest).not.toMatch(/actions\/checkout@|\bnode\b/)
  })

  it('tauri-action only builds: it is given no release and no token', () => {
    const tauri = stepsOf(jobs['build-linux']!).find((s) => /uses: tauri-apps\/tauri-action@/.test(s))
    expect(tauri).toBeDefined()
    expect(tauri).not.toMatch(/tagName|releaseId|releaseDraft|releaseBody|GITHUB_TOKEN|secrets\./)
    for (const name of [...Object.values(BUILD_JOBS), 'notes', 'web']) expect(jobs[name], name).not.toMatch(/secrets\.|GITHUB_TOKEN|GH_TOKEN/)
  })

  it('installs nothing from a cache: setup-node told not to, no Rust cache', () => {
    let nodes = 0
    for (const [name, job] of Object.entries(jobs)) {
      for (const s of stepsOf(job).filter((x) => /uses: actions\/setup-node@/.test(x))) {
        nodes++
        expect(s, name).not.toMatch(/\n\s+cache(?:-dependency-path)?:/)
        // setup-node's default turns a package cache on for some package managers; off here.
        expect(s, name).toMatch(/\n\s+package-manager-cache: false(?:\n|$)/)
      }
      expect(job, name).not.toMatch(/rust-cache|actions\/cache@/)
    }
    expect(nodes).toBe(6)
  })

  it('runs one release of a tag at a time, and never cancels one half-way', () => {
    expect(code(wf)).toMatch(
      /^concurrency:\n  group: desktop-release-\$\{\{ inputs\.tag \|\| github\.ref_name \}\}\n  cancel-in-progress: false\n/m,
    )
  })
})

describe('every file a job hands on is fetched by the id that job reported', () => {
  const uploads = Object.entries(jobs).flatMap(([n, j]) =>
    stepsOf(j)
      .filter((s) => /uses: actions\/upload-artifact@/.test(s))
      .map((s) => [n, s] as const),
  )
  const downloads = Object.entries(jobs).flatMap(([n, j]) =>
    stepsOf(j)
      .filter((s) => /uses: actions\/download-artifact@/.test(s))
      .map((s) => [n, s] as const),
  )

  it('each upload has an id, and its job reports the artifact id', () => {
    expect(uploads.map(([n]) => n).sort()).toEqual(['build-linux', 'build-macos', 'build-windows', 'notes', 'web'])
    for (const [, s] of uploads) expect(s).toMatch(/\n\s+id: upload\n/)
    expect(jobs.notes).toMatch(/\n    outputs:\n      id: \$\{\{ steps\.upload\.outputs\.artifact-id \}\}\n/)
    expect(jobs.web).toMatch(/\n      id: \$\{\{ steps\.upload\.outputs\.artifact-id \}\}\n/)
  })

  it('each build job reports one id, its own upload\'s, and names the artifact after its OS', () => {
    for (const name of Object.values(BUILD_JOBS)) {
      expect(jobs[name], name).toMatch(/\n    outputs:\n      id: \$\{\{ steps\.upload\.outputs\.artifact-id \}\}\n(?! {6}\S)/)
      expect(jobs[name], name).not.toMatch(/GITHUB_OUTPUT/)
    }
    expect(step('build-linux', 'Upload installers')).toMatch(/\n\s+name: installers-\$\{\{ runner\.os \}\}\n/)
  })

  it('every download names one artifact id, never a name or a pattern, and never merges', () => {
    expect(downloads.length).toBeGreaterThan(0)
    for (const [n, s] of downloads) {
      expect(s, n).toMatch(/\n\s+artifact-ids: \$\{\{ needs\.[a-z-]+\.outputs\.id \}\}\n/)
      expect(s, n).not.toMatch(/\n\s+(?:name|pattern|merge-multiple|digest-mismatch):/)
    }
  })

  it('publish fetches the five artifacts, each into its own folder, after checking the ids', () => {
    const p = jobs.publish!
    const ids = [...p.matchAll(/artifact-ids: \$\{\{ needs\.([a-z-]+)\.outputs\.id \}\}\n\s+path: (.+)/g)]
    expect(ids.map((m) => m[1]).sort()).toEqual([...Object.values(BUILD_JOBS), 'notes', 'web'].sort())
    expect(new Set(ids.map((m) => m[2])).size).toBe(5)
    for (const [os, name] of Object.entries(BUILD_JOBS)) {
      expect(p).toMatch(new RegExp(`artifact-ids: \\$\\{\\{ needs\\.${name}\\.outputs\\.id \\}\\}\\n\\s+path: \\$\\{\\{ runner\\.temp \\}\\}/legs/${os}\\n`))
    }
    const check = p.indexOf('name: The artifact ids the jobs reported')
    expect(check).toBeGreaterThan(-1)
    expect(check).toBeLessThan(p.indexOf('uses: actions/download-artifact@'))
  })

  it('attest signs the manifest the web job reported, after checking it against that job\'s fingerprint', () => {
    const a = jobs.attest!
    expect(a).toMatch(/(?:^|\n)    needs: web\n/)
    expect(a).toMatch(/artifact-ids: \$\{\{ needs\.web\.outputs\.id \}\}\n\s+path: \$\{\{ runner\.temp \}\}\/manifest\n/)
    const fp = a.indexOf('echo "$FINGERPRINT  web-manifest.json" | sha256sum -c -')
    expect(fp).toBeGreaterThan(-1)
    expect(a.indexOf('uses: actions/attest-build-provenance@')).toBeGreaterThan(fp)
    expect(a).toMatch(/subject-path: \$\{\{ runner\.temp \}\}\/manifest\/web-manifest\.json/)
    expect(jobs.publish).toMatch(/(?:^|\n)    needs: \[build-linux, build-macos, build-windows, notes, web, attest\]\n/)
  })
})

const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0

/**
 * Runs a step's shell under bash -e, as GitHub does, with a stand-in `gh` that answers from `releases`
 * (the TSV `gh api` would print) and logs every call it gets.
 */
function runWithGh(script: string, releases: string, extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'release-wf-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  mkdirSync(join(dir, 'notes'))
  writeFileSync(join(dir, 'releases-answer.tsv'), releases)
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$RUNNER_TEMP/gh.log"
case "$1 $2" in
  "api --paginate") [ -n "$GH_API_FAIL" ] && { echo "HTTP 502" >&2; exit 1; }; cat "$RUNNER_TEMP/releases-answer.tsv" ;;
  "release upload")
    seen_dd=0
    for a in "$@"; do
      if [ "$seen_dd" = 1 ] && [ "\${a#-}" != "$a" ]; then echo "a flag after --: $a" >&2; exit 1; fi
      [ "$a" = -- ] && seen_dd=1
    done ;;
  *) ;;
esac
exit 0
`,
  )
  chmodSync(join(bin, 'gh'), 0o755)
  const r = spawnSync('bash', ['-e', '-c', script], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, TAG: 'v9.9.9', GH_REPO: 'o/r', ...extra },
  })
  let log = ''
  try {
    log = readFileSync(join(dir, 'gh.log'), 'utf8')
  } catch {
    // no call
  }
  return { status: r.status, out: `${r.stdout}${r.stderr}`, log, dir }
}

describe.skipIf(!hasBash)('the publish job, run against a stand-in gh', () => {
  const draft = runOf(step('publish', 'Draft release'))

  it('creates a draft when the tag has no release', () => {
    const r = runWithGh(draft, 'v9.9.8\tfalse\n')
    expect(r.status, r.out).toBe(0)
    expect(r.log).toMatch(/^release create v9\.9\.9 --verify-tag --draft --prerelease /m)
  })

  it('reuses the draft an earlier run of the tag made', () => {
    const r = runWithGh(draft, 'v9.9.9\ttrue\n')
    expect(r.status, r.out).toBe(0)
    expect(r.log).not.toMatch(/release create/)
  })

  it('refuses a release that is already published', () => {
    const r = runWithGh(draft, 'v9.9.9\tfalse\n')
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/already published/)
    expect(r.log).not.toMatch(/release create/)
  })

  it('refuses a tag with two releases', () => {
    const r = runWithGh(draft, 'v9.9.9\ttrue\nv9.9.9\ttrue\n')
    expect(r.status).toBe(1)
    expect(r.log).not.toMatch(/release create/)
  })

  it('fails, and creates nothing, when GitHub cannot list the releases', () => {
    const r = runWithGh(draft, '', { GH_API_FAIL: '1' })
    expect(r.status).not.toBe(0)
    expect(r.log).not.toMatch(/release create/)
  })

  it('attaches every installer and the sums with the flags before the `--`', () => {
    const attach = runOf(step('publish', 'Attach files'))
    const r0 = runWithGh('true', '')
    const assets = join(r0.dir, 'assets')
    mkdirSync(assets)
    for (const f of ['Konclave_9.9.9_amd64.deb', 'web-manifest.json']) writeFileSync(join(assets, f), f)
    writeFileSync(join(r0.dir, 'SHA256SUMS'), 'x')
    const r = spawnSync('bash', ['-e', '-c', attach], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${join(r0.dir, 'bin')}:${process.env.PATH}`, RUNNER_TEMP: r0.dir, TAG: 'v9.9.9' },
    })
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
    const log = readFileSync(join(r0.dir, 'gh.log'), 'utf8')
    expect(log).toMatch(/^release upload --clobber v9\.9\.9 -- Konclave_9\.9\.9_amd64\.deb$/m)
    expect(log).toMatch(/^release upload --clobber v9\.9\.9 -- \S+\/SHA256SUMS$/m)
    // The manifest goes up once, without --clobber.
    expect(log).toMatch(/^release upload v9\.9\.9 web-manifest\.json$/m)
    expect(log).not.toMatch(/--clobber.*web-manifest\.json/)
  })
})

/** Runs a step's shell under bash -e, as GitHub does, in a fresh RUNNER_TEMP. */
function runStep(script: string, env: Record<string, string>, setup: (dir: string) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'release-step-'))
  setup(dir)
  const r = spawnSync('bash', ['-e', '-c', script], { encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: dir, ...env } })
  return { status: r.status, out: `${r.stdout}${r.stderr}` }
}

describe.skipIf(!hasBash)('the publish job checks the ids before fetching anything', () => {
  const name = 'The artifact ids the jobs reported'
  const ok = { LINUX: '101', MACOS: '102', WINDOWS: '103', NOTES: '104', MANIFEST: '105' }

  it('takes each id from the job that made it', () => {
    const s = step('publish', name)
    const from: Record<string, string> = { LINUX: 'build-linux', MACOS: 'build-macos', WINDOWS: 'build-windows', NOTES: 'notes', MANIFEST: 'web' }
    for (const [k, j] of Object.entries(from)) expect(s).toMatch(new RegExp(`\\n\\s+${k}: \\$\\{\\{ needs\\.${j}\\.outputs\\.id \\}\\}\\n`))
  })

  it('passes five distinct numbers', () => {
    const r = runStep(runOf(step('publish', name)), ok)
    expect(r.status, r.out).toBe(0)
  })

  it('refuses an id that is missing, not a number, or given twice', () => {
    for (const bad of [{ MACOS: '' }, { NOTES: 'abc' }, { LINUX: '12a' }, { WINDOWS: '-1' }, { LINUX: '1\n2' }, { MANIFEST: '101' }]) {
      const r = runStep(runOf(step('publish', name)), { ...ok, ...bad })
      expect(r.status, JSON.stringify(bad)).toBe(1)
    }
  })
})

const hasJq = spawnSync('jq', ['--version']).status === 0

describe.skipIf(!hasBash || !hasJq)('attest signs only the manifest of the tag\'s commit and version', () => {
  const name = 'The manifest the web job fingerprinted'
  const SHA = 'a'.repeat(40)
  const put = (text: string) => (dir: string) => {
    mkdirSync(join(dir, 'manifest'))
    writeFileSync(join(dir, 'manifest', 'web-manifest.json'), text)
  }
  const sha256 = (text: string) => spawnSync('sha256sum', { input: text, encoding: 'utf8' }).stdout.split(' ')[0]!
  const runText = (text: string, env: Record<string, string> = {}, extra = false) =>
    runStep(runOf(step('attest', name)), { FINGERPRINT: sha256(text), GITHUB_SHA: SHA, TAG: 'v9.9.9', ...env }, (dir) => {
      put(text)(dir)
      if (extra) writeFileSync(join(dir, 'manifest', 'other.json'), '{}')
    })
  const run = (m: unknown, env: Record<string, string> = {}) => runText(JSON.stringify(m), env)

  it('reads the tag through env', () => {
    expect(step('attest', name)).toMatch(/\n\s+TAG: \$\{\{ inputs\.tag \|\| github\.ref_name \}\}\n/)
  })

  it('passes the manifest of the run\'s commit and the tag\'s version', () => {
    const r = run({ version: '9.9.9', commit: SHA, files: [] })
    expect(r.status, r.out).toBe(0)
  })

  it('refuses a manifest of another commit or another version, or not a manifest at all', () => {
    for (const m of [{ version: '9.9.9', commit: 'b'.repeat(40) }, { version: '9.9.8', commit: SHA }, { version: '9.9.9' }, { commit: SHA }, [], 'x']) {
      expect(run(m).status, JSON.stringify(m)).not.toBe(0)
    }
  })

  it('refuses more than one JSON value, even when the first is the right manifest', () => {
    const good = JSON.stringify({ version: '9.9.9', commit: SHA, files: [] })
    expect(runText(good).status).toBe(0)
    for (const text of [`${good}${good}`, `${good}\n{"version":"0.0.1"}`, `${good} 1`]) expect(runText(text).status, text).not.toBe(0)
  })

  it('refuses an artifact that carries another file beside the manifest', () => {
    const good = JSON.stringify({ version: '9.9.9', commit: SHA, files: [] })
    expect(runText(good, {}, true).status).not.toBe(0)
  })

  it('refuses a manifest the web job did not fingerprint', () => {
    expect(run({ version: '9.9.9', commit: SHA }, { FINGERPRINT: '0'.repeat(64) }).status).not.toBe(0)
  })
})

describe('the sums are over the files this run built, and the release is checked against them', () => {
  it('sums before the first upload, from the gathered and checked set, and downloads nothing before', () => {
    const p = jobs.publish!
    const gather = p.indexOf('node scripts/stage-installers-cli.mjs gather "$RUNNER_TEMP/legs" "$RUNNER_TEMP/assets"')
    const check = p.indexOf('node scripts/stage-installers-cli.mjs check "$RUNNER_TEMP/assets"')
    const sums = p.indexOf('sha256sum -- *')
    const firstUpload = p.indexOf('gh release upload')
    expect(gather).toBeGreaterThan(-1)
    expect(check).toBeGreaterThan(gather)
    expect(sums).toBeGreaterThan(check)
    expect(firstUpload).toBeGreaterThan(sums)
    expect(p.slice(0, sums)).not.toMatch(/gh release download "\$TAG"/)
    expect(jobs['build-linux']).toMatch(/node scripts\/stage-installers-cli\.mjs stage /)
  })

  it('then downloads the release and fails unless it holds exactly those files, each matching its sum', () => {
    const v = runOf(step('publish', 'Check the release against SHA256SUMS'))
    expect(v).toMatch(/^set -euo pipefail$/m)
    expect(v).toMatch(/^gh release download "\$TAG"$/m)
    expect(v).toMatch(/^cmp SHA256SUMS "\$RUNNER_TEMP\/SHA256SUMS"$/m)
    expect(v).toMatch(/^diff <\(ls -1 \| sort\) <\(\{ ls -1 "\$RUNNER_TEMP\/assets"; echo SHA256SUMS; \} \| sort\)$/m)
    expect(v).toMatch(/^sha256sum -c --strict SHA256SUMS$/m)
    expect(jobs.publish!.indexOf('sha256sum -c --strict')).toBeGreaterThan(jobs.publish!.lastIndexOf('gh release upload'))
  })
})
