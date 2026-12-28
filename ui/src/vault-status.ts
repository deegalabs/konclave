// A vault's situation on the list of vaults: what this device last saw of each vault's balance
// and open proposals, each figure with when it saw it.
//
// The list does not read balances itself: a balance read makes the coordinator sync a wallet and
// hold a worker, and a list of N vaults would do it N times on every visit. Instead, whichever
// screen reads a vault's balance or proposals leaves the figures here, on this device, and the
// list shows them with their time, or says nothing was read here yet. Whole zatoshi.
//
// A private vault (one whose secret this tab holds) keeps no amounts on the device: only the count
// of open proposals and the times. Its amounts live in this tab's memory and are shown only while
// its secret is held here, that is, while it is unlocked. An open vault keeps its figures.
import { balanceParts, reservedZatOf } from './balance-parts'
import { readFeeEstimator } from './fee-estimate'
import { isOpen } from './desk'
import { vaultKey, type Kept } from './vault-local'
import { readSecretFor } from './session'
import type { Proposal } from './api'

// The held amount lives in `heldZat`, a field of its own. Before #1017 the same figure was stored as
// `reservedZat` WITHOUT the fee estimate, and `keep` merges over the previous record: a figure
// omitted when unknown would have kept the old, value-only one beside a fresh time. The old field is
// no longer read, so a record from an older build shows no free amount until the next read.
type Amounts = { totalZat?: number; spendableZat?: number; heldZat?: number }
type Times = {
  balanceAt?: number
  openCount?: number
  lastActivity?: number
  proposalsAt?: number
}
type Stored = Amounts & Times & {
  /** A private vault's record: amounts, if any, are not trusted from storage. */
  private?: boolean
}

export type VaultStatus = {
  /** Spendable minus what open proposals hold; null until both a balance and the proposals were seen. */
  freeZat: number | null
  /** The free figure is made of two reads; this is the OLDER of them, the time it honestly carries. */
  freeAt: number | null
  openCount: number | null
  /** The newest proposal's creation time, as a unix timestamp. */
  lastProposal: number | null
  /** When this device last read the proposals: the time the count carries. */
  proposalsAt: number | null
}

export const statusKey = (vault: string) => vaultKey('status', vault)
const key = statusKey
/** A private vault's amounts, in this tab only. */
const memory = new Map<string, Amounts>()

/** A number from storage, or nothing: a hand-edited record must not put NaN on the screen. */
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function read(vault: string): Stored | null {
  try {
    const raw = localStorage.getItem(key(vault))
    if (!raw) return null
    const d = JSON.parse(raw) as Record<string, unknown> | null
    if (!d || typeof d !== 'object') return null
    return {
      private: d.private === true,
      totalZat: num(d.totalZat), spendableZat: num(d.spendableZat), heldZat: num(d.heldZat),
      balanceAt: num(d.balanceAt), openCount: num(d.openCount), lastActivity: num(d.lastActivity), proposalsAt: num(d.proposalsAt),
    }
  } catch { return null }
}
function write(vault: string, s: Stored) {
  try { localStorage.setItem(key(vault), JSON.stringify(s)) } catch { /* a device that cannot keep it shows nothing */ }
}

const isPrivate = (vault: string) => !!readSecretFor(vault)
const now = () => Math.floor(Date.now() / 1000)
const timesOf = (s: Stored): Times => ({ balanceAt: s.balanceAt, openCount: s.openCount, lastActivity: s.lastActivity, proposalsAt: s.proposalsAt })

/** Keeps the amounts where they may live: in storage for an open vault, in memory for a private one.
 *  Nothing when the vault was removed from this browser since the read began (`kept`, taken before it). */
