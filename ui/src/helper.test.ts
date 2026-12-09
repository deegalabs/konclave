import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  helperConfigured,
  helperHealth,
  registerVaultResult,
  getVault,
  HELPER_BASE,
  getCoordMode,
  setCoordMode,
  getCustomHelper,
  helperBase,
  listMembers,
  MEMBERS_READ_TIMEOUT_MS,
  DEVICE_REGISTRATION_TIMEOUT_MS,
  registerDeviceKeyResult,
  registerReadKeyResult,
  executeProposal,
  getUfvk,
  RECEIVERS_CHECK_TIMEOUT_MS,
} from './helper'

// These tests run with VITE_HELPER_BASE unset (the default), so HELPER_BASE is ''. That is the
// local-first contract: with no hosted helper configured, `/net` stays a pure device-to-device
// ceremony - every helper call must degrade to null WITHOUT ever touching the network.

// The suite runs in node (no DOM). helper.ts guards localStorage access with try/catch, but the
// coordination-mode tests need a real store to exercise persistence, so install a fresh in-memory
// one before each test - which also isolates every test from the others.
beforeEach(() => {
  const m = new Map<string, string>()
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() { return m.size },
    clear: () => m.clear(),
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    removeItem: (k: string) => { m.delete(k) },
    setItem: (k: string, v: string) => { m.set(k, String(v)) },
  }
})
afterEach(() => {
  vi.restoreAllMocks()
  delete (globalThis as unknown as { localStorage?: Storage }).localStorage
})

describe('local-first degradation (no VITE_HELPER_BASE)', () => {
  it('reports no helper configured', () => {
    expect(HELPER_BASE).toBe('')
    expect(helperConfigured()).toBe(false)
  })

  it('never calls fetch and resolves everything to null', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
    expect(await helperHealth()).toBeNull()
    expect(await registerVaultResult('deadbeef', 'v', 0, 0, 2)).toEqual({ failure: null })
    expect(await getVault('deadbeef')).toBeNull()
    // The whole point: no network egress when the helper is not configured.
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('coordination mode (runtime choice)', () => {
  it('defaults to local when no helper is baked in', () => {
    expect(getCoordMode()).toBe('local')
    expect(helperBase()).toBe('')
    expect(helperConfigured()).toBe(false)
  })

  it('ignores an unknown persisted mode and falls back to the default', () => {
    localStorage.setItem('konclave.coord.mode', 'bogus')
    expect(getCoordMode()).toBe('local')
  })

  it('custom mode uses the user URL and trims trailing slashes', () => {
    setCoordMode('custom', 'https://my-helper.example.com//')
    expect(getCoordMode()).toBe('custom')
    expect(getCustomHelper()).toBe('https://my-helper.example.com')
    expect(helperBase()).toBe('https://my-helper.example.com')
    expect(helperConfigured()).toBe(true)
  })

  // #1067: a blank address is refused like any other invalid one, so nothing is stored and the mode
  // stays where it was (here the default). It used to store 'custom' with an empty address; no screen
  // can send a blank one (the button is disabled), so only this test saw the difference.
  it('custom mode with a blank URL is refused and stores nothing', () => {
    expect(setCoordMode('custom', '   ')).toBe('empty')
    expect(localStorage.getItem('konclave.coord.mode')).toBeNull()
    expect(localStorage.getItem('konclave.coord.url')).toBeNull()
    expect(getCustomHelper()).toBe('')
    expect(helperBase()).toBe('')
    expect(helperConfigured()).toBe(false)
  })

  it('switching to local drops the helper even after a custom URL was set', () => {
    setCoordMode('custom', 'https://x.example')
    setCoordMode('local')
    expect(getCoordMode()).toBe('local')
    expect(helperBase()).toBe('')
    expect(helperConfigured()).toBe(false)
  })

  it.each([
    ['credentials', 'https://user:pass@x.example'],
    ['query', 'https://x.example/?token=1'],
    ['fragment', 'https://x.example#f'],
    ['insecure', 'http://x.example'],
  ])('refuses an address with %s and stores nothing, not even the mode (#1067)', (reason, url) => {
    expect(setCoordMode('custom', url)).toBe(reason)
    expect(localStorage.getItem('konclave.coord.mode')).toBeNull()
    expect(localStorage.getItem('konclave.coord.url')).toBeNull()
    expect(getCoordMode()).toBe('local')
  })

  it('a valid address is stored normalised, and the setter says nothing went wrong (#1067)', () => {
    expect(setCoordMode('custom', 'HTTPS://X.Example/')).toBeNull()
    expect(localStorage.getItem('konclave.coord.url')).toBe('https://x.example')
  })

  // An address stored before #1067 (or written by hand) is read through the same rule: a refused one
  // never reaches a request URL, however it got there.
  it('a stored address the rule refuses is never put in a request (#1067)', async () => {
    localStorage.setItem('konclave.coord.mode', 'custom')
    localStorage.setItem('konclave.coord.url', 'https://user:secret@x.example')
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    expect(helperBase()).not.toContain('secret')
    await helperHealth()
    for (const [u] of spy.mock.calls) expect(String(u)).not.toContain('secret')
  })

  it('picking a mode removes a stored address the rule refuses (#1067)', () => {
    localStorage.setItem('konclave.coord.url', 'https://user:secret@x.example')
    setCoordMode('ours')
    expect(localStorage.getItem('konclave.coord.url')).toBeNull()
  })

  it('picking a mode keeps a stored address the rule takes (#1067)', () => {
    localStorage.setItem('konclave.coord.url', 'https://x.example')
    setCoordMode('ours')
    expect(localStorage.getItem('konclave.coord.url')).toBe('https://x.example')
  })

  it('a configured custom helper still degrades to null on a network failure (no throw)', async () => {
    setCoordMode('custom', 'https://unreachable.invalid')
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    expect(await helperHealth()).toBeNull()
    // It DID attempt the call (helper is configured), but the failure degraded cleanly.
    expect(spy).toHaveBeenCalledOnce()
  })
})

describe('reads are never kept by the browser cache', () => {
  // Every GET to the coordinator asks the browser not to store the answer, whatever the server
  // sends: a private read lives under a URL with the vault id, and a stored copy would outlive the
  // session, the lock and a removal of the vault from the device.
  it('the JSON reads and the ledger text read pass cache: no-store', async () => {
    setCoordMode('custom', 'https://coordinator.invalid')
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )
    const { getUfvk, fetchLedgerCsv } = await import('./helper')
    await getVault('00')
    await getUfvk('00').catch(() => null)
    await fetchLedgerCsv('00')
    await helperHealth()
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(4)
    for (const [, init] of spy.mock.calls) {
      expect((init as RequestInit | undefined)?.cache).toBe('no-store')
    }
  })
})

describe('the relay and the local bridge reads are never kept by the browser cache', () => {
  it('relayPoll passes cache: no-store', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"messages":[],"next":0,"peers":0}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )
    const { relayPoll } = await import('./net')
    await relayPoll('room', 0, 'me')
    expect(spy).toHaveBeenCalledOnce()
    expect((spy.mock.calls[0]![1] as RequestInit | undefined)?.cache).toBe('no-store')
    spy.mockRestore()
  })

  it('the bridge JSON read asks for no-store (its module picks the bridge or the coordinator at load)', async () => {
    const { codeOf } = await import('./source-scan')
    const src = codeOf('./api.ts')
    const body = src.slice(src.indexOf('async function getJson<T>('), src.indexOf('async function getJson<T>(') + 600)
    expect(body).toContain("cache: 'no-store'")
  })
})

