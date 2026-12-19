// How far money coming into the vault has got (#310): the one answer Receive gives above the QR, to
// "did it arrive, and can I use it?". Decided here, once, from the history, the balance and the
// chain tip. It counts confirmations with the Dashboard's arithmetic (`confirmationsOf`); which
// block each screen counts from is not yet one function (see the follow-up issue).
//
// What the coordinator's wallet can tell, and what it cannot (#1333 review): it scans blocks and
// never the mempool, and it stores the vault's own payment before it broadcasts it. So a row with
// no block is almost always the vault's own payment, a deposit shows only once it is mined, and no
// row is called a deposit on its way until received can be told from sent (#125). And
// `total - spendable` also holds the change of the vault's own payments (3 confirmations) and money
// a wallet still catching up cannot spend yet, so a count is given only while it is the reason.
import { CONFIRMATIONS_UNTRUSTED, type Balance, type WalletTx } from './api'
import { confirmingZatOf } from './balance-parts'

export type DepositStatus =
  | { kind: 'unknown' } // not read yet, or nothing worth saying: no band
  | { kind: 'empty' } // no transaction at all, and no funds
  | { kind: 'confirming'; confirmations: number | null; needed: number }
  | { kind: 'ready' }

/** How many confirmations a transaction in block `height` has at `tip`: its own block is the first.
 *  `null` when either is unknown, or when the tip is behind the block (the two are read at
 *  different moments). The Dashboard's count, in one place. */
export function confirmationsOf(tip: number | null | undefined, height: number | null | undefined): number | null {
  return tip && height && tip >= height ? tip - height + 1 : null
}

/** `txs` newest first, as the coordinator answers; `sentIds` the vault's own payments (from the
 *  ledger), which are not deposits, or `null` until the ledger has answered. */
export function depositStatus(bal: Balance | null, txs: WalletTx[] | null, sentIds: ReadonlySet<string> | null): DepositStatus {
  if (!bal || !txs) return { kind: 'unknown' }
  if (txs.length === 0) return (bal.total_zat ?? 0) > 0 ? { kind: 'unknown' } : { kind: 'empty' }
  if ((confirmingZatOf(bal) ?? 0) > 0) {
    // Counted only from a deposit (the newest row with a block, when the ledger says it is not the
    // vault's own payment), and only while it is under what a deposit needs.
    const newest = txs.find((x) => !!x.mined_height)
    const n = newest && sentIds && !sentIds.has(newest.txid) ? confirmationsOf(bal.chain_tip_height, newest.mined_height) : null
    return { kind: 'confirming', confirmations: n !== null && n < CONFIRMATIONS_UNTRUSTED ? n : null, needed: CONFIRMATIONS_UNTRUSTED }
  }
  if ((bal.spendable_zat ?? 0) > 0) return { kind: 'ready' }
  return { kind: 'unknown' }
}

/** The sentence for each state the band shows. */
export const DEPOSIT_STATUS_KEY = {
  empty: 'receive.statusEmpty',
  confirming: 'receive.statusConfirming',
  confirmingUncounted: 'receive.statusConfirmingUncounted',
  ready: 'receive.statusReady',
} as const
