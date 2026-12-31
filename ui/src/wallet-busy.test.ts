import { describe, expect, it, vi } from 'vitest'
import { codeOf } from './source-scan'

// COORD-LOCK phase 1 (coordinator): a balance or transactions read no longer waits behind a send; it
// answers 503 {"busy": "wallet"} at once. The web app turned every non-ok answer into "nothing", so a
// page opened during a send said "Wallet not connected" and blocked a new payment. A busy answer is
// "not yet", never "not connected": the last figure stays, or the skeleton on a first load, with a
// note that a payment is being sent. This must ship before the coordinator change.
const vault = 'cc'.repeat(32)
let answer: () => Response = () => new Response('{}', { status: 404 })

const mem = new Map<string, string>()
if (typeof globalThis.localStorage === 'undefined' || !globalThis.localStorage?.setItem) {
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    clear: () => mem.clear(),
  })
}
localStorage.setItem('konclave.coord.mode', 'custom')
localStorage.setItem('konclave.coord.url', 'https://coordinator.invalid')
localStorage.setItem('konclave.selectedVault', vault)
vi.stubGlobal('fetch', async () => answer())
const api = await import('./api')
const { WALLET_BUSY } = await import('./helper')
const { nextBalanceView, balanceReader, historyReadKind } = await import('./useVaultBalance')

const busy = () => new Response(JSON.stringify({ error: 'the vault is sending', busy: 'wallet' }), { status: 503 })

describe('a busy wallet is read as busy, not as missing', () => {
  it('the balance read says busy on 503 {busy: "wallet"}', async () => {
    answer = busy
    expect(await api.readBalance(vault)).toBe(WALLET_BUSY)
  })
  it('any other failure is still nothing', async () => {
    answer = () => new Response('{}', { status: 503 })
    expect(await api.readBalance(vault)).toBeNull()
    answer = () => new Response('{}', { status: 500 })
    expect(await api.readBalance(vault)).toBeNull()
  })
  it('getBalance keeps its contract (busy is null) for the screens that keep their last figure', async () => {
    answer = busy
    expect(await api.getBalance(vault)).toBeNull()
  })
  it('the transactions read says busy too', async () => {
    answer = busy
    expect(await api.readTransactions()).toBe(WALLET_BUSY)
  })
})

describe('a balance read moves the view only where it brings news', () => {
  const bal = { configured: true, total_zat: 5, spendable_zat: 5 } as never
  const other = { configured: true, total_zat: 9, spendable_zat: 9 } as never
  it('busy keeps the last balance and says busy', () => {
    expect(nextBalanceView({ bal, busy: false }, WALLET_BUSY)).toEqual({ bal, busy: true })
    expect(nextBalanceView({ bal: null, busy: false }, WALLET_BUSY)).toEqual({ bal: null, busy: true })
  })
  it('a real balance replaces it and clears busy', () => {
    expect(nextBalanceView({ bal, busy: true }, other)).toEqual({ bal: other, busy: false })
  })
  it('nothing (no coordinator, an error) keeps the last balance and is not busy', () => {
    expect(nextBalanceView({ bal, busy: true }, null)).toEqual({ bal, busy: false })
    expect(nextBalanceView({ bal, busy: false }, { configured: false } as never)).toEqual({ bal, busy: false })
  })
})

describe('one balance read at a time', () => {
  it('a tick while a read is in flight starts no second read, and the next tick after it does', async () => {
    // Until the coordinator stops making reads wait, each read during a send holds one of its workers
    // for minutes; stacking one every 12 s is the shape of the 2026-08-27 incident.
    let release: (v: null) => void = () => {}
    let reads = 0
    const applied: unknown[] = []
    const { tick } = balanceReader(() => { reads++; return new Promise((r) => { release = r }) }, (r) => applied.push(r))
    tick(); tick(); tick()
    expect(reads).toBe(1)
    release(null)
    await new Promise((r) => setTimeout(r, 0))
    expect(applied).toEqual([null])
    tick()
    expect(reads).toBe(2)
  })
  it('a late answer after stop applies nothing, and stop ends the reading (the rule historyReader keeps)', async () => {
    // The balance reader had no stop, so an answer that arrived after the
    // screen was gone still reached the screen's state.
    let release: (v: null) => void = () => {}
    let reads = 0
    const applied: unknown[] = []
    const reader = balanceReader(() => { reads++; return new Promise((r) => { release = r }) }, (r) => applied.push(r))
    reader.tick()
    reader.stop()
    release(null)
    await new Promise((r) => setTimeout(r, 0))
    expect(applied).toEqual([])
    reader.tick()
    expect(reads).toBe(1)
  })
  it('the hook reads on mount and on the poll, through that one reader', () => {
    const hook = codeOf('./useVaultBalance.ts')
    expect(hook).toMatch(/if \(!enabled\) return\s*const reader = balanceReader\(/)
    expect(hook).toMatch(/\)\s*reader\.tick\(\)\s*const stopPoll = /)
    expect(hook).toMatch(/const stopPoll = startVisiblePoll\(reader\.tick, 12_000\)/)
  })
  it('leaving the screen or the vault stops that reader (the history hook does the same)', () => {
    const hook = codeOf('./useVaultBalance.ts')
    expect(hook).toMatch(/return \(\) => \{ reader\.stop\(\); stopPoll\(\) \}\s*\}, \[vaultId, enabled\]\)/)
  })
})

