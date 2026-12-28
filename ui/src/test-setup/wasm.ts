// Every test file starts with the real wasm loaded (#1187). The screens read a destination through
// the seal's verdict, which lives in the wasm, so a test that types an address meets the same reader
// the app does. Loading costs a few milliseconds a file. A file that mocks the wasm module still
// gets its mock: this loads the real module, and the mock replaces what the test file imports.
import { vi } from 'vitest'
import { loadWasmForTest } from '../test-wasm'

// In the app `ensureWasm()` fetches the module by URL. A test has no server, and many stub `fetch`,
// so here it reads the same bytes from disk, once per module graph: a file that calls
// `vi.resetModules()` gets a fresh glue, and this loads the wasm into that one. It keeps the app's
// contract (one shared promise, a failure retried), and a file that mocks `./wasm-ready` keeps its mock.
vi.mock('../wasm-ready', () => {
  let started: Promise<unknown> | null = null
  return {
    ensureWasm: (): Promise<unknown> => {
      if (!started) started = loadWasmForTest().catch((e) => { started = null; throw e })
      return started
    },
  }
})

await loadWasmForTest()
