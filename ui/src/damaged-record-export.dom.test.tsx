// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { ToastProvider } from './toast'
import { en as dict } from './i18n/en'
import { storageError, type StorageErrorCode } from './storage-errors'
const en = (k: string): string => dict[k] ?? k

// Exporting opens the record with the passphrase, so a damaged record fails there too. It used to be
// said as a bad backup file ("Nothing was imported"), on a screen that imports nothing (#1084 review).
const fail = vi.hoisted(() => ({ code: 'corrupt' as string }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  health: async () => true,
  getVault: async () => ({ id: 'v', name: 'Treasury', threshold: 2, total: 2, member_list: [] }),
  getSelectedVault: () => 'v',
}))
vi.mock('./storage', async (orig) => ({
  ...(await orig<typeof import('./storage')>()),
  listVaults: async () => [{ id: 'v', name: 'Treasury', governance: 'quorum', myName: 'Ana', groupKey: 'ab'.repeat(32), roster: ['Ana', 'Bia'], secured: true }],
}))
vi.mock('./build-backup', async (orig) => ({
  ...(await orig<typeof import('./build-backup')>()),
  buildVaultBackup: async () => { const { storageError: se } = await import('./storage-errors'); throw se(fail.code as StorageErrorCode, 'x') },
}))
const { default: Settings } = await import('./screens/Settings')

describe('the export on a damaged record says what the unlock says', () => {
  beforeEach(() => { localStorage.setItem('konclave.locale', 'en') })
  afterEach(() => cleanup())
  for (const [code, key] of [['corrupt', 'vaults.openDamaged'], ['wrong-seat', 'vaults.openWrongSeat']] as const) {
    it(`${code} -> ${key}`, async () => {
      fail.code = code
      render(<MemoryRouter><I18nProvider><ToastProvider><Settings /></ToastProvider></I18nProvider></MemoryRouter>)
      fireEvent.click(await screen.findByRole('button', { name: en('export.open') }))
      fireEvent.change(screen.getByLabelText(en('export.currentLabel')), { target: { value: 'correct horse' } })
      await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: en('export.download') })) })
      expect(await screen.findByText(en(key))).toBeTruthy()
      expect(screen.queryByText(en('storage.err.corrupt'))).toBeNull()
    })
  }
})
void storageError
