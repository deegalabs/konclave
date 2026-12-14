// The vault's transaction history for a screen: one reader, one poll, one rule for what a read means.
// Add funds' code (`historyReader` and a visible poll), lifted so the Dashboard reads it the same way.
import { useEffect, useRef, useState } from 'react'
import { readTransactions, type WalletTx } from './api'
import type { WalletBusy } from './helper'
import { historyReader, isHistoryAnswer, joinInFlight, type InFlight } from './useVaultBalance'
import { startVisiblePoll } from './usePoll'

export interface VaultHistoryOptions {
  /** Read while true. Given the last list, so a screen can stop once that list answers its question
   *  (every shown payment has its block) without a second copy of the list. */
  enabled: (txs: WalletTx[] | null) => boolean
  /** The poll's cadence while enabled. Paused in a hidden tab, refreshed when the tab returns. */
  intervalMs: number
  /** A read is starting. */
  onStart?: () => void
  /** Every outcome, an answer, busy or failed, for a screen that says which. */
  onResult?: (r: WalletTx[] | null | WalletBusy) => void
}

/** The last list the coordinator answered with, kept through busy and failed reads and while the
 *  screen has stopped asking. A failed read is retried on `HISTORY_RETRY_MS`; a busy one waits for the
 *  next tick of the poll, so a tab left open never presses a coordinator that is holding the vault. */
export function useVaultHistory(o: VaultHistoryOptions): WalletTx[] | null {
  const [txs, setTxs] = useState<WalletTx[] | null>(null)
  const cb = useRef(o)
  cb.current = o
  // A restart (enabled off then on) makes a new reader; it joins a read still in flight, never a
  // second, and lets it go when it settles.
  const inFlight = useRef<InFlight<'history', WalletTx[] | null | WalletBusy> | null>(null)
  const enabled = o.enabled(txs)
  useEffect(() => {
    if (!enabled) return
    let on = true
    const reader = historyReader<WalletTx>({
      read: () => joinInFlight(inFlight, 'history', readTransactions),
      onStart: () => { if (on) cb.current.onStart?.() },
      onResult: (r) => {
        if (!on) return
        if (isHistoryAnswer(r)) setTxs(r)
        cb.current.onResult?.(r)
      },
    })
    reader.tick()
    const stop = startVisiblePoll(reader.tick, o.intervalMs)
    return () => { on = false; reader.stop(); stop() }
  }, [enabled, o.intervalMs])
  return txs
}
