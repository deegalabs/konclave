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
const adopt = vi.hoisted(() => ({ calls: 0, fail: false, verdict: { state: 'verified' } as { state: string } }))
vi.mock('./vault-receivers', () => ({ adoptVaultReceivers: async () => { adopt.calls++; if (adopt.fail) throw new Error('boom'); return adopt.verdict } }))
// The record this device keeps for the vault, as a retry reads it once the address check is done (#1236).
const store = vi.hoisted(() => ({ recs: [] as unknown[] }))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => store.recs }))
vi.mock('./helper', async (orig) => ({
  ...(await orig<typeof import('./helper')>()),
  registerReadKeyResult: async () => ({ ok: true }),
  registerDeviceKeyResult: async () => { helper.calls++; return helper.next.shift() },
}))

const { unlockWith } = await import('./unlock')
const { registerThisDevice } = await import('./device-registration')
const { seatRefusal, noteSeatRegistered, noteSeatRefused, noteSeatUnreached } = await import('./seat-registration')
const { setUnlockedShare, clearUnlockedShare } = await import('./session')
const { SeatNotice } = await import('./SeatNotice')
const { SEAT_REASON_ID } = await import('./conclude-registration')
const { I18nProvider } = await import('./i18n')
const notice = (props: { vaultId?: string | null; quiet?: boolean } = {}) =>
  render(<I18nProvider><main><h1>Vault</h1><input aria-label="elsewhere" /><SeatNotice vaultId={props.vaultId === undefined ? V : props.vaultId} quiet={props.quiet} /></main></I18nProvider>)
const warning = () => document.querySelector('.banner-warn') as HTMLElement | null
const status = () => document.querySelector('p[role="status"]') as HTMLElement
const retryButton = () => screen.getByRole('button', { name: en['registration.seatRetry'] })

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

