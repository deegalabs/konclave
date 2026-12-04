// The commands the desktop release runs (desktop-release.yml):
//   node scripts/stage-installers-cli.mjs stage <outDir>   with ARTIFACTS = tauri-action's artifactPaths
//   node scripts/stage-installers-cli.mjs gather <legsDir> <outDir>
//   node scripts/stage-installers-cli.mjs check <dir>
//
// `stage` copies this platform's bundles into <outDir> under their release names. `gather` copies the
// files of <legsDir>/<Linux|macOS|Windows> into <outDir>, failing unless those are the only folders,
// each holds only its platform's kinds, and no name repeats. `check` fails unless <dir> holds exactly
// one installer of each kind and nothing else. The artifact paths come through the
// environment, as data, never interpolated into the shell.
//
// A file of its own, with no "am I the main module?" test, like check-sw-cli.mjs: that test misses on
// Windows, and the command would then exit 0 having done nothing. The rules are in
// stage-installers.mjs, with tests.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { installerSetProblems, LEG_KINDS, legProblems, stagedAsset, tauriArch } from './stage-installers.mjs'

const fail = (msg) => {
  console.error(msg)
  process.exit(1)
}

const [cmd, dir, out] = process.argv.slice(2)
if (!dir) fail('usage: stage-installers-cli.mjs <stage|gather|check> <dir> [<outDir>]')
/** The entries of a directory that must exist, or a clean failure. */
const entries = (d) => {
  if (!existsSync(d) || !statSync(d).isDirectory()) fail(`no directory at ${d}`)
  return readdirSync(d)
}
// lstat: a link is not a file here, whatever it points at.
const isFile = (p) => lstatSync(p).isFile()

if (cmd === 'stage') {
  let paths
  try {
    paths = JSON.parse(process.env.ARTIFACTS ?? '')
  } catch {
    fail('ARTIFACTS is not tauri-action\'s artifactPaths JSON')
  }
  if (!Array.isArray(paths) || paths.length === 0) fail('tauri-action reported no bundles')
  mkdirSync(dir, { recursive: true })
  const arch = tauriArch(process.arch)
  for (const p of paths) {
    let asset
    try {
      asset = stagedAsset(p, arch)
    } catch (e) {
      fail(e.message)
    }
    if (!existsSync(asset.from) || !statSync(asset.from).isFile()) fail(`no file at ${asset.from}`)
    if (existsSync(join(dir, asset.name))) fail(`two bundles would be named ${asset.name}`)
    copyFileSync(asset.from, join(dir, asset.name))
    console.log(`${asset.name} <- ${asset.from}`)
  }
} else if (cmd === 'gather') {
  if (!out) fail('usage: stage-installers-cli.mjs gather <legsDir> <outDir>')
  const legs = entries(dir).sort()
  const expected = Object.keys(LEG_KINDS).sort()
  if (legs.join(',') !== expected.join(',')) fail(`${dir} holds ${legs.join(', ') || 'nothing'}, not ${expected.join(', ')}`)
  mkdirSync(out, { recursive: true })
  for (const os of legs) {
    const names = entries(join(dir, os))
    const problems = legProblems(os, names)
    for (const n of names) if (!isFile(join(dir, os, n))) problems.push(`${os}/${n} is not a file`)
    if (problems.length) fail(problems.join('\n'))
    for (const n of names) {
      if (existsSync(join(out, n))) fail(`two platforms built ${n}`)
      copyFileSync(join(dir, os, n), join(out, n))
      console.log(`${n} <- ${os}`)
    }
  }
} else if (cmd === 'check') {
  const names = entries(dir)
  const problems = installerSetProblems(names)
  for (const n of names) if (!isFile(join(dir, n))) problems.push(`${n} is not a file`)
  if (problems.length) fail(`${dir}:\n${problems.join('\n')}`)
  console.log(`${dir}: one installer of each kind (${names.length} files).`)
} else {
  fail(`unknown command ${cmd}`)
}
