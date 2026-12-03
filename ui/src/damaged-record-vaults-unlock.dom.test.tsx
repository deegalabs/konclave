// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { ToastProvider } from './toast'
import { en as dict } from './i18n/en'
const en = (k: string): string => dict[k] ?? k
vi.mock('./screens/NetVault', () => ({ default: () => null }))
vi.mock('./api', async (orig) => ({ ...(await orig<typeof import('./api')>()), health: async () => false, getVaults: async () => [], isVaultUnlocked: () => false, setSelectedVault: vi.fn() }))
const Vaults = (await import('./screens/Vaults')).default
const put = (rec: object) => new Promise<void>((resolve, reject) => {
  const req = indexedDB.open('konclave', 1)
  req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('vaults')) req.result.createObjectStore('vaults', { keyPath: 'id' }) }
  req.onerror = () => reject(req.error)
  req.onsuccess = () => { const tx = req.result.transaction('vaults', 'readwrite'); tx.objectStore('vaults').put(rec); tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error) }
})
describe('the vault list unlock dialog on a damaged record', () => {
  afterEach(cleanup)
  for (const [iters, key] of [[2 ** 31, 'vaults.openDamaged'], [600_000, 'vaults.unlockWrong']] as const) {
    it(`kdfIters ${iters} -> ${key}`, async () => {
      localStorage.setItem('konclave.locale', 'en')
      const GK = (iters === 600_000 ? 'cd' : 'ef').repeat(32)
      await put({ id: GK, name: 'Altered' + iters, groupKey: GK, address: 'u1x', roster: ['A', 'B'], createdAt: 1, salt: new Uint8Array(16), iv: new Uint8Array(12), cipher: new Uint8Array(48), kdfIters: iters })
      render(<MemoryRouter><I18nProvider><ToastProvider><Vaults /></ToastProvider></I18nProvider></MemoryRouter>)
      fireEvent.click(await screen.findByRole('button', { name: en('vaults.enterNamed').replace('{name}', 'Altered' + iters) }))
      fireEvent.change(await screen.findByPlaceholderText(en('vaults.passphrase')), { target: { value: 'pass phrase here' } })
      fireEvent.click(screen.getByRole('button', { name: en('vaults.enterArrow') }))
      expect(await screen.findByText(en(key), {}, { timeout: 8000 })).toBeTruthy()
    }, 15000)
  }
})
