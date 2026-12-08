// The browser loads the WASM through `ensureWasm()`, whose `?url` import does not resolve under
// node. Every test file gets the module initialised from disk before it runs, so a reader that asks
// the format registry (#1205) works in a test that never thought about the WASM. Because of that, a
// production path that forgets `ensureWasm()` would still pass here: newer-local-formats.test.ts holds
// the registry's callers to it by a source scan, which this file cannot do.
import { beforeAll } from 'vitest'
import { loadWasmForTest } from '../test-wasm'

beforeAll(loadWasmForTest)
