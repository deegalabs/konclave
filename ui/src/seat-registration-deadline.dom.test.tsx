// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { en } from './i18n/en'

// #1233. The write that registers this device's seat had no deadline: a coordinator, or a network
// path, that accepted the request and never answered left the call pending, so no notice was raised
// and a press on "Try again" stayed busy. These run the real registration write (`postJsonResult`)
// against a fetch that never answers and ends only when its signal aborts, as a real fetch does.
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./signing', () => ({ decodeBundle: () => ({ keyPackage: {}, seat: 2 }) }))
vi.mock('./device-key', () => ({ devicePubHex: () => 'aa', deviceWriteKeyHex: () => 'bb', deviceCommsKey: () => ({ readUfvkAnswer: () => null }) }))
vi.mock('./vault-secret', () => ({ deriveReadKey: async () => new Uint8Array([1]) }))
// S would seal this device's local records through the real module; not what these tests are about.
vi.mock('./vault-local', async (orig) => ({ ...(await orig<typeof import('./vault-local')>()), vaultLocalUnlocked: () => {} }))
vi.mock('./wasm-pkg/konclave_wasm.js', () => ({
  seatCertificateFromBundle: () => '{"cert":1}', checkViewingKey: () => '', uaIsExactly: () => false, uaReceiver: () => '', vaultReceivers: () => '{}',
}))

const { unlockWith } = await import('./unlock')
const { registerThisDevice } = await import('./device-registration')
const { seatRefusal, noteSeatRegistered } = await import('./seat-registration')
const { setUnlockedShare, clearUnlockedShare } = await import('./session')
const { setCoordMode, DEVICE_REGISTRATION_TIMEOUT_MS, RECEIVERS_CHECK_TIMEOUT_MS } = await import('./helper')
const { adoptVaultReceivers } = await import('./vault-receivers')
const { SeatNotice } = await import('./SeatNotice')
const { I18nProvider } = await import('./i18n')

const V = 'cd'.repeat(32)
const share = { groupKey: new Uint8Array([3]) } as never
// A vault of the current creation: it holds S and records its quorum, so the registration writes the
// read key first, and every unlock and "Try again" then checks the vault's own address.
const p3 = { groupKey: new Uint8Array([3]), accessSecret: new Uint8Array(32).fill(7), threshold: 2, total: 2, cp: 3 } as never
const deps = (opened: unknown = share) => ({
  loadVault: vi.fn(async () => opened),
  setUnlockedShare,
  markVaultUnlocked: vi.fn(),
  unlockVault: vi.fn(),
  registerThisDevice,
  adoptVaultReceivers,
}) as never
const notice = () => render(<I18nProvider><main><h1>Vault</h1><SeatNotice vaultId={V} /></main></I18nProvider>)
const warning = () => document.querySelector('.banner-warn') as HTMLElement | null
const status = () => document.querySelector('p[role="status"]') as HTMLElement

// Never answers; rejects only when its signal aborts.
const stalled = (_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
  init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
})
const calls = (path: string) => (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(([u]) => String(u).includes(path)).length
const devicekeyCalls = () => (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(([u]) => String(u).endsWith('/api/vault/devicekey')).length

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  setCoordMode('custom', 'https://coordinator.invalid')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubGlobal('fetch', vi.fn(stalled))
})
afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks()
  noteSeatRegistered(V); clearUnlockedShare(V); localStorage.clear()
})

describe('a registration write the coordinator never answers ends at its deadline (#1233)', () => {
  it('after an unlock, the unreached notice and the retry button appear once the deadline passes', async () => {
    expect(await unlockWith(deps(), V, 'net', 'pass')).toEqual({ ok: true })
    await vi.advanceTimersByTimeAsync(DEVICE_REGISTRATION_TIMEOUT_MS - 1)
    expect(devicekeyCalls()).toBe(1)
    // Still waiting just before the deadline: nothing is said yet.
    expect(seatRefusal(V)).toBeNull()
    await vi.advanceTimersByTimeAsync(2)
    expect(seatRefusal(V)).toBe('registration.seatUnreached')
    notice()
    expect(warning()!.textContent).toContain(en['registration.seatUnreached'])
    expect(screen.getByRole('button', { name: en['registration.seatRetry'] })).toBeTruthy()
  })

  it('a press on "Try again" that hangs ends at the deadline and says it did not land', async () => {
    expect(await unlockWith(deps(), V, 'net', 'pass')).toEqual({ ok: true })
    await vi.advanceTimersByTimeAsync(DEVICE_REGISTRATION_TIMEOUT_MS + 1)
    notice()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['registration.seatRetry'] })); await vi.advanceTimersByTimeAsync(0) })
    // Busy while the write is out, and still busy just before the deadline.
    await act(async () => { await vi.advanceTimersByTimeAsync(DEVICE_REGISTRATION_TIMEOUT_MS - 1) })
    expect(screen.getByRole('button', { name: en['registration.seatRetrying'] })).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(2) })
    expect(devicekeyCalls()).toBe(2)
    expect(screen.queryByRole('button', { name: en['registration.seatRetrying'] })).toBeNull()
    expect(screen.getByRole('button', { name: en['registration.seatRetry'] })).toBeTruthy()
    expect(status().textContent).toBe(en['registration.seatRetryStill'])
  })

  it('on a vault of the current creation, the read-key write and the address check end too', async () => {
    expect(await unlockWith(deps(p3), V, 'net', 'pass')).toEqual({ ok: true })
    // The read key is written first, and ends at its own deadline before the seat's write is sent.
    await vi.advanceTimersByTimeAsync(DEVICE_REGISTRATION_TIMEOUT_MS + 1)
    expect(calls('/api/vault/readkey')).toBe(1)
    expect(devicekeyCalls()).toBe(1)
    expect(seatRefusal(V)).toBeNull()
    await vi.advanceTimersByTimeAsync(DEVICE_REGISTRATION_TIMEOUT_MS)
    expect(seatRefusal(V)).toBe('registration.seatUnreached')
    await vi.advanceTimersByTimeAsync(RECEIVERS_CHECK_TIMEOUT_MS)
    expect(calls('/api/vault/ufvk')).toBe(1)
    setUnlockedShare(V, p3)
    notice()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['registration.seatRetry'] })); await vi.advanceTimersByTimeAsync(0) })
    const whole = 2 * DEVICE_REGISTRATION_TIMEOUT_MS + RECEIVERS_CHECK_TIMEOUT_MS
    await act(async () => { await vi.advanceTimersByTimeAsync(whole - 1) })
    expect(screen.getByRole('button', { name: en['registration.seatRetrying'] })).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(2) })
    expect(calls('/api/vault/ufvk')).toBe(2)
    expect(screen.queryByRole('button', { name: en['registration.seatRetrying'] })).toBeNull()
    expect(status().textContent).toBe(en['registration.seatRetryStill'])
  })
})
