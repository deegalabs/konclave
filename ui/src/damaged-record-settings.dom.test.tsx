// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { ToastProvider } from './toast'
import { en as dict } from './i18n/en'
import { storageError } from './storage-errors'
const en = (k: string): string => dict[k] ?? k
const change = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock('./api', async (orig) => ({ ...(await orig<typeof import('./api')>()), health: async () => true,
  getVault: async () => ({ id: 'v', name: 'Treasury', threshold: 2, total: 2, member_list: [] }), getSelectedVault: () => 'v' }))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()),
  listVaults: async () => [{ id: 'v', name: 'Treasury', governance: 'quorum', myName: 'Ana', groupKey: 'ab'.repeat(32), roster: ['Ana', 'Bia'], secured: true }],
  changePassphrase: (...a: unknown[]) => change.fn(...a) }))
const { default: Settings } = await import('./screens/Settings')
describe('Settings rotation on a damaged record', () => {
  beforeEach(() => { localStorage.setItem('konclave.locale', 'en'); change.fn.mockReset() })
  afterEach(() => cleanup())
  for (const [code, key] of [['corrupt', 'vaults.openDamaged'], ['wrong-passphrase-saved', 'rotate.errWrong'], ['no-storage', 'vaults.openFailed']] as const) {
    it(`${code} -> ${key}`, async () => {
      change.fn.mockRejectedValue(storageError(code, 'x'))
      render(<MemoryRouter><I18nProvider><ToastProvider><Settings /></ToastProvider></I18nProvider></MemoryRouter>)
      fireEvent.click(await screen.findByRole('button', { name: en('rotate.open') }))
      const f = (k: string) => screen.getByLabelText(en(k)) as HTMLInputElement
      fireEvent.change(f('rotate.currentLabel'), { target: { value: 'old passphrase 123' } })
      fireEvent.change(f('rotate.newLabel'), { target: { value: 'correct horse battery staple' } })
      fireEvent.change(f('rotate.new2Label'), { target: { value: 'correct horse battery staple' } })
      await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: en('rotate.confirm') })) })
      expect(await screen.findByText(en(key))).toBeTruthy()
    })
  }
})
