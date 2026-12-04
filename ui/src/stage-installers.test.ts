import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error - a plain .mjs script, deliberately not part of the app's TS build
import { installerSetProblems, KINDS, LEG_KINDS, legProblems, stagedAsset, tauriArch } from '../../scripts/stage-installers.mjs'

// The names the desktop installers carry on a release. The build job stages them, with a read-only
// token, and the publish job checks the set it received before it sums and attaches it
// (desktop-release.yml). The names are the ones v0.26.0 shipped under, when tauri-action uploaded the
// files itself.
const V026 = [
  'Konclave-0.26.0-1.x86_64.rpm',
  'Konclave_0.26.0_aarch64.dmg',
  'Konclave_0.26.0_amd64.AppImage',
  'Konclave_0.26.0_amd64.deb',
  'Konclave_0.26.0_x64-setup.exe',
  'Konclave_aarch64.app.tar.gz',
]

describe('staging an installer under its release name', () => {
  it('keeps the file name tauri wrote, whichever separator the runner uses', () => {
    expect(stagedAsset('/a/target/release/bundle/deb/Konclave_0.26.0_amd64.deb', 'x64')).toEqual({
      from: '/a/target/release/bundle/deb/Konclave_0.26.0_amd64.deb',
      name: 'Konclave_0.26.0_amd64.deb',
    })
    expect(stagedAsset('D:\\a\\target\\release\\bundle\\nsis\\Konclave_0.26.0_x64-setup.exe', 'x64').name).toBe(
      'Konclave_0.26.0_x64-setup.exe',
    )
  })

  it('ships the macOS app as the tarball beside it, named with the arch as tauri-action named it', () => {
    expect(stagedAsset('/a/bundle/macos/Konclave.app', tauriArch('arm64'))).toEqual({
      from: '/a/bundle/macos/Konclave.app.tar.gz',
      name: 'Konclave_aarch64.app.tar.gz',
    })
  })

  it('refuses a bundle of a kind the release does not ship', () => {
    expect(() => stagedAsset('/a/bundle/msi/Konclave_0.26.0_x64_en-US.msi', 'x64')).toThrow(/unexpected bundle/)
    expect(() => stagedAsset('/a/bundle/macos/Konclave.app.tar.gz', 'aarch64')).toThrow(/unexpected bundle/)
    expect(() => stagedAsset('/a/bundle/appimage/', 'x64')).toThrow(/unexpected bundle/)
  })

  it('knows only the arches the runners have', () => {
    expect(tauriArch('arm64')).toBe('aarch64')
    expect(tauriArch('x64')).toBe('x64')
    expect(() => tauriArch('ia32')).toThrow()
  })

  it('stages every v0.26.0 installer under the name it shipped with', () => {
    const paths = [
      '/r/bundle/rpm/Konclave-0.26.0-1.x86_64.rpm',
      '/r/bundle/dmg/Konclave_0.26.0_aarch64.dmg',
      '/r/bundle/appimage/Konclave_0.26.0_amd64.AppImage',
      '/r/bundle/deb/Konclave_0.26.0_amd64.deb',
      'D:\\r\\bundle\\nsis\\Konclave_0.26.0_x64-setup.exe',
      '/r/bundle/macos/Konclave.app',
    ]
    expect(paths.map((p) => stagedAsset(p, 'aarch64').name).sort()).toEqual([...V026].sort())
  })
})

describe('the set of installers a release attaches', () => {
  it('accepts the v0.26.0 set', () => {
    expect(installerSetProblems(V026)).toEqual([])
    expect(KINDS).toHaveLength(V026.length)
  })

  it('refuses a missing platform', () => {
    expect(installerSetProblems(V026.filter((n) => !n.endsWith('.dmg')))).toEqual(['expected one .dmg, found 0'])
  })

  it('refuses two of a kind', () => {
    expect(installerSetProblems([...V026, 'Konclave_0.26.0_x86_64.dmg'])).toEqual([
      'expected one .dmg, found 2: Konclave_0.26.0_aarch64.dmg, Konclave_0.26.0_x86_64.dmg',
    ])
  })

  it('refuses any other file, so nothing rides along into the sums', () => {
    expect(installerSetProblems([...V026, 'SHA256SUMS'])).toEqual(['unexpected file SHA256SUMS'])
    expect(installerSetProblems([...V026, 'web-manifest.json'])).toEqual(['unexpected file web-manifest.json'])
  })

  it('refuses what is not a list of names', () => {
    expect(installerSetProblems([1] as unknown as string[])).toEqual(['not a list of file names'])
    expect(() => stagedAsset(1 as unknown as string, 'x64')).toThrow(/unexpected bundle path/)
  })

  it('has one kind for each bundle target tauri.conf.json builds', () => {
    // Which name each tauri bundle target gives its file. A target added to tauri.conf.json without a
    // kind here would be dropped by `stage`; a kind with no target would fail every release.
    const KIND_OF: Record<string, string> = { nsis: '-setup.exe', deb: '.deb', rpm: '.rpm', appimage: '.AppImage', app: '.app.tar.gz', dmg: '.dmg' }
    const conf = JSON.parse(readFileSync(new URL('../../src-tauri/tauri.conf.json', import.meta.url), 'utf8'))
    const targets: string[] = conf.bundle.targets
    for (const t of targets) expect(KIND_OF, t).toHaveProperty(t)
    expect(targets.map((t) => KIND_OF[t]).sort()).toEqual([...KINDS].sort())
  })
})

