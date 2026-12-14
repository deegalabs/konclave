/// <reference types="node" />
// Test helper (#642): load the real WASM module for a test file that reaches `formatSupport`
// through the storage code (an import or an export parse). Nothing in the app imports this.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import init from './wasm-pkg/konclave_wasm.js'

export async function loadWasmForTest(): Promise<void> {
  await init({ module_or_path: readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'wasm-pkg', 'konclave_wasm_bg.wasm')) })
}
