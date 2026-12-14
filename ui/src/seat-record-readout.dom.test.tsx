// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import { I18nProvider } from './i18n'
import { en as dictEn } from './i18n/en'

// A member whose seat does not sign reads their device's record (comms key, seat, write key) and the
// founders compare it with the coordinator's (docs/RECOVERY.md, procedure F step 2). The screen must
// show what THIS device registers, not a second derivation of it: both read `seatRecordOf`.
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./signing', () => ({ decodeBundle: () => ({ keyPackage: {}, seat: 2 }) }))
vi.mock('./device-key', () => ({ devicePubHex: () => 'c0'.repeat(32), deviceWriteKeyHex: () => 'e1'.repeat(32) }))
vi.mock('./vault-secret', () => ({ deriveReadKey: async () => new Uint8Array([1]), deriveLocalKey: async () => ({}) as CryptoKey }))
vi.mock('./wasm-pkg/konclave_wasm.js', () => ({ seatCertificateFromBundle: () => 'cert' }))
const sent = vi.hoisted(() => ({ device: vi.fn(async (..._a: unknown[]) => ({ ok: true })) }))
vi.mock('./helper', async (orig) => ({
  ...(await orig<typeof import('./helper')>()),
  registerReadKeyResult: async () => ({ ok: true }),
  registerDeviceKeyResult: sent.device,
}))

const VID = 'ab'.repeat(32)
const share = { groupKey: new Uint8Array([0xab]), cp: 2, threshold: 2 } as never
const en = (k: string) => dictEn[k] ?? k

describe('Settings reads out this device\'s seat record', () => {
  beforeEach(() => { localStorage.setItem('konclave.locale', 'en'); sent.device.mockClear() })
  afterEach(async () => { cleanup(); (await import('./session')).clearUnlockedShare(VID) })

  it('shows the three values the registration sends, from the unlocked share', async () => {
    const { setUnlockedShare } = await import('./session')
    const { SeatRecord } = await import('./screens/SeatRecord')
    const { registerThisDevice } = await import('./device-registration')
    setUnlockedShare(VID, share)
    render(<I18nProvider><SeatRecord vaultId={VID} /></I18nProvider>)
    await screen.findByText('c0'.repeat(32))
    // Each value in its own row: swapping two rows' values must fail, not only a missing value.
    const row = (k: string) => screen.getByText(en(k)).closest('.set-row') as HTMLElement
    expect(within(row('seatRecord.comms')).getByText('c0'.repeat(32))).toBeTruthy()
    expect(within(row('seatRecord.write')).getByText('e1'.repeat(32))).toBeTruthy()
    expect(within(row('seatRecord.seat')).getByText('2')).toBeTruthy()
    // It names where the seat number comes from.
    expect(screen.getByText(en('seatRecord.seatFrom'))).toBeTruthy()
    await registerThisDevice(VID, share)
    const [, comms, write] = sent.device.mock.calls[0] as [string, string, { seat: number; pub: string }]
    expect([comms, write.seat, write.pub]).toEqual(['c0'.repeat(32), 2, 'e1'.repeat(32)])
  })

  it('shows no values for a vault whose share is not unlocked here, and says how to get them', async () => {
    const { SeatRecord } = await import('./screens/SeatRecord')
    // A passkey unlock: S is in the session, the share is not. The books open, the seat does not.
    ;(await import('./session')).setReadSecret(VID, new Uint8Array(32))
    render(<I18nProvider><SeatRecord vaultId={VID} /></I18nProvider>)
    expect(screen.getByText(en('seatRecord.locked'))).toBeTruthy()
    expect(screen.queryByText('c0'.repeat(32))).toBeNull()
  })
})