afterEach(() => { cleanup(); vi.restoreAllMocks(); noteSeatRegistered(V); clearUnlockedShare(V); helper.calls = 0; helper.next = []; adopt.calls = 0; adopt.fail = false; adopt.verdict = { state: 'verified' }; store.recs = [] })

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
    expect(warning()!.textContent).toContain(en[key])
    // A server that did not answer is not urgent: announced politely. A refusal interrupts.
    expect(warning()!.getAttribute('role')).toBe(key === 'registration.seatUnreached' ? 'status' : 'alert')
    // The button is outside the live region, so pressing it does not re-read the warning, and it
    // is described by the warning's text.
    expect(warning()!.contains(retryButton())).toBe(false)
    expect(retryButton().getAttribute('aria-describedby')).toBe(warning()!.id)
    // A click on the notice belongs to it, not to the vault card it may sit in.
    expect(warning()!.closest('[data-notice]')).toBeTruthy()
  })

  it('a retry that lands clears the notice, one registration per press', async () => {
    quiet()
    await unlock({ failure: null })
    notice()
    const before = helper.calls
    let land!: (v: unknown) => void
    helper.next = [new Promise((r) => { land = r })]
    retryButton().focus()
    fireEvent.click(retryButton())
    const busy = await screen.findByRole('button', { name: en['registration.seatRetrying'] }) as HTMLButtonElement
    // Not `disabled`: a disabled button drops the focus it holds to the page.
    expect(busy.disabled).toBe(false)
    expect(busy.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(busy)
    fireEvent.click(busy)
    await act(async () => { land({ ok: true }); await settle() })
    expect(helper.calls - before).toBe(1)
    expect(seatRefusal(V)).toBeNull()
    expect(warning()).toBeNull()
    // The outcome is said in a status line that stayed mounted, and focus goes to the heading
    // rather than falling to the page when the button goes away.
    expect(status().textContent).toBe(en['registration.seatRetryDone'])
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Vault' }))
  })

  it('a retry that does not land keeps the notice and the button', async () => {
    quiet()
    await unlock({ failure: null })
    notice()
    helper.next = [{ failure: null }]
    const before = helper.calls
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['registration.seatRetry'] })); await settle() })
    await act(async () => { await settle(); await settle() })
    // One press, one registration: a failed retry does not run again by itself.
    expect(helper.calls - before).toBe(1)
    expect(seatRefusal(V)).toBe('registration.seatUnreached')
    expect(retryButton()).toBeTruthy()
    expect(status().textContent).toBe(en['registration.seatRetryStill'])
  })

  it('without the share in this session, the retry asks for the passphrase instead', async () => {
    quiet()
    await unlock({ failure: null })
    clearUnlockedShare(V)
    notice()
    const before = helper.calls
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en['registration.seatRetry'] })); await settle() })
    expect(helper.calls).toBe(before)
    expect(status().textContent).toBe(en['registration.seatRetryLocked'])
    // Once the share is back in the session, the same button registers: the locked answer is not
    // kept past the press that got it.
    setUnlockedShare(V, share)
    helper.next = [{ ok: true }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(helper.calls).toBe(before + 1)
    expect(seatRefusal(V)).toBeNull()
  })

  it('a retry that lands on a protocol-3 vault also checks its address, as the unlock does', async () => {
    quiet()
    const share3 = { cp: 3, groupKey: new Uint8Array([3]) } as never
    helper.next = [{ failure: null }]
    const d = deps() as unknown as { loadVault: () => Promise<unknown> }
    d.loadVault = vi.fn(async () => share3)
    await unlockWith(d as never, V, 'net', 'pass')
    await settle()
    expect(seatRefusal(V)).toBe('registration.seatUnreached')
    notice()
    helper.next = [{ ok: true }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(seatRefusal(V)).toBeNull()
    expect(adopt.calls).toBe(1)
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

describe('what a press on "Try again" leads to, read from its own answer (#588 round 2)', () => {
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {})
  const share3 = { cp: 3, groupKey: new Uint8Array([3]) } as never
  const unlock3 = async () => {
    helper.next = [{ failure: null }]
    const d = deps() as unknown as { loadVault: () => Promise<unknown> }
    d.loadVault = vi.fn(async () => share3)
    await unlockWith(d as never, V, 'net', 'pass')
    await settle()
  }

  it('a refusal that carries the coordinator\'s code is said as a refusal, never as registered', async () => {
    quiet()
    await unlock3()
    notice()
    retryButton().focus()
    helper.next = [{ failure: { status: 409, code: 'seat-not-pinned' } }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    // The shell words the code (Layout, seatCodeKey); the notice only says the press did not land.
    expect(status().textContent).toBe(en['registration.seatRetryNotYet'])
    expect(status().className).toBe('hint warn')
    // The button went with the warning: focus lands on the line that says why, not on the page.
    expect(document.activeElement).toBe(status())
  })

  it('the status line is the same node before and after a retry that lands', async () => {
    quiet()
    await unlock3()
    notice()
    const before = status()
    let land!: (v: unknown) => void
    helper.next = [new Promise((r) => { land = r })]
    fireEvent.click(retryButton())
    await act(async () => { land({ ok: true }); await settle(); await settle() })
    expect(seatRefusal(V)).toBeNull()
    expect(status()).toBe(before)
    expect(status().textContent).toBe(en['registration.seatRetryDone'])
  })

  it('a member who moved focus away during the retry keeps it there', async () => {
    quiet()
    await unlock({ failure: null })
    notice()
    let land!: (v: unknown) => void
    helper.next = [new Promise((r) => { land = r })]
    retryButton().focus()
    fireEvent.click(retryButton())
    const away = screen.getByLabelText('elsewhere')
    away.focus()
    await act(async () => { land({ ok: true }); await settle() })
    expect(status().textContent).toBe(en['registration.seatRetryDone'])
    expect(document.activeElement).toBe(away)
  })

  it('what was said about one vault is not shown on another', async () => {
    quiet()
    await unlock({ failure: null })
    clearUnlockedShare(V)
    const r = notice()
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(status().textContent).toBe(en['registration.seatRetryLocked'])
    const W = 'ef'.repeat(32)
    r.rerender(<I18nProvider><main><h1>Vault</h1><input aria-label="elsewhere" /><SeatNotice vaultId={W} quiet={undefined} /></main></I18nProvider>)
    expect(document.querySelector('p[role="status"]')).toBeNull()
  })

  it('in a list the warning is not a live region, and a refusal after a press is said in the status line', async () => {
    quiet()
    await unlock({ failure: null })
    notice({ quiet: true })
    expect(warning()!.hasAttribute('role')).toBe(false)
    helper.next = [{ failure: { status: 401, error: 'read key required' } }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(seatRefusal(V)).toBe('registration.seatUnauthorized')
    expect(status().textContent).toBe(en['registration.seatUnauthorized'])
  })

  it('a warning that comes back later drops the last press\'s outcome', async () => {
    quiet()
    await unlock({ failure: null })
    notice()
    helper.next = [{ ok: true }]
    await act(async () => { fireEvent.click(retryButton()); await settle(); await settle() })
    expect(status().textContent).toBe(en['registration.seatRetryDone'])
    act(() => noteSeatUnreached(V))
    expect(warning()).not.toBeNull()
    expect(status().textContent).toBe('')
  })

  it('a cause that changes without a press drops the last press\'s outcome, in a list too', async () => {
    quiet()
    await unlock({ failure: null })
    notice({ quiet: true })
    helper.next = [{ failure: null }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(status().textContent).toBe(en['registration.seatRetryStill'])
    act(() => noteSeatRefused(V, 'registration.seatUnauthorized'))
    expect(warning()!.textContent).toContain(en['registration.seatUnauthorized'])
    expect(status().textContent).toBe('')
  })

  it('a press that landed on one vault says nothing on the next', async () => {
    quiet()
    await unlock({ failure: null })
    const r = notice()
    helper.next = [{ ok: true }]
    await act(async () => { fireEvent.click(retryButton()); await settle(); await settle() })
    expect(status().textContent).toBe(en['registration.seatRetryDone'])
    r.rerender(<I18nProvider><main><h1>Vault</h1><input aria-label="elsewhere" /><SeatNotice vaultId={'ef'.repeat(32)} quiet={undefined} /></main></I18nProvider>)
    expect(document.querySelector('p[role="status"]')).toBeNull()
  })

  it('a seat registered without a press drops the last press\'s outcome, in a list too', async () => {
    quiet()
    await unlock3()
    notice({ quiet: true })
    helper.next = [{ failure: { status: 409, code: 'seat_needs_proof' } }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(status().textContent).toBe(en['registration.seatNeedsProof'])
    act(() => noteSeatRegistered(V))
    // Nothing is stored and nothing is said: the notice goes, and no stale refusal is left behind.
    expect(document.querySelector('p[role="status"]')).toBeNull()
  })

  it('on a vault screen a coded refusal hands focus to the shell\'s reason, not to this line', async () => {
    quiet()
    await unlock3()
    const r = notice()
    retryButton().focus()
    helper.next = [{ failure: { status: 409, code: 'seat_needs_proof' } }]
    // The shell's alert appears with the code (Layout, data-seat-reason); stand it in beside the notice.
    const reason = document.createElement('p')
    reason.tabIndex = -1
    reason.setAttribute('data-seat-reason', '')
    r.container.prepend(reason)
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(document.activeElement).toBe(reason)
  })

  it('a warning that goes mid-press keeps the focused button until the press is said', async () => {
    quiet()
    await unlock3()
    notice()
    const button = retryButton()
    button.focus()
    helper.next = [{ failure: { status: 409, code: 'seat_needs_proof' } }]
    let done!: Promise<unknown>
    act(() => { fireEvent.click(button); done = settle() })
    // The coded refusal lands before the press ends: the banner goes, the button must not.
    act(() => noteSeatRefused(V, 'registration.seatRefused', 'seat_needs_proof'))
    expect(button.isConnected).toBe(true)
    // With no warning left there is nothing to describe it.
    expect(button.hasAttribute('aria-describedby')).toBe(false)
    expect(document.activeElement).toBe(button)
    await act(async () => { await done; await settle() })
    expect(document.activeElement).not.toBe(document.body)
  })

  it('a warning that changes cause is a new node, so a reader hears the new one', async () => {
    quiet()
    await unlock({ failure: null })
    notice()
    const first = warning()
    act(() => noteSeatRefused(V, 'registration.seatTaken'))
    expect(warning()!.textContent).toContain(en['registration.seatTaken'])
    expect(warning()).not.toBe(first)
  })

  it('in a list a coded refusal after a press says the code\'s own sentence', async () => {
    quiet()
    await unlock3()
    notice({ quiet: true })
    helper.next = [{ failure: { status: 409, code: 'seat_needs_proof' } }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(status().textContent).toBe(en['registration.seatNeedsProof'])
  })

  it('on a vault screen a refusal that stays the same after a press is still said', async () => {
    quiet()
    await unlock({ failure: { status: 401, error: 'read key required' } })
    notice()
    expect(seatRefusal(V)).toBe('registration.seatUnauthorized')
    helper.next = [{ failure: { status: 401, error: 'read key required' } }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(status().textContent).toBe(en['registration.seatRetryNotYet'])
  })

  it('an address check that throws during a retry is logged, the press ends, and it is not called done (#1236)', async () => {
    const log = quiet()
    await unlock3()
    notice()
    adopt.fail = true
    store.recs = [{ id: V, cp: 3 }]
    helper.next = [{ ok: true }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(status().textContent).toBe(en['registration.seatRetryUnchecked'])
    expect(retryButton()).toBeTruthy()
    expect(log.mock.calls.some((c) => String(c[0]).includes('could not check its address'))).toBe(true)
  })
})

describe('"Try again" says what this device can do after the press (#1236)', () => {
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {})
  const noButton = () => screen.queryByRole('button', { name: en['registration.seatRetry'] })
  const share3 = { cp: 3, groupKey: new Uint8Array([3]) } as never
  const unlock3 = async () => {
    helper.next = [{ failure: null }]
    const d = deps() as unknown as { loadVault: () => Promise<unknown> }
    d.loadVault = vi.fn(async () => share3)
    await unlockWith(d as never, V, 'net', 'pass')
    await settle()
  }

  it.each([
    ['vault_unreadable', 'registration.vaultUnreadable'],
    ['vault_closed', 'registration.vaultClosed'],
  ] as const)('a refusal coded %s, which may pass, offers the retry on a vault screen and in a list', (code, key) => {
    noteSeatRefused(V, 'registration.seatRefused', code)
    notice()
    expect(retryButton()).toBeTruthy()
    cleanup()
    notice({ quiet: true })
    expect(retryButton()).toBeTruthy()
    // The list has no shell to word the code, so the notice says it.
    expect(warning()!.textContent).toContain(en[key])
  })

  it.each(['seat_bound', 'pin_package_differs', 'address_mismatch'])('a refusal coded %s, which a retry cannot fix, offers none', (code) => {
    noteSeatRefused(V, 'registration.seatRefused', code)
    notice()
    expect(noButton()).toBeNull()
    cleanup()
    notice({ quiet: true })
    expect(noButton()).toBeNull()
  })

  it('a retry that lands with no answer from the address check, on a vault whose address is not verified, is not called done', async () => {
    quiet()
    await unlock3()
    notice()
    adopt.verdict = { state: 'unavailable' }
    store.recs = [{ id: V, cp: 3 }]
    helper.next = [{ ok: true }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(seatRefusal(V)).toBeNull()
    expect(status().textContent).not.toBe(en['registration.seatRetryDone'])
    expect(status().textContent).toBe(en['registration.seatRetryUnchecked'])
    expect(retryButton()).toBeTruthy()
    // A second press whose check answers is done, and the button goes.
    adopt.verdict = { state: 'verified' }
    store.recs = [{ id: V, cp: 3, receiversState: 'verified' }]
    helper.next = [{ ok: true }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(status().textContent).toBe(en['registration.seatRetryDone'])
    expect(noButton()).toBeNull()
  })

  it('a check with no answer on a vault whose address this device already verified is still done', async () => {
    quiet()
    await unlock3()
    notice()
    adopt.verdict = { state: 'unavailable' }
    store.recs = [{ id: V, cp: 3, receiversState: 'verified' }]
    helper.next = [{ ok: true }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(status().textContent).toBe(en['registration.seatRetryDone'])
    expect(noButton()).toBeNull()
  })

  it('a check that refuses the address says so, with no retry', async () => {
    quiet()
    await unlock3()
    notice()
    adopt.verdict = { state: 'refused' }
    store.recs = [{ id: V, cp: 3, receiversState: 'refused' }]
    helper.next = [{ ok: true }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    // The sentence for this place: the address does not match, and the repair is in Settings.
    expect(status().textContent).toBe(en['registration.seatRetryAddressRefused']!.replace(/\*\*/g, ''))
    expect(noButton()).toBeNull()
    // The line just said it: focus goes to the heading, so it is not read a second time.
    expect(document.activeElement?.tagName).toBe('H1')
  })

  const pressRefused = async (focus: () => void) => {
    quiet()
    await unlock3()
    notice()
    adopt.verdict = { state: 'refused' }
    store.recs = [{ id: V, cp: 3, receiversState: 'refused' }]
    helper.next = [{ ok: true }]
    focus()
    await act(async () => { fireEvent.click(retryButton()); await settle() })
  }

  it('a keyboard press refused on the address moves focus from the button to the heading', async () => {
    await pressRefused(() => retryButton().focus())
    expect(document.activeElement?.tagName).toBe('H1')
  })

  it('a refused address leaves focus alone when it is outside the notice', async () => {
    const elsewhere = document.createElement('button')
    document.body.appendChild(elsewhere)
    try {
      await pressRefused(() => elsewhere.focus())
      expect(document.activeElement).toBe(elsewhere)
    } finally { elsewhere.remove() }
  })

  it('on a vault screen the retry for a passing coded refusal is described by the shell\'s reason', () => {
    noteSeatRefused(V, 'registration.seatRefused', 'vault_unreadable')
    notice()
    expect(retryButton().getAttribute('aria-describedby')).toBe(SEAT_REASON_ID)
  })

  it('in a list a press refused again for the same passing cause does not repeat the banner', async () => {
    quiet()
    await unlock3()
    noteSeatRefused(V, 'registration.seatRefused', 'vault_unreadable')
    notice({ quiet: true })
    helper.next = [{ failure: { status: 503, code: 'vault_unreadable' } }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(warning()!.textContent).toContain(en['registration.vaultUnreadable'])
    expect(status().textContent).toBe(en['registration.seatRetryNotYet'])
  })

  it('"not checked yet" about one vault is not kept on the next', async () => {
    quiet()
    await unlock3()
    const r = notice()
    adopt.verdict = { state: 'unavailable' }
    store.recs = [{ id: V, cp: 3 }]
    helper.next = [{ ok: true }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(retryButton()).toBeTruthy()
    r.rerender(<I18nProvider><main><h1>Vault</h1><input aria-label="elsewhere" /><SeatNotice vaultId={'ef'.repeat(32)} quiet={undefined} /></main></I18nProvider>)
    expect(noButton()).toBeNull()
    expect(document.querySelector('p[role="status"]')).toBeNull()
  })

  const pressUnchecked = async () => {
    quiet()
    await unlock3()
    notice()
    adopt.verdict = { state: 'unavailable' }
    store.recs = [{ id: V, cp: 3 }]
    helper.next = [{ ok: true }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
  }

  it('a record that cannot be read after a check with no answer is not called done', async () => {
    quiet()
    await unlock3()
    notice()
    adopt.verdict = { state: 'unavailable' }
    // A verified record, so only the failed read can make this "not checked".
    store.recs = [{ id: V, cp: 3, receiversState: 'verified' }]
    vi.spyOn(await import('./storage'), 'listVaults').mockRejectedValue(new Error('idb'))
    helper.next = [{ ok: true }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(status().textContent).toBe(en['registration.seatRetryUnchecked'])
    expect(retryButton()).toBeTruthy()
  })

  it('"not checked yet" is described by its own line, and goes when a refusal arrives without a press', async () => {
    await pressUnchecked()
    expect(retryButton().getAttribute('aria-describedby')).toBe(status().id)
    act(() => noteSeatRefused(V, 'registration.seatRefused', 'seat_bound'))
    expect(noButton()).toBeNull()
  })

  it('on a vault screen a passing coded refusal has no banner of its own: the shell words it', () => {
    noteSeatRefused(V, 'registration.seatRefused', 'vault_closed')
    notice()
    expect(warning()).toBeNull()
  })

  it('in a list the passing coded refusal is not a live region', () => {
    noteSeatRefused(V, 'registration.seatRefused', 'vault_closed')
    notice({ quiet: true })
    expect(warning()!.getAttribute('role')).toBeNull()
  })

  it('a retry whose check answers verified says done and removes the button', async () => {
    quiet()
    await unlock3()
    notice()
    store.recs = [{ id: V, cp: 3, receiversState: 'verified' }]
    helper.next = [{ ok: true }]
    await act(async () => { fireEvent.click(retryButton()); await settle() })
    expect(status().textContent).toBe(en['registration.seatRetryDone'])
    expect(noButton()).toBeNull()
  })
})