describe('one platform\'s files, as its build leg handed them on', () => {
  it('splits the kinds among the platforms, each kind to one', () => {
    const all = Object.values(LEG_KINDS as Record<string, string[]>).flat()
    expect(all.sort()).toEqual([...KINDS].sort())
    expect(Object.keys(LEG_KINDS).sort()).toEqual(['Linux', 'Windows', 'macOS'])
  })

  it('accepts a leg\'s own kinds and refuses another platform\'s', () => {
    expect(legProblems('Linux', ['Konclave_0.26.0_amd64.deb', 'Konclave-0.26.0-1.x86_64.rpm', 'Konclave_0.26.0_amd64.AppImage'])).toEqual([])
    expect(legProblems('Windows', ['Konclave_0.26.0_amd64.deb'])).toEqual(['Windows built Konclave_0.26.0_amd64.deb, which is not one of its kinds'])
    expect(legProblems('macOS', ['Konclave_0.26.0_x64-setup.exe'])).toHaveLength(1)
    expect(legProblems('toString', [])).toEqual(['unknown platform toString'])
  })
})

describe('the commands the release runs', () => {
  const cli = fileURLToPath(new URL('../../scripts/stage-installers-cli.mjs', import.meta.url))
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })
  const LEGS: Record<string, string[]> = {
    Linux: ['Konclave_0.26.0_amd64.deb', 'Konclave-0.26.0-1.x86_64.rpm', 'Konclave_0.26.0_amd64.AppImage'],
    macOS: ['Konclave_0.26.0_aarch64.dmg', 'Konclave_aarch64.app.tar.gz'],
    Windows: ['Konclave_0.26.0_x64-setup.exe'],
  }
  const legsDir = (legs: Record<string, string[]>) => {
    const d = mkdtempSync(join(tmpdir(), 'legs-'))
    for (const [os, names] of Object.entries(legs)) {
      mkdirSync(join(d, 'legs', os), { recursive: true })
      for (const n of names) writeFileSync(join(d, 'legs', os, n), `${os} ${n}`)
    }
    return d
  }

  it('gathers the three platforms into one set that passes the check', () => {
    const d = legsDir(LEGS)
    const g = run('gather', join(d, 'legs'), join(d, 'assets'))
    expect(g.status, g.stderr).toBe(0)
    expect(readdirSync(join(d, 'assets')).sort()).toEqual([...V026].sort())
    expect(readFileSync(join(d, 'assets', 'Konclave_0.26.0_amd64.deb'), 'utf8')).toBe('Linux Konclave_0.26.0_amd64.deb')
    expect(run('check', join(d, 'assets')).status).toBe(0)
  })

  it('refuses a leg carrying another platform\'s installer, so one leg cannot stand in for another', () => {
    const d = legsDir({ ...LEGS, Windows: ['Konclave_0.26.0_x64-setup.exe', 'Konclave_0.26.0_aarch64.dmg'] })
    const g = run('gather', join(d, 'legs'), join(d, 'assets'))
    expect(g.status).toBe(1)
    expect(g.stderr).toMatch(/Windows built Konclave_0\.26\.0_aarch64\.dmg/)
  })

  it('refuses a missing or an extra platform folder', () => {
    const { Windows: _w, ...noWindows } = LEGS
    expect(run('gather', join(legsDir(noWindows), 'legs'), join(tmpdir(), 'unused')).status).toBe(1)
    const extra = legsDir({ ...LEGS, Other: [] })
    expect(run('gather', join(extra, 'legs'), join(extra, 'assets')).stderr).toMatch(/not Linux, Windows, macOS/)
  })

  it('refuses a link where a file should be', () => {
    const d = legsDir(LEGS)
    writeFileSync(join(d, 'outside'), 'not from a build')
    symlinkSync(join(d, 'outside'), join(d, 'legs', 'Linux', 'Konclave_extra_amd64.deb'))
    expect(run('gather', join(d, 'legs'), join(d, 'assets')).status).toBe(1)
  })

  it('fails cleanly, with exit 1 and no stack trace, on a folder that is not there', () => {
    for (const r of [run('check', '/nonexistent-dir-x'), run('gather', '/nonexistent-dir-x', '/tmp/y')]) {
      expect(r.status).toBe(1)
      expect(r.stderr).toMatch(/^no directory at \/nonexistent-dir-x/)
      expect(r.stderr).not.toMatch(/\n\s+at /)
    }
  })

  it('refuses a folder named like an installer in the set', () => {
    const d = legsDir(LEGS)
    const g = run('gather', join(d, 'legs'), join(d, 'assets'))
    expect(g.status).toBe(0)
    mkdirSync(join(d, 'x.deb'))
    mkdirSync(join(d, 'set'))
    for (const n of V026.filter((n) => !n.endsWith('.deb'))) writeFileSync(join(d, 'set', n), n)
    mkdirSync(join(d, 'set', 'Konclave_0.26.0_amd64.deb'))
    expect(run('check', join(d, 'set')).stderr).toMatch(/is not a file/)
  })
})