describe('a list keeps what it had through a busy read, and through a failed one', () => {
  // One rule for both screens that read the history (Daniel, 16/10): a failed read (null: a 401
  // before the read key, a timeout, a 5xx) used to replace the list with nothing, and the screens
  // said "no transactions". Only a list is an answer.
  it('tells answer, busy and failed apart', () => {
    expect(historyReadKind(WALLET_BUSY)).toBe('busy')
    expect(historyReadKind(null)).toBe('failed')
    expect(historyReadKind([])).toBe('answer')
    expect(historyReadKind([{ txid: 'b', mined_height: 2 }])).toBe('answer')
  })
  it('lives once: no screen keeps its own copy, and the old rule that emptied the list is gone', () => {
    expect(codeOf('./useVaultBalance.ts')).toMatch(/return historyReadKind\(read\) === 'answer'/)
    expect(codeOf('./useVaultBalance.ts')).not.toMatch(/export function keepOnBusy/)
    expect(codeOf('./screens/Receive.tsx')).not.toMatch(/function historyReadKind/)
    expect(codeOf('./screens/Dashboard.tsx')).not.toMatch(/function historyReadKind/)
  })
})

describe('the screens keep what they had while the wallet is busy', () => {
  it('the dashboard keeps the last balance and says why, and never calls it not connected', () => {
    const src = codeOf('./screens/Dashboard.tsx')
    // The note says what is on screen: a kept balance, or none yet.
    expect(src).toMatch(/<div role="status">\{walletBusy && <div className="hint mt-sm">\{t\(hasBal \? 'wallet\.busyKept' : 'wallet\.busyFirst'\)\}<\/div>\}<\/div>/)
    // One rule for busy or kept: the same function the payment screens use.
    expect(src).toMatch(/setView\(\(v\) => nextBalanceView\(v, b\)\)/)
  })
  it('the dashboard and the receive screen keep their transactions while busy', () => {
    // Both read the history through ONE hook, and neither keeps a reader of its own.
    for (const f of ['./screens/Receive.tsx', './screens/Dashboard.tsx']) {
      expect(codeOf(f)).toContain('useVaultHistory({')
      expect(codeOf(f)).not.toContain('readTransactions(')
      expect(codeOf(f)).not.toMatch(/setTxs\(/)
    }
    // The hook sets its list only from an answer, so busy and failed both keep it.
    expect(codeOf('./useVaultHistory.ts')).toMatch(/if \(isHistoryAnswer\(r\)\) setTxs\(r\)/)
    // /net keeps its balance through a busy read too.
    expect(codeOf('./screens/NetVault.tsx')).toMatch(/setBalance\(\(prev\) => \(b === WALLET_BUSY \? prev :/)
    expect(codeOf('./api.ts')).not.toContain('export async function getTransactions')
  })
  it('the payment and payroll screens read the balance through one hook that refreshes it', () => {
    // Each screen's note keeps its own spacing class: the payment form's margin, the payroll card's row (#1214).
    const noteClass: Record<string, string> = { './screens/NewPayment.tsx': 'hint mt-sm', './screens/NewPayroll.tsx': 'hint plf-why' }
    for (const f of ['./screens/NewPayment.tsx', './screens/NewPayroll.tsx']) {
      const src = codeOf(f)
      expect(src, f).toMatch(/const \{ bal(?:: [a-zA-Z]+)?, busy: walletBusy \} = useVaultBalance\(\)/)
      expect(src, f).not.toContain('readBalance(')
      expect(src, f).not.toContain('getBalance(')
      // Kept balance: the button may well be on; no balance yet: it is off until the vault is free.
      expect(src, f).toMatch(new RegExp(`<div role="status" id="[a-z-]+">\\{walletBusy && <div className="${noteClass[f]}">\\{t\\(bal \\? 'wallet\\.busyKept' : 'wallet\\.busyBlocked'\\)\\}</div>\\}</div>`))
      // The button is described by the note only when the busy vault is what turns it off.
      // The busy id is the first the button may point at, the block region the second (#352); the
      // payment screen adds a third, the refused address (#294).
      expect(src, f).toMatch(/aria-describedby=\{\[walletBusy && block === 'balance-unknown' \? '[a-z-]+' : null, blockMsg \? '[a-z-]+' : null(?:, [a-zA-Z]+ \? '[a-z-]+' : null)?\]/)
      expect(src, f).toMatch(/if \(walletBusy && block === 'balance-unknown'\) return null/)
    }
    const hook = codeOf('./useVaultBalance.ts')
    expect(hook).toMatch(/startVisiblePoll\(reader\.tick, 12_000\)/)
  })
})

describe('what the delta audit on 6445e5c asked to be pinned', () => {
  it('the hook ticks through the one-at-a-time reader, not a plain callback', () => {
    expect(codeOf('./useVaultBalance.ts')).toMatch(/const reader = balanceReader\(/)
  })
  it('a busy read is not a load: no "not connected", no empty history', () => {
    expect(codeOf('./screens/Dashboard.tsx')).toMatch(/if \(b !== WALLET_BUSY\) setBalLoaded\(true\)/)
    // Receive tells busy, failed and answered apart in `historyReadKind` (receive-address.test.tsx).
    expect(codeOf('./screens/Receive.tsx')).toMatch(/if \(isHistoryAnswer\(r\)\) \{\s*setTxLoaded\(true\)/)
  })
  it('the free-funds row says it does not know while no balance has been read, busy or syncing', () => {
    const src = codeOf('./ready-card.tsx')
    expect(src).toMatch(/: !hasBal\s*\? t\('dashboard\.readyFreeUnknown'\)/)
    // Not a warning mark for something it does not know yet.
    expect(src).toMatch(/\{hasFree \? '✓' : hasBal \? '!' : '…'\}/)
  })
})