// #1234: the members read is what a device asks before it votes or proposes (`actingAs`). A
// coordinator, or a network path, that holds that one answer open must not hold the screen with it:
// the read gives up after MEMBERS_READ_TIMEOUT_MS and answers null, like any other failed read.
describe('the members read has a deadline (#1234)', () => {
  const VAULT = 'b'.repeat(64)
  // A fetch that never answers on its own, and ends only when its signal aborts, as a real fetch does.
  const stalled = (_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
  })
  beforeEach(() => { vi.useFakeTimers(); setCoordMode('custom', 'https://coordinator.invalid') })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

  it('answers null once the deadline passes on a read that never answers', async () => {
    vi.stubGlobal('fetch', vi.fn(stalled))
    let answer: string[] | null | undefined
    void listMembers(VAULT).then((a) => { answer = a })
    await vi.advanceTimersByTimeAsync(MEMBERS_READ_TIMEOUT_MS + 1)
    expect(answer).toBeNull()
  })

  it('is still waiting just before the deadline', async () => {
    vi.stubGlobal('fetch', vi.fn(stalled))
    let answer: string[] | null | undefined
    void listMembers(VAULT).then((a) => { answer = a })
    await vi.advanceTimersByTimeAsync(MEMBERS_READ_TIMEOUT_MS - 1)
    expect(answer).toBeUndefined()
  })

  it('a read that answers in time is unchanged', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ members: ['Ana', 'Bia'] }), { status: 200 })))
    expect(await listMembers(VAULT)).toEqual(['Ana', 'Bia'])
  })

  it('leaves no timer behind once the read has answered', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ members: ['Ana'] }), { status: 200 })))
    await listMembers(VAULT)
    expect(vi.getTimerCount()).toBe(0)
  })
})

