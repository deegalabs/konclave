// How far money coming into the vault has got (#310): the one answer Receive gives above the QR, to
// "did it arrive, and can I use it?". Decided here, once, from what the screen already reads (the
// history, the balance and the chain tip), so it cannot disagree with the Dashboard's count.
import { CONFIRMATIONS_UNTRUSTED, type Balance, type WalletTx } from './api'
import { confirmingZatOf } from './balance-parts'

export type DepositStatus =
  | { kind: 'unknown' } // not read yet, or nothing worth saying: no band
  | { kind: 'empty' } // no transaction at all
  | { kind: 'arriving' } // a received transaction not yet in a block
  | { kind: 'confirming'; confirmations: number | null; needed: number }
  | { kind: 'ready' }

/** How many confirmations a transaction in block `height` has at `tip`: its own block is the first.
 *  `null` when either is unknown. The Dashboard's count, in one place. */
export function confirmationsOf(tip: number | null | undefined, height: number | null | undefined): number | null {
  return tip && height ? Math.max(0, tip - height + 1) : null
}

/** `txs` newest first, as the coordinator answers; `sentIds` the vault's own payments (from the
 *  ledger), which are not deposits. */
export function depositStatus(bal: Balance | null, txs: WalletTx[] | null, sentIds: ReadonlySet<string>): DepositStatus {
  if (!bal || !txs) return { kind: 'unknown' }
  if (txs.length === 0) return { kind: 'empty' }
  if (txs.some((x) => !x.mined_height && !sentIds.has(x.txid))) return { kind: 'arriving' }
  if ((confirmingZatOf(bal) ?? 0) > 0) {
    const newest = txs.find((x) => !!x.mined_height)?.mined_height
    return { kind: 'confirming', confirmations: confirmationsOf(bal.chain_tip_height, newest), needed: CONFIRMATIONS_UNTRUSTED }
  }
  if ((bal.spendable_zat ?? 0) > 0) return { kind: 'ready' }
  return { kind: 'unknown' }
}

/** The sentence for each state the band shows. */
export const DEPOSIT_STATUS_KEY = {
  empty: 'receive.statusEmpty',
  arriving: 'receive.statusArriving',
  confirming: 'receive.statusConfirming',
  confirmingUncounted: 'receive.statusConfirmingUncounted',
  ready: 'receive.statusReady',
} as const
