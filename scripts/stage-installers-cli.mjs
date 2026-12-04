// The commands the desktop release runs (desktop-release.yml):
//   node scripts/stage-installers-cli.mjs stage <outDir>   with ARTIFACTS = tauri-action's artifactPaths
//   node scripts/stage-installers-cli.mjs check <dir>
//
// `stage` copies this platform's bundles into <outDir> under their release names. `check` fails unless
// <dir> holds exactly one installer of each kind and nothing else. The artifact paths come through the
// environment, as data, never interpolated into the shell.
//
// A file of its own, with no "am I the main module?" test, like check-sw-cli.mjs: that test misses on
// Windows, and the command would then exit 0 having done nothing. The rules are in
// stage-installers.mjs, with tests.
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { installerSetProblems, stagedAsset, tauriArch } from './stage-installers.mjs'

const fail = (msg) => {
  console.error(msg)
  process.exit(1)
}

const [cmd, dir] = process.argv.slice(2)
if (!dir) fail('usage: stage-installers-cli.mjs <stage|check> <dir>')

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
} else if (cmd === 'check') {
  const names = readdirSync(dir)
  const problems = installerSetProblems(names)
  if (problems.length) fail(`${dir}:\n${problems.join('\n')}`)
  console.log(`${dir}: one installer of each kind (${names.length} files).`)
} else {
  fail(`unknown command ${cmd}`)
}
