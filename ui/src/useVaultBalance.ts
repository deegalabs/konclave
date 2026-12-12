// The vault's balance for the screens that create payments (New payment, Payroll): read on mount and
// refreshed on the shared cadence, in one place. Two copies of this went their own ways once: the
// payment screen polled and the payroll screen read once, so a payroll opened while the wallet was
// busy stayed blocked under a note that promised to update (v0.13.1 audit). The Dashboard reads the
// same way and applies the same rule (`nextBalanceView`).
import { useEffect, useRef, useState } from 'react'
import { readBalance, type Balance } from './api'
import { WALLET_BUSY, type WalletBusy } from './helper'
import { startVisiblePoll } from './usePoll'

export interface BalanceView {
  /** The last balance read, kept through a busy read or a failed one. */
  bal: Balance | null
  /** The last read found the coordinator's wallet in use (COORD-LOCK phase 1). */
  busy: boolean
}

/** What a balance read changes: a real balance replaces the last one; a busy read keeps it and says
 *  busy; nothing (no coordinator, an error, an unconfigured wallet) keeps it and is not busy. */
export function nextBalanceView(prev: BalanceView, read: Balance | null | WalletBusy): BalanceView {
  if (read === WALLET_BUSY) return { bal: prev.bal, busy: true }
  if (read?.configured) return { bal: read, busy: false }
  return { bal: prev.bal, busy: false }
}

/** What one transactions read means, for every screen that reads the history (Add funds, the
 *  dashboard). A list is an answer. `WALLET_BUSY` is a coordinator holding the vault (COORD-LOCK).
 *  null is a read that FAILED: a 401 before the read key is in the session, a timeout, a 5xx. Only an
 *  answer replaces what a screen shows. This replaced `keepOnBusy`, which kept the list through a
 *  busy read but took a failed one for an empty history: after an unlock, Add funds said "Nothing has
 *  arrived yet" for 20 to 40 seconds on a vault with transactions (Daniel, 16/10). */
export function historyReadKind(read: readonly unknown[] | null | WalletBusy): 'answer' | 'busy' | 'failed' {
  if (read === WALLET_BUSY) return 'busy'
  return read === null ? 'failed' : 'answer'
}

/** The same rule as a type guard, for the screens that then use the list. */
export function isHistoryAnswer<T>(read: T[] | null | WalletBusy): read is T[] {
  return historyReadKind(read) === 'answer'
}

/** After a failed history read, how long to wait before each retry. Short, growing, and finite: a
 *  failure that lasts is left to the screen's poll, so a tab left open cannot press the coordinator
 *  every few seconds (the shape of the #375 incident). */
export const HISTORY_RETRY_MS = [3_000, 6_000, 12_000] as const

/** The rule both readers below share, written once: one read at a time (a call while one is in
 *  flight starts nothing), and after `stop` nothing reads and no answer is applied, so a screen that
 *  is gone is never written to. `run` says whether it started a read. */
function oneReadAtATime<R>(read: () => Promise<R>, onResult: (r: R) => void, onStart?: () => void): {
  run: () => boolean
  stop: () => void
} {
  let inFlight = false
  let stopped = false
  return {
    run: () => {
      if (stopped || inFlight) return false
      inFlight = true
      onStart?.()
      void read().then(
        (r) => { inFlight = false; if (!stopped) onResult(r) },
        () => { inFlight = false },
      )
      return true
    },
    stop: () => { stopped = true },
  }
}

/** One history read at a time, retried after a failure on `HISTORY_RETRY_MS` and never from a hidden
 *  tab. `tick` is what the screen's poll calls and replaces a pending retry; `stop` ends everything,
 *  so nothing reads or reports after the screen is gone. Busy is not retried early: the coordinator
 *  is holding the vault, and the poll comes back to it. */
export function historyReader<T>(d: {
  read: () => Promise<T[] | null | WalletBusy>
  onStart: () => void
  onResult: (r: T[] | null | WalletBusy) => void
  hidden?: () => boolean
}): { tick: () => void; stop: () => void } {
  const hidden = d.hidden ?? (() => typeof document !== 'undefined' && document.hidden)
  let failures = 0
  let retry: ReturnType<typeof setTimeout> | undefined
  const core = oneReadAtATime(d.read, (r) => {
    d.onResult(r)
    if (historyReadKind(r) !== 'failed') { failures = 0; return }
    if (failures >= HISTORY_RETRY_MS.length || hidden()) return
    retry = setTimeout(tick, HISTORY_RETRY_MS[failures++])
  }, d.onStart)
  // A retry is only ever pending between reads, so clearing it before `run` never drops one that a
  // read in flight still needs.
  const tick = () => { clearTimeout(retry); retry = undefined; core.run() }
  return { tick, stop: () => { core.stop(); clearTimeout(retry) } }
}

/** One balance read at a time: a tick while a read is in flight starts nothing. Until the coordinator
 *  stops making reads wait, a read during a send holds one of its workers for minutes, and stacking
 *  one per tick is the shape of the 2026-08-27 incident. With one in flight, answers also cannot
 *  arrive out of order. `stop` is the same as the history reader's. */
export function balanceReader(
  read: () => Promise<Balance | null | WalletBusy>,
  apply: (r: Balance | null | WalletBusy) => void,
): { tick: () => void; stop: () => void } {
  const core = oneReadAtATime(read, apply)
  return { tick: () => { core.run() }, stop: core.stop }
}

export interface InFlight<K, R> { key: K; p: Promise<R> }

/** A read a hook started and that has not settled, kept so a restart of the same hook joins it rather
 *  than starting a second. A read for another key starts its own; the slot is freed when the read it
 *  holds settles. The one place a hook's restart decides whether to read again. */
export function joinInFlight<K, R>(slot: { current: InFlight<K, R> | null }, key: K, start: () => Promise<R>): Promise<R> {
  const held = slot.current
  if (held && held.key === key) return held.p
  const p = start().finally(() => { if (slot.current?.p === p) slot.current = null })
  slot.current = { key, p }
  return p
}

/** The vault's balance, read on mount and every 12 s while the tab is visible. `vaultId` names the
 *  vault (the signing panel passes the signer's own, never the shared selection); `enabled` false
 *  stops reading (a screen behind the unlock, a panel that is closed). A new vault starts from nothing,
 *  so one vault's figure is never shown under another. */
export function useVaultBalance(o: { vaultId?: string; enabled?: boolean } = {}): BalanceView {
  const { vaultId, enabled = true } = o
  // The reading is kept with the vault it is about, so a switch shows nothing on its first render.
  const [held, setHeld] = useState<{ id?: string; view: BalanceView }>({ id: vaultId, view: EMPTY })
  // A restart (enabled off then on) makes a new reader; it joins a read of the same vault still in
  // flight on this screen rather than starting a second.
  const pending = useRef<InFlight<string | undefined, Balance | null | WalletBusy> | null>(null)
  useEffect(() => {
    if (!enabled) return
    const reader = balanceReader(
      () => joinInFlight(pending, vaultId, () => readBalance(vaultId)),
      (r) => setHeld((h) => ({ id: vaultId, view: nextBalanceView(h.id === vaultId ? h.view : EMPTY, r) })),
    )
    reader.tick()
    // A disabled money control has to watch the condition that disabled it, or it is a dead end.
    const stopPoll = startVisiblePoll(reader.tick, 12_000)
    // Leaving the screen or the vault ends this reader: a late answer about either is dropped.
    return () => { reader.stop(); stopPoll() }
  }, [vaultId, enabled])
  return held.id === vaultId ? held.view : EMPTY
}
const EMPTY: BalanceView = { bal: null, busy: false }
