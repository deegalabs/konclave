import { describe, expect, it } from 'vitest'
// @ts-expect-error - a plain .mjs script, deliberately not part of the app's TS build
import { installerSetProblems, KINDS, stagedAsset, tauriArch } from '../../scripts/stage-installers.mjs'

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
})
