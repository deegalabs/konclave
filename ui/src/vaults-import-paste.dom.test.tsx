// @vitest-environment jsdom
// #642: what the Vaults screen's import field shows for a pasted backup. The real screen and the real
// export parse over the real WASM; only the WASM load is stood in, so it can fail.
import 'fake-indexeddb/auto'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { ToastProvider } from './toast'
import { en as dict } from './i18n/en'
import { loadWasmForTest } from './test-wasm'
const en = (k: string): string => dict[k] ?? k

const h = vi.hoisted(() => ({ ensure: (): Promise<unknown> => Promise.resolve() }))
vi.mock('./wasm-ready', () => ({ ensureWasm: () => h.ensure() }))
vi.mock('./screens/NetVault', () => ({ default: () => null }))
vi.mock('./helper', async (orig) => ({ ...(await orig<typeof import('./helper')>()), helperConfigured: () => true }))
vi.mock('./api', async (orig) => ({ ...(await orig<typeof import('./api')>()), health: async () => false, getVaults: async () => [], isVaultUnlocked: () => true, setSelectedVault: vi.fn() }))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [], readVaults: async () => [] }))
const Vaults = (await import('./screens/Vaults')).default

beforeAll(loadWasmForTest)
beforeEach(() => { localStorage.setItem('konclave.locale', 'en'); h.ensure = () => Promise.resolve() })
afterEach(cleanup)

const file = (version: number) => JSON.stringify({ format: 'konclave-vault-export', version, exportedAt: 1, salt: 'aa', iv: 'bb', cipher: 'cc' })
async function paste(text: string) {
  render(<MemoryRouter><I18nProvider><ToastProvider><Vaults /></ToastProvider></I18nProvider></MemoryRouter>)
  fireEvent.click(await screen.findByText(en('import.link')))
  const field = await screen.findByPlaceholderText(en('import.dropOrPaste'))
  fireEvent.change(field, { target: { value: text } })
  return field
}

describe('the Vaults import field (#642)', () => {
  it('a backup from a newer Konclave says to update, not "does not look like an export"', async () => {
    await paste(file(3))
    await screen.findByText(en('storage.err.unsupportedVersion'))
    expect(screen.queryByText(en('import.notRecognized'))).toBeNull()
  })
  it('a WASM that did not load says what to do, not "does not look like an export"', async () => {
    h.ensure = () => Promise.reject(new Error('offline'))
    await paste(file(2))
    await screen.findByText(en('import.errWasm'))
    expect(screen.queryByText(en('import.notRecognized'))).toBeNull()
  })
  it('text that is not an export keeps the plain hint', async () => {
    await paste('hello')
    await screen.findByText(en('import.notRecognized'))
  })
  it('a field cleared while the load is pending is not filled again by it', async () => {
    let release!: () => void
    h.ensure = () => new Promise((r) => { release = () => r(undefined) })
    const field = await paste(file(2))
    fireEvent.change(field, { target: { value: '' } })
    release()
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.queryByText(en('import.btn'))).toBeNull()
    expect(screen.getByPlaceholderText(en('import.dropOrPaste'))).toBeTruthy()
  })
})
