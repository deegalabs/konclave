import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

// Who may write to the release, in desktop-release.yml. The code that builds the installers is
// largely not ours (the frontend packages, the crates behind tauri-cli and git-cliff, every build
// script of the desktop tree), so the jobs that run it hold a read-only token and keep no credential
// on disk, and the one job that can write to the release builds nothing. The release also installs
// nothing from a cache another workflow wrote. Read as text by job, like the other workflow tests:
// the workflow runs only on a tag, so a mistake here would otherwise first show on a release.
const wf = readFileSync(new URL('../../.github/workflows/desktop-release.yml', import.meta.url), 'utf8')
/** Comments dropped, so a commented line can neither satisfy nor break a check. */
const code = (s: string) => s.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
const jobsText = code(wf.slice(wf.indexOf('\njobs:\n') + 1))
/** Every top-level job, by name, as text. */
const jobs: Record<string, string> = Object.fromEntries(
  [...jobsText.matchAll(/\n  ([a-z][a-z-]*):\n([\s\S]*?)(?=\n  [a-z][a-z-]*:\n|$)/g)].map((m) => [m[1]!, m[2]!]),
)
/** The job's own `permissions:` block, or '' when it has none and inherits the workflow's. */
const permissionsOf = (job: string) => /\n    permissions:\n((?: {6}\S.*\n?)+)/.exec(`\n${job}`)?.[1] ?? ''
/** The steps of a job, one string each. */
const stepsOf = (job: string) => job.split(/\n(?= {6}- )/).slice(1)
const builds = (job: string) => /pnpm install|\bcargo |uses: tauri-apps\/tauri-action@/.test(job)

describe('the release workflow gives write access only to a job that builds nothing', () => {
  it('reads the job list it checks', () => {
    expect(Object.keys(jobs).sort()).toEqual(['build', 'notes', 'publish', 'web'])
  })

  it('the workflow-level token is read-only', () => {
    expect(code(wf)).toMatch(/^permissions:\n  contents: read\n(?! )/m)
  })

  it('every job that builds declares a read-only token and keeps no credential on the runner', () => {
    const building = Object.entries(jobs).filter(([, j]) => builds(j))
    expect(building.map(([n]) => n).sort()).toEqual(['build', 'notes', 'web'])
    for (const [name, job] of building) {
      const perms = permissionsOf(job)
      expect(perms, name).toMatch(/contents: read/)
      expect(perms, name).not.toMatch(/contents: write/)
      const checkouts = stepsOf(job).filter((s) => /uses: actions\/checkout@/.test(s))
      expect(checkouts.length, name).toBeGreaterThan(0)
      for (const c of checkouts) expect(c, name).toMatch(/persist-credentials: false/)
    }
  })

  it('only the publish job can write to the release, and it runs no build tool and no third-party action', () => {
    const writers = Object.entries(jobs).filter(([, j]) => /contents: write/.test(permissionsOf(j)))
    expect(writers.map(([n]) => n)).toEqual(['publish'])
    const p = jobs.publish!
    expect(p).not.toMatch(/\bpnpm\b|\bnpm (?:i|install|ci)\b|\bnpx\b|\bcargo\b|\bpip\b/)
    for (const u of p.matchAll(/uses: ([^@\s]+)@/g)) expect(u[1]).toMatch(/^actions\//)
  })

  it('tauri-action only builds: it is given no release and no token', () => {
    const tauri = stepsOf(jobs.build!).find((s) => /uses: tauri-apps\/tauri-action@/.test(s))
    expect(tauri).toBeDefined()
    expect(tauri).not.toMatch(/tagName|releaseId|releaseDraft|releaseBody|GITHUB_TOKEN|secrets\./)
    expect(jobs.build).not.toMatch(/secrets\.|GITHUB_TOKEN|GH_TOKEN/)
  })

  it('installs nothing from a cache: no package cache under setup-node, no Rust cache', () => {
    for (const [name, job] of Object.entries(jobs)) {
      for (const s of stepsOf(job).filter((x) => /uses: actions\/setup-node@/.test(x))) {
        expect(s, name).not.toMatch(/\n\s+cache(?:-dependency-path)?:/)
      }
      expect(job, name).not.toMatch(/rust-cache|actions\/cache@/)
    }
  })

  it('sums the files it received, before uploading them, and checks the release against those sums', () => {
    const p = jobs.publish!
    const sums = p.indexOf('sha256sum -- *')
    const firstUpload = p.indexOf('gh release upload')
    // The last check, not the web manifest's fingerprint check that comes before the sums.
    const verify = p.lastIndexOf('sha256sum -c')
    expect(sums).toBeGreaterThan(-1)
    expect(firstUpload).toBeGreaterThan(sums)
    // The sums are never computed over what is on the release: nothing is downloaded from it before.
    expect(p.slice(0, sums)).not.toMatch(/gh release download "\$TAG"(?! -p web-manifest\.json)/)
    expect(verify).toBeGreaterThan(firstUpload)
    expect(p).toMatch(/node scripts\/stage-installers-cli\.mjs check /)
    expect(jobs.build).toMatch(/node scripts\/stage-installers-cli\.mjs stage /)
  })

  it('changes no release that is already published', () => {
    expect(jobs.publish).toMatch(/isDraft/)
  })
})
