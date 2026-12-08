// The browser loads the WASM through `ensureWasm()`, whose `?url` import does not resolve under
// node. Every test file gets the module initialised from disk before it runs, so a reader that asks
// the format registry (#1205) works in a test that never thought about the WASM. Production code still
// has to call `ensureWasm()` first: the source scans hold that, not this file.
import { beforeAll } from 'vitest'
import { loadWasmForTest } from '../test-wasm'

beforeAll(loadWasmForTest)
