// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { en } from './i18n/en'

// #588. A registration that did not land, after an unlock or an import, used to leave only a console
// line when the coordinator did not answer: the member could not vote and nothing said so. These
// drive the three causes through the unlock the import runs (`importAndUnlock` -> `unlockOnDevice`
// -> `unlockWith`, the real `registerThisDevice` behind it), check each reaches the screen with its
// own words, that "Try again" runs one registration per press and clears the notice when it lands,
// and that the unlock still does not wait on the network.
type Answer = { ok: boolean } | { failure: { status: number; error?: string } | null }
const helper = vi.hoisted(() => ({ calls: 0, next: [] as Array<Promise<unknown> | unknown> }))
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./signing', () => ({ decodeBundle: () => ({ keyPackage: {}, seat: 2 }) }))
vi.mock('./device-key', () => ({ devicePubHex: () => 'aa', deviceWriteKeyHex: () => 'bb' }))
vi.mock('./vault-secret', () => ({ deriveReadKey: async () => new Uint8Array([1]) }))
vi.mock('./wasm-pkg/konclave_wasm.js', () => ({ seatCertificateFromBundle: () => 'cert' }))
vi.mock('./helper', async (orig) => ({
  ...(await orig<typeof import('./helper')>()),
  registerReadKeyResult: async () => ({ ok: true }),
  registerDeviceKeyResult: async () => { helper.calls++; return helper.next.shift() },
}))

const { unlockWith } = await import('./unlock')
const { registerThisDevice } = await import('./device-registration')
const { seatRefusal, noteSeatRegistered } = await import('./seat-registration')
const { setUnlockedShare, clearUnlockedShare } = await import('./session')
const { SeatNotice } = await import('./SeatNotice')
const { I18nProvider } = await import('./i18n')
const notice = () => render(<I18nProvider><SeatNotice vaultId={V} /></I18nProvider>)

const V = 'cd'.repeat(32)
const share = { groupKey: new Uint8Array([3]) } as never
const deps = (register = registerThisDevice) => ({
  loadVault: vi.fn(async () => share),
  setUnlockedShare,
  markVaultUnlocked: vi.fn(),
  unlockVault: vi.fn(),
  registerThisDevice: register,
  adoptVaultReceivers: vi.fn(async () => {}),
}) as never
const settle = () => new Promise((r) => setTimeout(r, 0))
const unlock = async (answer: Answer) => {
  helper.next = [answer]
  expect(await unlockWith(deps(), V, 'net', 'pass')).toEqual({ ok: true })
  await settle()
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); noteSeatRegistered(V); clearUnlockedShare(V); helper.calls = 0; helper.next = [] })

describe('a registration that did not land after an unlock is shown, with a way to try again', () => {
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {})

  it.each([
    ['no answer', { failure: null }, 'registration.seatUnreached'],
    ['a 401', { failure: { status: 401, error: 'read key required' } }, 'registration.seatUnauthorized'],
    ['a seat held by another device', { failure: { status: 409, error: 'seat 2 is already claimed by another device' } }, 'registration.seatTaken'],
  ] as const)('%s gets its own notice', async (_name, answer, key) => {
    quiet()
    await unlock(answer)
    expect(seatRefusal(V)).toBe(key)
    notice()
    expect(screen.getByRole('alert').textContent).toContain(en[key])
    expect(screen.getByRole('button', { name: en['registration.seatRetry'] })).toBeTruthy()
  })

  it('a retry that lands clears the notice, one registration per press', async () => {
    quiet()
    await unlock({ failure: null })
    notice()
    const before = helper.calls
    let land!: (v: unknown) => void
    helper.next = [new Promise((r) => { land = r })]
    fireEvent.click(screen.getByRole('button', { name: en['registration.seatRetry'] }))
    const busy = await screen.findByRole('button', { name: en['registration.seatRetrying'] }) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    fireEvent.click(busy)
    await act(async () => { land({ ok: true }); await settle() })
    expect(helper.calls - before).toBe(1)
    expect(seatRefusal(V)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a retry that does not land keeps the notice and the button', async () => {
    quiet()
    await unlock({ failure: null })
    notice()
    helper.next = [{ failure: null }]
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['registration.seatRetry'] })); await settle() })
    expect(seatRefusal(V)).toBe('registration.seatUnreached')
    expect(screen.getByRole('button', { name: en['registration.seatRetry'] })).toBeTruthy()
  })

  it('without the share in this session, the retry asks for the passphrase instead', async () => {
    quiet()
    await unlock({ failure: null })
    clearUnlockedShare(V)
    notice()
    const before = helper.calls
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['registration.seatRetry'] })); await settle() })
    expect(helper.calls).toBe(before)
    expect(screen.getByRole('alert').textContent).toContain(en['registration.seatRetryLocked'])
  })

  it('the unlock resolves before the registration does', async () => {
    let land!: (v: unknown) => void
    helper.next = [new Promise((r) => { land = r })]
    expect(await unlockWith(deps(), V, 'net', 'pass')).toEqual({ ok: true })
    expect(seatRefusal(V)).toBeNull()
    quiet()
    await act(async () => { land({ failure: null }); await settle() })
    expect(seatRefusal(V)).toBe('registration.seatUnreached')
  })
})
