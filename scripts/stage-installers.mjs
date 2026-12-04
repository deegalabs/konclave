// What the desktop release attaches, and under which names.
//
// The installers are built in one job per platform, with a read-only token, and attached to the
// release by a separate job that builds nothing (desktop-release.yml). Between the two they travel as
// workflow artifacts, so the names they will carry on the release are decided here, where the build
// job stages them, and checked again where the publish job receives them.
//
// The names are the ones tauri-action gave when it uploaded the files itself (v0.6.2,
// src/utils.ts getAssetName): the file name tauri's CLI wrote, except the macOS app, which is a
// directory and goes out as a tarball named `<name>_<arch>.app.tar.gz`. Keeping them means a link to
// an older release's asset keeps its shape.
//
// The rules live here, with tests (ui/src/stage-installers.test.ts); the commands the workflow runs
// are in stage-installers-cli.mjs.

/** One installer of each kind, and nothing else. A new bundle target is a change to this list. */
export const KINDS = ['-setup.exe', '.dmg', '.app.tar.gz', '.deb', '.rpm', '.AppImage']

/**
 * The kinds each platform's build leg produces, by the runner's OS name (RUNNER_OS). Each kind belongs
 * to one leg, so a leg's artifact can only carry its own platform's installers.
 */
export const LEG_KINDS = {
  Linux: ['.deb', '.rpm', '.AppImage'],
  macOS: ['.dmg', '.app.tar.gz'],
  Windows: ['-setup.exe'],
}

/** What is wrong with one leg's files: the leg is known, and every file is one of its kinds. */
export function legProblems(os, names) {
  const kinds = Object.hasOwn(LEG_KINDS, os) ? LEG_KINDS[os] : null
  if (!kinds) return [`unknown platform ${os}`]
  return names.filter((n) => !kinds.some((k) => n.endsWith(k))).map((n) => `${os} built ${n}, which is not one of its kinds`)
}

/** The last part of a path, whichever separator the runner's OS writes. */
const base = (p) => p.split(/[\\/]/).filter(Boolean).pop() ?? ''

/** The arch tauri-action wrote into the macOS tarball's name, from Node's `process.arch`. */
export function tauriArch(nodeArch) {
  if (nodeArch === 'arm64') return 'aarch64'
  if (nodeArch === 'x64') return 'x64'
  throw new Error(`no release name for arch ${nodeArch}`)
}

/**
 * Where to copy one bundle from, and the name it carries on the release. `path` is one entry of
 * tauri-action's `artifactPaths`, where the macOS app is the `.app` directory and the tarball sits
 * beside it as `<path>.tar.gz`. Throws on a bundle of any other kind.
 */
export function stagedAsset(path, arch) {
  if (typeof path !== 'string') throw new Error(`unexpected bundle path ${JSON.stringify(path)}`)
  const name = base(path)
  if (name.endsWith('.app')) {
    return { from: `${path}.tar.gz`, name: `${name.slice(0, -'.app'.length)}_${arch}.app.tar.gz` }
  }
  if (KINDS.some((k) => k !== '.app.tar.gz' && name.endsWith(k))) return { from: path, name }
  throw new Error(`unexpected bundle ${name}: add its kind to KINDS in scripts/stage-installers.mjs`)
}

/** What is wrong with a set of release file names: each kind exactly once, and nothing else. */
export function installerSetProblems(names) {
  if (!Array.isArray(names) || names.some((n) => typeof n !== 'string')) return ['not a list of file names']
  const problems = []
  for (const kind of KINDS) {
    const found = names.filter((n) => n.endsWith(kind))
    if (found.length !== 1) problems.push(`expected one ${kind}, found ${found.length}${found.length ? `: ${found.join(', ')}` : ''}`)
  }
  for (const n of names) {
    if (!KINDS.some((k) => n.endsWith(k))) problems.push(`unexpected file ${n}`)
  }
  return problems
}
