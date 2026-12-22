import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { codeAt } from './source-scan'

// #483. `init(wasmUrl)` was awaited in exactly ONE place, so every WASM call in the product worked
// only because the background signer happened to have run first. #481 gave the export a reason to
// touch WASM on a screen the signer never visits, and it failed with `Cannot read properties of
// undefined (reading '__wbindgen_malloc')` - a message that says nothing about initialisation to
// whoever hits it.
//
// The fix is `ensureWasm()`, idempotent and shared. These pin the two things that make it work.

const SRC = fileURLToPath(new URL('.', import.meta.url))

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) { sources(p, out); continue }
    if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p)
  }
  return out
}

// An import of the test helper, with or without the `.ts` the tsconfig allows (allowImportingTsExtensions).
const TEST_WASM_IMPORT = /from\s+['"][^'"]*\/test-wasm(\.ts)?['"]|import\(\s*['"][^'"]*\/test-wasm(\.ts)?['"]/

describe('the WASM is initialised in one place', () => {
  it('only wasm-ready.ts calls init', () => {
    // A second `init(...)` is a second load and a second answer to "is it ready yet". The point of
    // `ensureWasm` is that the question has one answer for the whole app.
    const offenders = sources(SRC)
      // test-wasm.ts is a test helper: nothing in the app imports it, and tests load the module from disk.
      .filter((p) => !p.endsWith('wasm-ready.ts') && !p.endsWith('test-wasm.ts'))
      .filter((p) => {
        const src = codeAt(p)
        // A default import of the wasm module IS the initialiser; named imports are the functions.
        return /^import\s+init\s+from\s+['"].*wasm-pkg/m.test(src)
      })
      .map((p) => relative(SRC, p))

    expect(
      offenders,
      `these load the WASM themselves instead of awaiting ensureWasm(): ${offenders.join(', ')}`,
    ).toEqual([])
  })

  it('no app file imports the test helper that loads the module from disk', () => {
    // test-wasm.ts reads the .wasm with node:fs. It is exempt from the scan above only because it is a
    // test helper, so the exemption holds only while nothing but tests import it.
    const offenders = sources(SRC)
      .filter((p) => !p.endsWith('test-wasm.ts'))
      // The vitest setup file (vite.config.ts `test.setupFiles`) runs only under the test runner; the
      // app build never reaches it. The name is matched exactly, so no other file inherits this.
      .filter((p) => relative(SRC, p) !== join('test-setup', 'wasm.ts'))
      .filter((p) => TEST_WASM_IMPORT.test(codeAt(p)))
      .map((p) => relative(SRC, p))
    expect(offenders, `app code imports test-wasm: ${offenders.join(', ')}`).toEqual([])
  })

  it('the scan for the test helper catches every spelling of the import', () => {
    for (const code of [
      `import { loadWasmForTest } from './test-wasm'`, `import { loadWasmForTest } from './test-wasm.ts'`,
      `const m = await import('../test-wasm')`, `const m = await import("./test-wasm.ts")`,
    ]) expect(TEST_WASM_IMPORT.test(code), code).toBe(true)
    expect(TEST_WASM_IMPORT.test(`import x from './test-wasm-other'`)).toBe(false)
  })

  it('and the one call that exists uses the supported signature', () => {
    // wasm-bindgen deprecated the positional form. The glue still honours it and warns every single
    // load ("using deprecated parameters for the initialization function; pass a single object
    // instead"), so the warning reached the console of everyone using the product - sitting next to
    // the real diagnostics, which is how a warning that means something gets missed. Pinned here
    // because the generated glue is REGENERATED on every wasm build: nothing else would notice the
    // day it stops accepting the old form, and the failure then is a blank screen, not a warning.
    // Comments are stripped FIRST. The file explains what was replaced, so it necessarily contains
    // the deprecated form as prose - and a guard satisfied (or broken) by the comment beside it
    // measures nothing. This repo has hit that both ways: a className test passed on its own comment.
    const code = codeAt(join(SRC, 'wasm-ready.ts'))

    expect(code, 'init must be passed an object').toMatch(/init\(\s*\{\s*module_or_path:/)
    expect(/init\(\s*wasmUrl\s*\)/.test(code), 'the deprecated positional form is back').toBe(false)
  })

  it('and nothing else reaches for the raw .wasm url', () => {
    // The url import is the other half of a hand-rolled init. Keeping it in one file is what makes
    // the rule above checkable at all.
    const offenders = sources(SRC)
      .filter((p) => !p.endsWith('wasm-ready.ts'))
      .filter((p) => /konclave_wasm_bg\.wasm\?url/.test(codeAt(p)))
      .map((p) => relative(SRC, p))

    expect(offenders, `these import the wasm url directly: ${offenders.join(', ')}`).toEqual([])
  })
})