// #1233: the write that registers this device's seat has a deadline; every other write keeps waiting
// as it did, the send above all, which holds about two minutes while a quorum signs.
describe('a write deadline is per call, and only the device registration passes one (#1233)', () => {
  const VAULT = 'c'.repeat(64)
  const stalled = (_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
  })
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  beforeEach(() => { vi.useFakeTimers(); setCoordMode('custom', 'https://coordinator.invalid') })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

  it('the registration write ends as not reached once its deadline passes', async () => {
    vi.stubGlobal('fetch', vi.fn(stalled))
    let answer: unknown
    void registerDeviceKeyResult(VAULT, 'aa').then((a) => { answer = a })
    await vi.advanceTimersByTimeAsync(DEVICE_REGISTRATION_TIMEOUT_MS - 1)
    expect(answer).toBeUndefined()
    await vi.advanceTimersByTimeAsync(2)
    expect(answer).toEqual({ failure: null })
  })

  it('the read-key write ends at the deadline it is given, and passes no signal without one', async () => {
    vi.stubGlobal('fetch', vi.fn(stalled))
    let answer: unknown
    void registerReadKeyResult(VAULT, 'bb', DEVICE_REGISTRATION_TIMEOUT_MS).then((a) => { answer = a })
    await vi.advanceTimersByTimeAsync(DEVICE_REGISTRATION_TIMEOUT_MS + 1)
    expect(answer).toEqual({ failure: null })
    const f = vi.fn(async (_url: string, _init?: RequestInit) => json(200, { ok: true }))
    vi.stubGlobal('fetch', f)
    expect(await registerReadKeyResult(VAULT, 'bb')).toEqual({ ok: true })
    expect(f.mock.calls[0]?.[1]?.signal).toBeUndefined()
  })

  it('a send is not cut off by the registration deadline', async () => {
    const f = vi.fn(stalled)
    vi.stubGlobal('fetch', f)
    let answer: unknown = 'pending'
    void executeProposal({ vault: VAULT, proposalId: 'p1', relayBase: 'https://relay.invalid', room: 'r', dryRun: true }).then((a) => { answer = a })
    await vi.advanceTimersByTimeAsync(DEVICE_REGISTRATION_TIMEOUT_MS * 4)
    expect(f.mock.calls[0]?.[1]?.signal).toBeUndefined()
    expect(answer).toBe('pending')
  })

  it('the deadlines are the ones the changelog states', () => {
    expect(DEVICE_REGISTRATION_TIMEOUT_MS).toBe(30_000)
    expect(RECEIVERS_CHECK_TIMEOUT_MS).toBe(10_000)
  })

  it('the full busy budget (three tries over 20 s) still lands under the deadline', async () => {
    const busy = () => json(503, { busy: 'vault', retry_after: 10 })
    const f = vi.fn()
      .mockResolvedValueOnce(busy())
      .mockResolvedValueOnce(busy())
      .mockResolvedValueOnce(json(200, { ok: true, added: true }))
    vi.stubGlobal('fetch', f)
    let answer: unknown
    void registerDeviceKeyResult(VAULT, 'aa').then((a) => { answer = a })
    await vi.advanceTimersByTimeAsync(DEVICE_REGISTRATION_TIMEOUT_MS + 1)
    expect(f).toHaveBeenCalledTimes(3)
    expect(answer).toEqual({ ok: true })
  })

  it('a refusal whose body is cut off by the deadline reads as not reached, not as refused', async () => {
    const cutOff = (_url: string, init?: RequestInit) => Promise.resolve(new Response(new ReadableStream({
      start(c) { init?.signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError'))) },
    }), { status: 403, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', vi.fn(cutOff))
    let answer: unknown
    void registerDeviceKeyResult(VAULT, 'aa').then((a) => { answer = a })
    await vi.advanceTimersByTimeAsync(DEVICE_REGISTRATION_TIMEOUT_MS + 1)
    expect(answer).toEqual({ failure: null })
  })

  it('the viewing-key read ends at the deadline it is given', async () => {
    vi.stubGlobal('fetch', vi.fn(stalled))
    let answer: unknown = 'pending'
    void getUfvk(VAULT, undefined, RECEIVERS_CHECK_TIMEOUT_MS).then((a) => { answer = a })
    await vi.advanceTimersByTimeAsync(RECEIVERS_CHECK_TIMEOUT_MS + 1)
    expect(answer).toBeNull()
  })

  it('a busy answer inside the deadline is still retried, and the retry lands', async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(json(503, { busy: 'vault', retry_after: 1 }))
      .mockResolvedValueOnce(json(200, { ok: true, added: true }))
    vi.stubGlobal('fetch', f)
    let answer: unknown
    void registerDeviceKeyResult(VAULT, 'aa').then((a) => { answer = a })
    await vi.advanceTimersByTimeAsync(1_500)
    expect(f).toHaveBeenCalledTimes(2)
    expect(answer).toEqual({ ok: true })
  })

})