function keep(vault: string, amounts: Amounts, times: Times, kept: Kept) {
  if (!kept()) return
  const prev = read(vault) ?? {}
  // Private if this tab holds the secret OR the record already says so: once a vault was private,
  // a read in a tab that has not unlocked it never writes its amounts.
  if (isPrivate(vault) || prev.private) {
    memory.set(vault, { ...(memory.get(vault) ?? {}), ...amounts })
    write(vault, { ...timesOf(prev), ...times, private: true })
  } else {
    write(vault, { ...prev, ...amounts, ...times })
  }
}

export function rememberBalance(vault: string, bal: { total_zat?: number | null; spendable_zat?: number | null } | null, kept: Kept): void {
  if (!bal || bal.total_zat == null) return
  keep(vault, { totalZat: bal.total_zat, spendableZat: bal.spendable_zat ?? bal.total_zat }, { balanceAt: now() }, kept)
}

export function rememberProposals(vault: string, proposals: readonly Proposal[] | null, kept: Kept): void {
  if (!proposals) return
  const last = proposals.reduce<number>((m, p) => Math.max(m, p.created_at ?? 0), 0)
  // Open is the desk's own rule (`isOpen`): a proposal past its deadline on this clock is not open.
  // The reservation includes each proposal's fee estimate, which needs the wasm. Called before it is
  // ready the estimator throws: then the reservation is unknown, and an unknown one is WRITTEN as
  // unknown (explicit undefined, which also clears an older figure) so the list shows no free amount
  // rather than one that includes held money.
  let estimate: ReturnType<typeof readFeeEstimator> = null
  try { estimate = readFeeEstimator() } catch { /* wasm not ready: unknown */ }
  keep(vault, { heldZat: reservedZatOf(proposals, estimate) ?? undefined },
    { openCount: proposals.filter(isOpen).length, lastActivity: last || undefined, proposalsAt: now() }, kept)
}

/** What this device last saw of the vault, or null when it never read it here. */
export function vaultStatus(vault: string): VaultStatus | null {
  const s = read(vault)
  if (!s || (s.balanceAt == null && s.proposalsAt == null)) return null
  const amounts: Amounts = s.private ? (isPrivate(vault) ? memory.get(vault) ?? {} : {}) : s
  const both = amounts.totalZat != null && amounts.spendableZat != null && amounts.heldZat != null && s.balanceAt != null && s.proposalsAt != null
  return {
    freeZat: both ? balanceParts(amounts.totalZat!, amounts.spendableZat!, amounts.heldZat!).freeZat : null,
    freeAt: both ? Math.min(s.balanceAt!, s.proposalsAt!) : null,
    openCount: s.openCount ?? null,
    lastProposal: s.lastActivity ?? null,
    proposalsAt: s.proposalsAt ?? null,
  }
}

/** Whether the card shows a free amount: the one rule for it, read by the badge and by the list's
 *  Reveal/Hide, which appears only where there is an amount to hide (#1048). */
export function hasFree(st: VaultStatus | null): st is VaultStatus & { freeZat: number; freeAt: number } {
  return !!st && st.freeZat !== null && st.freeAt !== null
}

/** The one time the card carries: the amount's when the amount is shown (the older of its two reads),
 *  the proposals read otherwise. The read line, the grey and every badge follow it, so a card with no
 *  amount on it (a private vault not unlocked here) ages by the read it does show. */
export function readAt(st: VaultStatus, amountShown: boolean): number | null {
  return amountShown ? st.freeAt : st.proposalsAt
}

/** Past a day, by that one time. */
export function readIsStale(at: number, nowSec: number = now()): boolean {
  return at < nowSec - 86_400
}

export function openBadgeKey(n: number): string {
  return n === 0 ? 'vaults.badgeNoOpen' : n === 1 ? 'vaults.badgeOpenOne' : 'vaults.badgeOpen'
}

/** Called by `clearVaultTraces` when the vault is removed from this device. */
export function forgetStatus(vault: string): void {
  memory.delete(vault)
  try { localStorage.removeItem(key(vault)) } catch { /* nothing to forget */ }
}
