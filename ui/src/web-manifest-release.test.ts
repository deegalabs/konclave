import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

// #605: the release writes the web manifest, signs it in a job of its own, puts its line in the notes,
// and sums and attaches it with the installers. Read as text by job, like the other workflow tests: the workflow runs only on a tag, so a
// mistake here would otherwise first show on a release.
const wf = readFileSync(new URL('../../.github/workflows/desktop-release.yml', import.meta.url), 'utf8')
/** The text of one top-level job, comments dropped so a commented line cannot satisfy a check. */
const job = (name: string) => {
  const m = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z-]+:\\n|$)`).exec(wf)
  expect(m, name).not.toBeNull()
  return m![1]!.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
}

describe('the web manifest in the release workflow (#605)', () => {
  it('builds both apps with one set of addresses, declared once for the workflow', () => {
    expect(wf).toMatch(/^env:\n  VITE_HELPER_BASE: \S+\n  VITE_RELAY_BASE: \S+$/m)
    expect(job('build-linux')).not.toMatch(/VITE_HELPER_BASE:/)
    expect(job('web')).not.toMatch(/VITE_[A-Z_]+:/)
  })

  it('builds the installers from the tag too, on a manual run', () => {
    expect(job('build-linux')).toMatch(/ref: \$\{\{ inputs\.tag \|\| github\.ref \}\}/)
  })

  it('checks out the tag and refuses a tag that is not the app version', () => {
    const w = job('web')
    expect(w).toMatch(/ref: \$\{\{ inputs\.tag \|\| github\.ref \}\}/)
    expect(w).toMatch(/test "\$\(git rev-parse HEAD\)" = "\$\(git rev-parse "refs\/tags\/\$TAG\^\{commit\}"\)"/)
    expect(w).toMatch(/test "\$TAG" = "v\$version"/)
    // The attestation names GITHUB_SHA: a run started anywhere but the tag is refused.
    expect(w).toMatch(/test "\$GITHUB_SHA" = "\$\(git rev-parse HEAD\)"/)
  })

  it('builds the web app twice and fails when the two manifests differ', () => {
    const w = job('web')
    expect(w.match(/pnpm -C ui run build/g)).toHaveLength(2)
    expect(w).not.toMatch(/KONCLAVE_DESKTOP_BUILD/)
    expect(w).toMatch(/cmp "\$RUNNER_TEMP\/first\.json" web-manifest\.json \|\|/)
    expect(w).toMatch(/node scripts\/check-sw-cli\.mjs web ui\/dist\/sw\.js/)
    expect(w).toMatch(/node scripts\/check-desktop-bundle-cli\.mjs --web ui\/dist/)
  })

  it('attests the manifest in a job of its own: the web job that runs pnpm cannot sign', () => {
    expect(job('web')).toMatch(/permissions:\n      contents: read\n(?! {6}\S)/)
    expect(job('web')).not.toMatch(/attest-build-provenance|id-token|attestations/)
    const a = job('attest')
    expect(a).toMatch(/permissions:\n      contents: read\n      id-token: write\n      attestations: write\n/)
    expect(a).toMatch(/uses: actions\/attest-build-provenance@[0-9a-f]{40} # v\d/)
    expect(a).toMatch(/subject-path: \$\{\{ runner\.temp \}\}\/manifest\/web-manifest\.json/)
  })

  it('puts the manifest line in the notes through env, never interpolated into the script', () => {
    const n = job('notes')
    expect(n).toMatch(/needs: web/)
    expect(n).toMatch(/WEB_NOTES: \$\{\{ needs\.web\.outputs\.notes \}\}/)
    expect(n).toMatch(/echo "\$WEB_NOTES"/)
    expect(n).toMatch(/test -n "\$WEB_NOTES" \|\|/)
    // The notes are computed on their own line, where a failure stops the step.
    expect(job('web')).toMatch(/\n\s+notes=\$\(node scripts\/web-manifest-cli\.mjs notes web-manifest\.json\)\n\s+test -n "\$notes"/)
    expect(job('web')).not.toMatch(/echo "notes=\$\(/)
    for (const j of [job('notes'), job('build-linux'), job('publish'), job('attest'), job('web')]) {
      for (const run of j.split(/\n\s+run: \|/).slice(1)) expect(run.split(/\n\s+- /)[0]).not.toMatch(/\$\{\{/)
    }
    // A release ships no installers without the manifest of its web app (#605).
    expect(job('publish')).toMatch(/needs: \[build-linux, build-macos, build-windows, notes, web, attest\]/)
  })

  it('sums the manifest with the installers, checks its fingerprint, and never replaces one', () => {
    const c = job('publish')
    const check = c.indexOf('echo "$FINGERPRINT  web-manifest.json" | sha256sum -c -')
    const sums = c.indexOf('sha256sum -- *')
    const attach = c.indexOf('gh release upload "$TAG" web-manifest.json')
    expect(check).toBeGreaterThan(-1)
    expect(sums).toBeGreaterThan(check)
    expect(attach).toBeGreaterThan(sums)
    // Uploaded only when the release has none; one already there must be the same file.
    expect(c).toMatch(/cmp "\$RUNNER_TEMP\/prev\/web-manifest\.json" web-manifest\.json \|\|/)
    expect(c).not.toMatch(/gh release upload[^\n]*--clobber[^\n]*web-manifest\.json/)
    expect(c).toMatch(/\[ "\$f" = web-manifest\.json \] \|\| gh release upload --clobber "\$TAG" -- "\$f"/)
  })

  it('checks production against the manifest after attaching it, on a tag push only', () => {
    const c = job('publish')
    const attach = c.indexOf('gh release upload "$TAG" web-manifest.json')
    const prod = c.indexOf('node scripts/verify-web.mjs --manifest="$RUNNER_TEMP/assets/web-manifest.json" --expect-version="${TAG#v}"')
    expect(attach).toBeGreaterThan(-1)
    expect(prod).toBeGreaterThan(attach)
    // Last: a red production check never leaves the release without its sums, and a usage error
    // (exit 3) is not retried.
    const sums = c.indexOf('gh release upload --clobber "$TAG" -- "$RUNNER_TEMP/SHA256SUMS"')
    expect(sums).toBeGreaterThan(-1)
    expect(prod).toBeGreaterThan(sums)
    expect(c).toMatch(/\[ "\$code" -eq 3 \] && exit 3/)
    expect(c).toMatch(/- name: Production serves this release\n\s+if: github\.event_name == 'push'/)
  })

  it('release.mjs prints the release steps RELEASING.md gives: tag the merge commit, never push main', () => {
    const rel = readFileSync(new URL('../../scripts/release.mjs', import.meta.url), 'utf8')
    expect(rel).not.toMatch(/push origin main/)
    expect(rel).toMatch(/tag that merge commit/)
  })
})
