// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { ToastProvider } from './toast'
import { en as dict } from './i18n/en'
import { interpolate } from './i18n'
import type { BackupCheck } from './backup-check'
const en = (k: string, v?: Record<string, string | number>): string => {
  const s = dict[k]
  if (s === undefined) throw new Error(`no en sentence for ${k}`)
  return interpolate(s, v)
}

// "Check a backup" in Settings (#584 PR 2). The check itself is tested in backup-check.test.ts
// against the fixture the offline script reads; here it is a fake, and the test reads what a member
// sees: the sentences for each answer, where focus lands, and whether the date of a good check is
// recorded on this device.
const answer = vi.hoisted(() => ({ value: undefined as unknown, secured: true }))
const checkBackup = vi.hoisted(() => vi.fn(async () => answer.value))
vi.mock('./backup-check', async (orig) => ({ ...(await orig<typeof import('./backup-check')>()), checkBackup }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  health: async () => true,
  getVault: async () => ({ id: 'v', name: 'Treasury', threshold: 2, total: 3, member_list: [] }),
  getSelectedVault: () => 'v',
}))
vi.mock('./storage', async (orig) => ({
  ...(await orig<typeof import('./storage')>()),
  listVaults: async () => [{ id: 'v', name: 'Treasury', governance: 'quorum', myName: 'Ana', groupKey: 'ab'.repeat(32), roster: ['Ana', 'Bia', 'Caio'], secured: answer.secured }],
}))
const { default: Settings } = await import('./screens/Settings')
const { vaultLocalForgotten } = await import('./vault-local')

const good: Extract<BackupCheck, { opens: true }> = {
  opens: true, version: 2, vaultId: 'v', thisVault: true, onThisDevice: true, seat: 3, threshold: 2, total: 3, members: 3,
  viewingKey: true, scanFloor: 3459814, readSecret: true, oldDerivation: false, share: 'same', problems: [],
}
const DATE_KEY = 'konclave.backupCheckedAt.v'

async function check(value: BackupCheck) {
  answer.value = value
  render(<MemoryRouter><I18nProvider><ToastProvider><Settings /></ToastProvider></I18nProvider></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: en('bcheck.open') }))
  const dialog = screen.getByRole('dialog')
  const run = within(dialog).getByRole('button', { name: en('bcheck.run') }) as HTMLButtonElement
  expect(run.disabled).toBe(true)
  const file = new File(['{"version":2}'], 'treasury.konclave.json', { type: 'application/json' })
  fireEvent.change(within(dialog).getByLabelText(en('bcheck.file')), { target: { files: [file] } })
  fireEvent.change(within(dialog).getByLabelText(en('bcheck.passLabel')), { target: { value: 'an older passphrase' } })
  expect(run.disabled).toBe(false)
  await act(async () => { fireEvent.click(run) })
  return within(dialog).findByRole('region', { name: en('bcheck.answer') })
}

