// @vitest-environment jsdom
// #642: what the import field says about the text in it. The registry is asked through the WASM, so
// the load can fail and can be slow; neither may end as "does not look like an export", and a slow
// answer never lands over a newer input. The real parse; the WASM load stood in.
import 'fake-indexeddb/auto'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { loadWasmForTest } from './test-wasm'

const h = vi.hoisted(() => ({ ensure: (): Promise<unknown> => Promise.resolve() }))
vi.mock('./wasm-ready', () => ({ ensureWasm: () => h.ensure() }))
const { useExportPaste } = await import('./export-paste')
const { en } = await import('./i18n/en')
const { ptBR } = await import('./i18n/pt-BR')

beforeAll(loadWasmForTest)
beforeEach(() => { h.ensure = () => Promise.resolve() })
afterEach(cleanup)

const file = (version: unknown) => JSON.stringify({ format: 'konclave-vault-export', version, exportedAt: 1, salt: 'aa', iv: 'bb', cipher: 'cc' })
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

describe('the import field', () => {
  it('a backup from a newer Konclave says so, and offers no passphrase step', async () => {
    const { result } = renderHook(() => useExportPaste())
    act(() => result.current.read(file(3)))
    await flush()
    expect(result.current.parsed).toBeNull()
    expect(result.current.problem).toBe('import.errNewer')
  })
  it('an export this build opens is parsed, with no problem', async () => {
    const { result } = renderHook(() => useExportPaste())
    act(() => result.current.read(file(2)))
    await flush()
    expect(result.current.parsed?.version).toBe(2)
    expect(result.current.problem).toBeNull()
  })
  it('text that is not an export has no problem named: the plain hint stays', async () => {
    const { result } = renderHook(() => useExportPaste())
    act(() => result.current.read('hello'))
    await flush()
    expect(result.current.parsed).toBeNull()
    expect(result.current.problem).toBe('import.notRecognized')
  })
  it('a version that is not a version says "not a backup", not "newer"', async () => {
    const { result } = renderHook(() => useExportPaste())
    for (const v of [0, '2', null, 2.5]) {
      act(() => result.current.read(file(v)))
      await flush()
      expect(result.current.problem, String(v)).toBe('import.notRecognized')
    }
  })
  it('the last message stays while a new read runs, and changes only with the outcome', async () => {
    const { result } = renderHook(() => useExportPaste())
    act(() => result.current.read(file(3)))
    await flush()
    expect(result.current.problem).toBe('import.errNewer')
    let release!: () => void
    h.ensure = () => new Promise((r) => { release = () => r(undefined) })
    act(() => result.current.read(file(3) + ' '))
    expect(result.current.reading).toBe(true)
    expect(result.current.problem).toBe('import.errNewer')
    act(() => release())
    await flush()
    expect(result.current.problem).toBe('import.errNewer')
  })
  it('a WASM that did not load says so, in words that name what to do, not "not an export"', async () => {
    h.ensure = () => Promise.reject(new Error('network down'))
    const { result } = renderHook(() => useExportPaste())
    act(() => result.current.read(file(2)))
    await flush()
    expect(result.current.parsed).toBeNull()
    expect(result.current.problem).toBe('import.errWasm')
    // The same key exists in both languages, and reading again tries the load again.
    expect(en['import.errWasm']).toMatch(/try again/)
    expect(ptBR['import.errWasm']).toMatch(/tente outra vez/)
    expect(JSON.stringify(result.current)).not.toMatch(/network down/)
    h.ensure = () => Promise.resolve()
    act(() => result.current.read(file(2)))
    await flush()
    expect(result.current.parsed?.version).toBe(2)
    expect(result.current.problem).toBeNull()
  })
  it('the newer-version text is its own key, in both languages, apart from the shared one', () => {
    expect(en['import.errNewer']).toMatch(/newer Konclave/)
    expect(ptBR['import.errNewer']).toMatch(/Konclave mais novo/)
    expect(en['import.errNewer']).not.toBe(en['storage.err.unsupportedVersion'])
  })
  it('a slow answer never lands over a newer input', async () => {
    let release!: () => void
    h.ensure = () => new Promise((r) => { release = () => r(undefined) })
    const { result } = renderHook(() => useExportPaste())
    act(() => result.current.read(file(2)))
    expect(result.current.reading).toBe(true)
    act(() => result.current.read(''))          // the member clears the field while the load is pending
    act(() => release())
    await flush()
    expect(result.current.parsed).toBeNull()
    expect(result.current.reading).toBe(false)
  })
  it('of two reads in flight, the later one wins', async () => {
    const waits: (() => void)[] = []
    h.ensure = () => new Promise((r) => { waits.push(() => r(undefined)) })
    const { result } = renderHook(() => useExportPaste())
    act(() => result.current.read(file(2)))
    act(() => result.current.read(file(3)))
    act(() => { waits[1]?.(); waits[0]?.() })
    await flush()
    expect(result.current.parsed).toBeNull()
    expect(result.current.problem).toBe('import.errNewer')
  })
  it('reset drops a read still in flight', async () => {
    let release!: () => void
    h.ensure = () => new Promise((r) => { release = () => r(undefined) })
    const { result } = renderHook(() => useExportPaste())
    act(() => result.current.read(file(2)))
    act(() => result.current.reset())
    act(() => release())
    await flush()
    expect(result.current.parsed).toBeNull()
  })
})