describe('Check a backup, in Settings (#584)', () => {
  beforeEach(() => { answer.secured = true; localStorage.clear(); localStorage.setItem('konclave.locale', 'en'); checkBackup.mockClear() })
  afterEach(() => cleanup())

  it('a good backup: every sentence, focus on the answer, and the date recorded here', async () => {
    const out = await check(good)
    expect(checkBackup).toHaveBeenCalledWith('{"version":2}', 'an older passphrase', 'v')
    for (const s of [en('bcheck.opens'), en('bcheck.thisVault'), en('bcheck.seat', { seat: 3, total: 3, threshold: 2 }),
      en('bcheck.carries'), en('bcheck.shareSame'), en('bcheck.good'), en('bcheck.dated')]) expect(within(out).getByText(s)).toBeTruthy()
    expect(document.activeElement).toBe(out)
    expect(out.getAttribute('aria-describedby')).toBe('bc-answer-list')
    expect(document.getElementById('bc-answer-list')!.textContent).toContain(en('bcheck.good'))
    expect(Number(localStorage.getItem(DATE_KEY))).toBeGreaterThan(0)
  })

  // #1358: a write that finishes after the vault was removed must not bring it back. The check waits
  // on the file and the passphrase's key derivation, and a removal in another tab can land meanwhile.
  it('a good backup checked while the vault is removed records no date for it', async () => {
    checkBackup.mockImplementationOnce(async () => { vaultLocalForgotten('v'); return good })
    const out = await check(good)
    expect(localStorage.getItem(DATE_KEY)).toBeNull()
    expect(within(out).getByText(en('bcheck.notDated'))).toBeTruthy()
    expect(within(out).queryByText(en('bcheck.dated'))).toBeNull()
  })

  it('a good backup whose date the browser refuses to store says the date was not kept', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation((k) => {
      if (k === DATE_KEY) throw new Error('QuotaExceededError')
    })
    try {
      const out = await check(good)
      expect(within(out).getByText(en('bcheck.good'))).toBeTruthy()
      expect(within(out).getByText(en('bcheck.notDated'))).toBeTruthy()
      expect(within(out).queryByText(en('bcheck.dated'))).toBeNull()
    } finally { setItem.mockRestore() }
  })

  it('a wrong passphrase: the import’s own sentence, and no date', async () => {
    const out = await check({ opens: false, refusal: 'wrong-passphrase' })
    expect(within(out).getByText(en('storage.err.wrongPassphrase'))).toBeTruthy()
    expect(localStorage.getItem(DATE_KEY)).toBeNull()
  })

  it('not unlocked: says what the file is and asks to unlock to compare, and no date', async () => {
    const out = await check({ ...good, share: 'not-unlocked' })
    expect(within(out).getByText(en('bcheck.thisVault'))).toBeTruthy()
    expect(within(out).getByText(en('bcheck.shareNotUnlocked'))).toBeTruthy()
    expect(within(out).queryByText(en('bcheck.good'))).toBeNull()
    expect(localStorage.getItem(DATE_KEY)).toBeNull()
  })

  it('missing the viewing key, sealed at the old count, with a problem: each says so and asks for a new backup', async () => {
    const out = await check({ ...good, viewingKey: false, scanFloor: undefined, oldDerivation: true, problems: ['roster-count'] })
    for (const s of [en('bcheck.noViewingKey'), en('bcheck.noScanFloor'), en('bcheck.oldDerivation'),
      en('bcheck.problem.roster-count'), en('bcheck.makeNew')]) expect(within(out).getByText(s)).toBeTruthy()
    expect(within(out).queryByText(en('bcheck.good'))).toBeNull()
    expect(localStorage.getItem(DATE_KEY)).toBeNull()
  })

  it('another vault, not on this device: says so, compares nothing, and records nothing for either vault', async () => {
    const out = await check({ ...good, vaultId: 'w', thisVault: false, onThisDevice: false, share: 'not-on-device', readSecret: false })
    expect(within(out).getByText(en('bcheck.notOnDevice'))).toBeTruthy()
    expect(within(out).queryByText(en('bcheck.noReadSecret'))).toBeNull()
    expect(within(out).queryByText(en('bcheck.shareSame'))).toBeNull()
    expect(localStorage.getItem(DATE_KEY)).toBeNull()
    expect(localStorage.getItem('konclave.backupCheckedAt.w')).toBeNull()
  })

  it('a different share is said plainly', async () => {
    const out = await check({ ...good, share: 'different' })
    expect(within(out).getByText(en('bcheck.shareDifferent'))).toBeTruthy()
    expect(localStorage.getItem(DATE_KEY)).toBeNull()
  })

  it('the verdict is the first sentence, and the answer is read with its name', async () => {
    const out = await check({ ...good, viewingKey: false })
    expect(within(out).getAllByRole('listitem')[0]!.textContent).toBe(en('bcheck.makeNew'))
    expect(out.getAttribute('aria-describedby')).toBe('bc-answer-list')
  })

  it("another vault's incomplete file is never told to be replaced by this vault's backup", async () => {
    const out = await check({ ...good, vaultId: 'w', thisVault: false, onThisDevice: true, share: 'not-unlocked', viewingKey: false })
    expect(within(out).getByText(en('bcheck.otherVault'))).toBeTruthy()
    expect(within(out).queryByText(en('bcheck.makeNew'))).toBeNull()
    expect(localStorage.getItem(DATE_KEY)).toBeNull()
  })

  it('a file that cannot restore the vault never also says it carries what a restore needs', async () => {
    const out = await check({ ...good, problems: ['unfinished'] })
    expect(within(out).getByText(en('bcheck.problem.unfinished'))).toBeTruthy()
    expect(within(out).queryByText(en('bcheck.carries'))).toBeNull()
  })

  it("a Private vault's backup without its read secret does not pass", async () => {
    const out = await check({ ...good, readSecret: false })
    expect(within(out).getByText(en('bcheck.noReadSecret'))).toBeTruthy()
    expect(within(out).queryByText(en('bcheck.good'))).toBeNull()
    expect(localStorage.getItem(DATE_KEY)).toBeNull()
  })

  // An Open vault's export carries neither the viewing key nor the scan floor (RECOVERY.md), so a new
  // one made with Export could never pass either: it is told what the file restores, not to remake it.
  it("an Open vault's backup restores the seat, not the vault, and is not told to make a new one", async () => {
    answer.secured = false
    const out = await check({ ...good, viewingKey: false, scanFloor: undefined, readSecret: false })
    expect(within(out).getAllByRole('listitem')[0]!.textContent).toBe(en('bcheck.seatOnly'))
    expect(within(out).queryByText(en('bcheck.makeNew'))).toBeNull()
    expect(within(out).queryByText(en('bcheck.good'))).toBeNull()
    expect(localStorage.getItem(DATE_KEY)).toBeNull()
  })

  it("an Open vault's backup that is short for another reason is still told to make a new one", async () => {
    answer.secured = false
    const out = await check({ ...good, viewingKey: false, scanFloor: undefined, readSecret: false, oldDerivation: true })
    expect(within(out).getAllByRole('listitem')[0]!.textContent).toBe(en('bcheck.makeNew'))
  })

  it("an Open vault's backup that carries the viewing key passes without a read secret, and does not mention it", async () => {
    answer.secured = false
    const out = await check({ ...good, readSecret: false })
    expect(within(out).getAllByRole('listitem')[0]!.textContent).toBe(en('bcheck.good'))
    expect(within(out).queryByText(en('bcheck.noReadSecret'))).toBeNull()
    expect(Number(localStorage.getItem(DATE_KEY))).toBeGreaterThan(0)
  })

  it('every problem code and every verdict has its sentence, in both languages', async () => {
    const { PROBLEM_KEY, VERDICT_KEY } = await import('./backup-checked')
    const { ptBR } = await import('./i18n/pt-BR')
    for (const k of [...Object.values(PROBLEM_KEY), ...Object.values(VERDICT_KEY)]) {
      expect(dict[k], k).toBeTypeOf('string')
      expect(ptBR[k], k).toBeTypeOf('string')
    }
  })

  it('every problem code #1285 returns has its own sentence', async () => {
    const codes = ['viewing-key-not-this-vault', 'viewing-key-unchecked', 'scan-floor-above-creation', 'scan-floor-unchecked', 'people-left-out'] as const
    const out = await check({ ...good, problems: [...codes] })
    for (const c of codes) expect(within(out).getByText(en(`bcheck.problem.${c}`))).toBeTruthy()
    expect(within(out).getAllByRole('listitem')[0]!.textContent).toBe(en('bcheck.makeNew'))
  })

  it('says it is checking in a status line, and empties it when the answer comes', async () => {
    let release: (v: unknown) => void = () => {}
    checkBackup.mockImplementationOnce(() => new Promise((r) => { release = r }))
    render(<MemoryRouter><I18nProvider><ToastProvider><Settings /></ToastProvider></I18nProvider></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button', { name: en('bcheck.open') }))
    const dialog = screen.getByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText(en('bcheck.file')), { target: { files: [new File(['{}'], 'b.konclave.json')] } })
    fireEvent.change(within(dialog).getByLabelText(en('bcheck.passLabel')), { target: { value: 'p' } })
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: en('bcheck.run') })) })
    expect(within(dialog).getByRole('status').textContent).toBe(en('bcheck.busy'))
    await act(async () => { release(good) })
    expect(within(dialog).getByRole('status').textContent).toBe('')
  })

  it('a second check moves focus to the new answer, once', async () => {
    const out = await check({ opens: false, refusal: 'wrong-passphrase' })
    const dialog = screen.getByRole('dialog')
    answer.value = good
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: en('bcheck.run') })) })
    const again = await within(dialog).findByRole('region', { name: en('bcheck.answer') })
    expect(again).not.toBe(out)
    expect(document.activeElement).toBe(again)
    expect(within(again).getByText(en('bcheck.good'))).toBeTruthy()
  })

  it('Tab from the answer comes back to the first control, inside the dialog', async () => {
    const out = await check(good)
    const dialog = screen.getByRole('dialog')
    expect(document.activeElement).toBe(out)
    fireEvent.keyDown(out, { key: 'Tab' })
    expect(document.activeElement).toBe(within(dialog).getByLabelText(en('bcheck.file')))
  })

  it('the passphrase is not kept after a check, except when it is the one to retype', async () => {
    await check(good)
    expect((within(screen.getByRole('dialog')).getByLabelText(en('bcheck.passLabel')) as HTMLInputElement).value).toBe('')
    cleanup()
    await check({ opens: false, refusal: 'wrong-passphrase' })
    const field = within(screen.getByRole('dialog')).getByLabelText(en('bcheck.passLabel')) as HTMLInputElement
    expect(field.value).toBe('an older passphrase')
    expect(field.getAttribute('aria-invalid')).toBe('true')
  })
})
