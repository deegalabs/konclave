// Client for the local bridge (`konclave serve`, ADR-0004). Same-origin `/api/*` in
// production (the bridge serves this bundle); proxied to :4762 in `npm run dev`.
//
// Every call degrades gracefully: on any failure it returns `null` so screens fall back
// to their static placeholder and still render (useful in dev without the backend, and
// resilient if the local daemon is momentarily down).

import { MEMO_TOO_LONG } from './memo'
import { COORDINATOR_CODE_KEYS, SEAT_REQUIRED } from './conclude-registration'
import { SETTLED } from './ledger-state'
import { rememberBalance, rememberProposals } from './vault-status'
import { recordRead, classifyRead, lastReadFailure, type ReadFailureInfo } from './read-failure'
import type { TFn } from './i18n'
import type { EpochEnding, EpochReason, TooLarge } from './send-outcome'
import {
  NET_AT_LOAD,
  helperHealth,
  getVault as netGetVault,
  vaultBalance as netVaultBalance,
  WALLET_BUSY,
  type WalletBusy,
  listProposals as netListProposals,
  createProposal as netCreateProposal,
  createPayroll as netCreatePayroll,
  lastHelperPostFailure,
  type HelperPostFailure,
  TOO_MANY_ACTIONS,
  voteProposal as netVote,
  listMembers as netListMembers,
  renameMember as netRenameMember,
  listTransactions as netListTransactions,
  type WalletTx,
  type Proposal as NetProposal,
} from './helper'
import { fmtZecExact, zatToZec, parseZecToZat } from './format'
import type { FailureCode } from './background-session'
import { listVaults, updateVaultMeta, recordChangeReceiver, vaultIsFinished } from './storage'
import { readLocal, updateLocal, discardUnreadable, REFUSE, whileKept } from './vault-local'
import { getUnlockedShare, rewriteUnlockedShare } from './session'
import { signGovernanceWrite, type WriteProof } from './device-key'
import { ensureWasm } from './wasm-ready'
import { decodeBundle } from './signing'
import { addressText } from './approved-payment'
import { OWN_VAULT_ERROR, ownAddressFor } from './own-address'
import { mustCompareCode, protocolOfRecord, verifiedAddress } from './creation-protocol'
import { PAYROLL_TITLE_MAX } from './proposal-name'
import type { Stance } from './stance'

export type Member = { name: string; pubkey: string }

export type Vault = {
  id: string
  name: string
  threshold: number
  total: number
  members: number
  member_list: Member[]
  group_pubkey: string
  /** The address members deposit to. On the hosted path it is the one this device recorded for the
   *  vault; the coordinator's answer only while the record has none (it is then recorded); and `''`
   *  on a device with no record of the vault (A9, #610 review). */
  orchard_address: string
  /** The coordinator answered with an address other than the one this device recorded. The screens
   *  keep showing the recorded one; Receive says why. Absent on the local-bridge path. */
  served_address_differs?: boolean
  // ufvk is intentionally NOT sent by the bridge (it decrypts the whole tx graph + memos).
  server_url?: string
  locked?: boolean
  // #388: whether this vault holds the per-vault secret S (reads + signing room gated). undefined
  // when unknown (e.g. a bridge/local vault); false = a legacy/open vault a leaked id can read.
  secured?: boolean
  /** Creation not finished on this device: no address, and a warning not to fund it. */
  pending?: boolean
  /** Hosted path: whether the coordinator's member list was read. `false` when the names come from
   *  this device's own roster or are placeholders (#315). Absent on the local-bridge path. */
  members_read?: boolean
  /** Protocol 3: the coordinator's list of names is not this device's. */
  roster_differs?: boolean
  /** This device's own list, by seat, when it differs: a label says who a seat is by this one. */
  own_members?: string[]
  /** Protocol 3: why there is no address to show yet. */
  address_gate?: 'waiting' | 'refused' | 'compare'
  /** Protocol 3: the code to compare before the address is shown. */
  viewing_code?: string
}

export type Proposal = {
  id: string
  vault_id: string
  kind: 'payment' | 'payroll'
  state: string
  proposer: string
  value_zat: number
  value_zec: string
  memo?: string
  /** A payroll's own name on the web path (#296). Shown through `proposalName`, never as approved (#567). */
  title?: string
  to_address?: string
  is_public: boolean
  expiry_unix?: number
  created_at?: number
  txid?: string
  /** Every recorded name, for the record only: who COUNTS is in `stances` (#575). */
  approvals: string[]
  refusals: string[]
  /** The approvals the coordinator counts (seats, signed once the vault requires it), never a name
   *  count; null when the coordinator is older than the count and did not say (#575): shown as a dash. */
  approvals_count: number | null
  /** Each seat's stance and whether it counts. Read through `stance.ts`. */
  /** null when the coordinator is older than #575 and did not say: nobody is shown as pending and no
   *  vote is offered (a vote cannot be told from a first one), never an empty list. */
  stances: Stance[] | null
  /** How many outputs it pays: 1 for a payment, the line count for a payroll (#1017). What the fee
   *  estimate takes. Absent or null means it could not be read, and a reader must treat it as
   *  unknown (`proposalCostZat` answers null), never as 1. */
  destinations?: number | null
  /** Desktop bridge only: a send of this payment is on record on this device and was not settled, so
   *  it may already be on the network. `txid` is null when the record has none; `unreadable` when the
   *  record cannot be read at all. Read through `sendPendingOf` in desk.ts and nowhere else. */
  send_pending?: { txid: string | null; unreadable: boolean; directory?: boolean }
}

export type Balance = {
  configured: boolean
  chain_tip_height?: number
  total_zat?: number
  total_zec?: string
  spendable_zat?: number
  spendable_zec?: string
  pending_zat?: number
  pending_zec?: string
  /** The two shielded pools, separately (#427).
   *
   *  `spendable_zat` is their SUM, and the sum is a promise the builder cannot always keep: a single
   *  payment is built from ONE pool whenever one covers it, and crosses pools only when neither
   *  does - which the signing bridge then refuses. So a payment landing between "more than the
   *  larger pool" and "no more than the total" is accepted, approved by a quorum, and dies at
   *  signing. Screens gate on these to stop offering money that cannot be spent in one payment.
   *
   *  Both backends have always emitted them; this type simply never carried them. Absent means an
   *  older helper that predates the Ironwood pool, which is by construction a single-pool vault. */
  orchard_spendable_zat?: number
  ironwood_spendable_zat?: number
}

// One key at a time, never the env object: an object would be inlined whole, with every variable
// the host adds, and the build would stop being reproducible (#605, src/env-reads.test.ts).
const BASE: string = import.meta.env.VITE_API_BASE ?? ''

// Browser-native mode (Etapa 3 convergence): when a hosted blind helper is configured, the PWA
// screens (Dashboard / Proposals / Ledger) read the SELECTED /net vault from the helper instead of
// the local bridge, so the same polished app operates the browser-born vault.
const NET = NET_AT_LOAD
/** True when the app operates a browser-native vault via the hosted helper. Screens use it to
 *  open the signing panel (the share lives on this device) instead of a server-side ceremony. */
export const IS_NET = NET

/** Map a helper proposal state to the lowercase states the PWA screens expect. */
export function netState(s: string): string {
  return s === 'pending' ? 'awaiting' : s === 'refused' ? 'rejected' : s
}

/** Adapt a helper `Proposal` into the PWA's `Proposal` shape. */
export function mapNetProposal(p: NetProposal): Proposal {
  return {
    id: p.id,
    vault_id: p.vault_id,
    kind: p.kind === 'payroll' ? 'payroll' : 'payment',
    state: netState(p.state),
    proposer: p.proposer,
    value_zat: p.amount_zat,
    value_zec: zatToZec(p.amount_zat),
    memo: p.memo ?? undefined,
    title: p.title ?? undefined,
    to_address: p.to,
    is_public: classifyAddress(p.to) !== 'unified',
    expiry_unix: p.expiry_unix || undefined,
    created_at: p.created_at_unix,
    txid: p.txid ?? undefined,
    approvals: p.approvals,
    refusals: p.refusals,
    // #575: the coordinator's count of seats, not the length of a list of names. A coordinator older
    // than the field says nothing, and the app shows a dash rather than a 0 or a count of names.
    approvals_count: p.approvals_counted ?? null,
    stances: p.stances ?? null,
    destinations: p.kind === 'payroll' ? (p.lines?.length ? p.lines.length : undefined) : 1,
  }
}

// Per-session CSRF token, injected into index.html by the local bridge (window.__KONCLAVE_SESSION__).
// Sent back on state-changing requests so a cross-site page cannot drive the vault. Reads are
// protected by the bridge's Host gate + the browser same-origin policy, so they don't carry it.
const SESSION: string =
  (typeof window !== 'undefined' && (window as { __KONCLAVE_SESSION__?: string }).__KONCLAVE_SESSION__) || ''
function postHeaders(): Record<string, string> {
  return { 'Content-Type': 'application/json', 'X-Konclave-Session': SESSION }
}

// Which vault the UI is inside, and the guard a screen asks before it acts: `shown-vault.ts`.
export { setSelectedVault, getSelectedVault, clearSelectedVault, shownVault, vaultQuery } from './shown-vault'
import { destinationCode, destinationRefusalKey, isRefusalCode, type AddressRefusal } from './destination'
import { DESTINATION_EXPIRED, destinationExpiredOf, destinationExpiredText, type DestinationExpired } from './destination-expired'
import { getSelectedVault, refusalError, refusalFromError, refusalKey, shownVault, vaultQuery } from './shown-vault'
const refusedVault = (s: { gone?: true }): CreateResult => ({ ok: false, error: refusalError(s) })
/** The sentence for a refused write that names no payment (a person, a vote, a name); null for any other error. */
export function vaultRefusalText(t: TFn, error: string | undefined): string | null {
  // #1231: a payee save that names the vault's own address, worded as the payment screen words it.
  if (error === OWN_VAULT_ERROR) return t('payment.toOwnVault')
  const r = refusalFromError(error)
  return r ? t(refusalKey(r, 'settings')) : null
}

/** What a stopped write to this device's people list says: a refusal first, then a removal of the
 *  vault while the write was under way, else null so the screen keeps its own sentence. */
export function vaultWriteStopText(t: TFn, error: string | undefined): string | null {
  return vaultRefusalText(t, error) ?? (error === 'storage removed' ? t('error.storageRemoved') : null)
}

/** Append `?vault=<selected>` to a path when a vault is selected. */
function withVault(path: string): string {
  const id = getSelectedVault()
  if (!id) return path
  return `${path}${path.includes('?') ? '&' : '?'}vault=${encodeURIComponent(id)}`
}

// Vaults unlocked in THIS browser session (in-memory: a reload re-locks, so the
// passphrase is asked again on every fresh entry - that is the intended behaviour).
const unlockedSession = new Set<string>()
export function markVaultUnlocked(id: string): void { unlockedSession.add(id) }
export function isVaultUnlocked(id: string): boolean { return unlockedSession.has(id) }

async function getJson<T>(path: string, timeoutMs = 4000): Promise<T | null> {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    // Not kept by the browser's cache: the bridge's reads carry the vault in the URL.
    const res = await fetch(`${BASE}${path}`, { signal: ctrl.signal, cache: 'no-store' })
    if (!res.ok) { recordRead(path, classifyRead({ status: res.status }), 'bridge'); return null }
    const data = (await res.json()) as T
    recordRead(path, null)
    return data
  } catch (error) {
    // The shape stays `null`; the reason is left where the screen can ask for it (read-failure.ts).
    recordRead(path, classifyRead({ error }), 'bridge')
    return null
  } finally {
    clearTimeout(t)
  }
}

/** True when the bridge answers `/api/health`. Lets the UI show a live/offline badge. */
export async function health(): Promise<boolean> {
  if (NET) return (await helperHealth()) !== null
  const h = await getJson<{ status?: string }>('/api/health')
  return h?.status === 'ok'
}

/** Write the helper's address into a local record that has none. Idempotent and silent.
 *
 *  Separate from `getVault` so the condition is testable without a network: the bug it repairs was
 *  a literal `address: ''` that nothing ever revisited, and the repair must not become the same
 *  kind of thing - a branch nobody can exercise. */
/** What a screen may show as this vault's deposit address, and whether the coordinator's answer may
 *  become the record. One rule, for `getVault` and its backfill: no address for a vault this device
 *  does not hold, for one whose creation has not finished, or when the coordinator holds it with
 *  another quorum than the members confirmed; otherwise the recorded address, or (once) the served
 *  one for a record that has none. */
/** Whether two rosters name the same people on the same seats, by the rule votes are counted by. */
export function sameRoster(own: string[], served: string[]): boolean {
  return own.length === served.length && own.every((n, i) => n.trim() === (served[i] ?? '').trim())
}

export function depositAddress(
  rec: { address?: string; pending?: boolean; threshold?: number; total?: number; abandoned?: string; cp?: number } | undefined,
  served: string,
  quorum: { threshold?: number; total?: number },
): { address: string; adopt: boolean } {
  if (!rec || rec.abandoned || !vaultIsFinished(rec)) return { address: '', adopt: false }
  if (rec.threshold !== undefined && (quorum.threshold !== rec.threshold || quorum.total !== rec.total)) {
    return { address: '', adopt: false }
  }
  const recorded = addressText(rec.address)
  return { address: recorded || served, adopt: !recorded && !!served }
}

export async function backfillAddress(id: string, address: string): Promise<boolean> {
  // Only text is an address: anything else written here would be the record from then on.
  if (!addressText(address)) return false
  try {
    const rec = (await listVaults()).find((v) => v.id === id)
    if (!rec || !vaultIsFinished(rec) || addressText(rec.address)) return false
    await updateVaultMeta(id, { address })
    return true
  } catch {
    return false
  }
}

export async function getVault(forId?: string): Promise<Vault | null> {
  if (NET) {
    // The vault a caller decided about, when it names one: the selection is shared between tabs and
    // can move between a caller's check and this read.
    const id = forId ?? getSelectedVault()
    if (!id) return null
    // The device's own record, read once and FIRST: it carries the vault's name, its roster, its
    // address, and the creation protocol the vault was made with, which the read below names (never
    // the app's own, so an old-flow vault opened in a new app is not handed an address).
    let rec: { receiversState?: string; viewingFingerprint?: string; codeCompared?: boolean; name?: string; roster?: string[]; address?: string; pending?: boolean; threshold?: number; total?: number; cp?: number } | undefined
    try {
      rec = (await listVaults()).find((s) => s.id === id)
    } catch { /* local-bridge mode / no on-device record */ }
    const v = await netGetVault(id)
    // An answer about any vault but the one asked for is no answer (#610 review). The signer keys its
    // share, its room, the gate's record and the send on this id, so a coordinator that named
    // another vault on this device could move the ceremony onto a vault whose quorum approved nothing.
    if (!v || v.vault_id !== id) return null

    // Members, in seat order. THREE sources, and the order matters: the helper's list, then this
    // device's own roster, then a placeholder.
    //
    // The roster used to be skipped, so any failure to read the helper's list - a 401 before the
    // vault is unlocked, an offline moment - turned every signer in the ceremony drawer into
    // "member 1", "member 2". The device knew their names the whole time: identity in this product
    // IS the name, seats are positional, and that roster is what the create/join ceremony agreed on.
    // Showing a placeholder while holding the answer is worse than a stale name.
    // The member count the members confirmed, where the device recorded it; the coordinator's otherwise.
    const total = rec?.total ?? v.total ?? 0
    const read = await netListMembers(id)
    const names = read ?? []
    const local = rec?.roster ?? []
    // Nobody can tell from here who is right, so it is said. The coordinator's list is the one votes
    // are recorded under, so it stays the one a vote reads; this device's own list is what it is held to.
    const rosterDiffers = (rec ? protocolOfRecord(rec) ?? 0 : 0) >= 3 && local.length > 0 && read !== null && read.length > 0 && !sameRoster(local, read)
    const member_list = Array.from({ length: total }, (_, i) => {
      const name =
        (names[i] && names[i].trim()) ||
        (local[i] && local[i].trim()) ||
        `member ${i + 1}`
      return { name, pubkey: name }
    })
    // The vault's real name is the one the operator chose at create/join, kept on this device.
    // Use it instead of a generic 'Networked vault' label; fall back only when there is no record.
    const vaultName = rec?.name && rec.name.trim() ? rec.name : 'Vault'
    // Heal a record written before the create screen recorded the address (#501). Those hold `''`
    // forever: `saveVault` runs only at creation, so nothing revisits them, and the device cannot
    // re-derive an address - `zcash-sign` mints it from a random `sk` it discards. The helper is the
    // only other place it exists, and this call already has it in hand.
    //
    // Fire-and-forget on purpose: it is one IndexedDB write, once, on a screen that must not wait
    // for it, and a vault that never opens a screen loses nothing it had.
    // The coordinator's answer and the record, as text or as nothing (`addressText`, the one reading
    // the money gate uses too): neither is trusted to be a string.
    const served = addressText(v.address)
    const recorded = addressText(rec?.address)
    const protocol3 = (rec ? protocolOfRecord(rec) ?? 0 : 0) >= 3
    // Protocol 3: nothing served becomes this vault's address. It shows what this device verified.
    const deposit = protocol3
      ? { address: rec ? verifiedAddress(rec) : '', adopt: false }
      : depositAddress(rec, served, { threshold: v.threshold, total: v.total })
    if (deposit.adopt) void backfillAddress(id, served)
    // Pin the vault's change receiver the first time any screen reads the vault (#281). Same shape
    // as the address backfill above and for the same reason: `saveVault` runs once at creation, so
    // a field added later reaches an existing vault only if something revisits the record.
    //
    // `recordChangeReceiver` is write-once and refuses a blank, so this is safe to call on every
    // read: the first non-empty answer wins and every later one is refused. That refusal is the
    // security property - it is what makes a helper taken over AFTER capture unable to relabel an
    // attacker's output as this vault's change. Deliberately NOT wrapped in a guard here: a second
    // copy of "only if absent" is how one rule with two implementations starts.
    const change = addressText(v.change_receiver)
    // Not for a vault whose creation has not finished, or that the coordinator holds with another
    // quorum: the same condition that withholds its address (`depositAddress`).
    if (change && deposit.address && !protocol3) void recordChangeReceiver(id, change)
    // The address every screen shows for deposits is the one this device recorded, the same one the
    // money gate treats as the vault's own (`ourReceiversFrom`). The screens used to show the
    // coordinator's answer on every load, so a coordinator taken over after creation could answer
    // with its own address and take every deposit made from Receive, with no signature involved.
    // Only a record with no address yet (#501) shows the answer, which the backfill above then makes
    // the record. Like the record itself, this trusts the coordinator's first answer: it closes the
    // door to one taken over afterwards, not to one hostile when the vault was created. A device with
    // no record at all (or whose storage failed) shows none: the answer would be trusted afresh on
    // every load, and the money gate refuses in the same state.
    return {
      id,
      name: vaultName,
      // The quorum the members confirmed, where the device recorded it; the coordinator's otherwise.
      threshold: rec?.threshold ?? v.threshold ?? 0,
      total,
      members: total,
      member_list,
      members_read: read !== null,
      roster_differs: rosterDiffers,
      own_members: rosterDiffers ? local : undefined,
      group_pubkey: id,
      orchard_address: deposit.address,
      viewing_code: protocol3 && mustCompareCode(rec) ? rec?.viewingFingerprint : undefined,
      address_gate: !protocol3 ? undefined : rec?.receiversState === 'refused' ? 'refused' : deposit.address ? undefined : mustCompareCode(rec) && vaultIsFinished(rec!) ? 'compare' : 'waiting',
      // Compared without case: an all-capitals encoding is the same address.
      served_address_differs: !!recorded && !!served && recorded.toLowerCase() !== served.toLowerCase(),
    }
  }
  const r = await getJson<{ vault: Vault | null }>(withVault('/api/vault'))
  return r?.vault ?? null
}

export async function getProposals(): Promise<Proposal[] | null> {
  if (NET) {
    const id = getSelectedVault()
    if (!id) return null
    const kept = whileKept(id) // taken before the read: a vault removed during it is not written back
    const ps = await netListProposals(id)
    await ensureWasm() // is_public is the verdict's, read from the wasm (#1187)
    const mapped = ps ? ps.map(mapNetProposal) : null
    rememberProposals(id, mapped, kept) // what the vault list shows as the vault's situation
    return mapped
  }
  // The vault is named before the request: the selection may change while it is in flight.
  const sel = getSelectedVault()
  const kept = sel ? whileKept(sel) : null
  const r = await getJson<{ proposals: Proposal[] }>(withVault('/api/proposals'))
  const list = r?.proposals ?? null
  if (sel && kept) rememberProposals(sel, list, kept)
  return list
}

/** The vault's balance, or WALLET_BUSY when the coordinator's wallet is in use and the read did
 *  not wait (a screen keeps its last figure and says why), or null when there is none. */
export async function readBalance(
  /** The vault to read. The signing panel passes the signer's own, as with `getProposalDetail`. */
  vaultId?: string,
): Promise<Balance | null | WalletBusy> {
  if (NET) {
    const id = vaultId ?? getSelectedVault()
    if (!id) return null
    const kept = whileKept(id)
    const b = await netVaultBalance(id)
    if (b === WALLET_BUSY) return b
    if (!b) return null
    // Since NU6.3 the spendable funds live in the Ironwood pool. Use the helper's combined
    // shielded_spendable_zat (Orchard + Ironwood); fall back to orchard-only for an older helper.
    const spendable = b.shielded_spendable_zat ?? b.orchard_spendable_zat
    rememberBalance(id, { total_zat: b.total_zat, spendable_zat: spendable }, kept) // for the vault list
    return {
      configured: true,
      total_zat: b.total_zat,
      total_zec: zatToZec(b.total_zat),
      spendable_zat: spendable,
      spendable_zec: zatToZec(spendable),
      chain_tip_height: b.chain_tip_height,
      // Carried through rather than collapsed (#427). This adapter is where the per-pool split was
      // lost: both backends emit it and `HelperBalance` declares it, and everything downstream saw
      // one number because these two lines were missing.
      orchard_spendable_zat: b.orchard_spendable_zat,
      ironwood_spendable_zat: b.ironwood_spendable_zat,
    }
  }
  // The vault is named before the request: the selection may change while it is in flight.
  const sel = vaultId ?? getSelectedVault()
  const kept = sel ? whileKept(sel) : null
  const bal = await getJson<Balance>(vaultId ? vaultQuery('/api/balance', vaultId) : withVault('/api/balance'))
  if (sel && kept) rememberBalance(sel, bal, kept)
  return bal
}

/** `readBalance`, with a busy wallet read as null: for the screens that already keep their last
 *  figure when a read brings nothing (the proposal page, the signing panel). */
export async function getBalance(vaultId?: string): Promise<Balance | null> {
  const b = await readBalance(vaultId)
  return b === WALLET_BUSY ? null : b
}

/** Shorten an address for display: `u1vjgx…d406dr`. */
// shortAddr moved to format.ts (display formatting belongs there, not in the transport client);
// re-exported so existing `import { shortAddr } from '../api'` call sites keep working.
export { shortAddr } from './format'

// ---- writes ----

export type NewProposal = {
  proposer: string
  to_address: string
  value_zec: string
  memo?: string
}

export type CreateResult =
  | { ok: true; proposal: Proposal }
  | { ok: false; error: string; detail?: string; tooLarge?: TooLarge; expired?: DestinationExpired }

/** POST a new payment proposal. Returns a typed success or a readable error. */
/** The #288 proof for a governance write, when this device can make one.
 *
 *  Signing must never take away the ability to act: a locked device, or one that does not hold this
 *  vault's share, returns `undefined` and the write goes unsigned. The helper still accepts that
 *  while the vault has no registered write key (ADR-0011 D5), so nobody is blocked by this arriving
 *  - only by their vault having migrated while their device has not unlocked.
 *
 *  One function rather than the same twelve lines at each call site: there are four writes now
 *  (vote, rename, propose, send), and this repo's dominant defect is one rule written several times
 *  with only some copies updated.
 */
export async function writeProof(
  vaultId: string,
  action: 'approve' | 'refuse' | 'rename' | 'propose' | 'send',
  target: string,
): Promise<WriteProof | undefined> {
  const share = getUnlockedShare(vaultId)
  if (!share) return undefined
  try {
    // `signGovernanceWrite` calls into WASM, and nothing on a proposal screen had loaded it. The
    // call threw, the catch below swallowed it, the vote went out unsigned, and the helper answered
    // "this vault requires a signed vote" - which is true and tells the member nothing they can act
    // on. #483 put loading in one place for exactly this reason; signing was the path that still
    // had none.
    await ensureWasm()
    const b = decodeBundle(share)
    return signGovernanceWrite(b.keyPackage, vaultId, action, target, b.seat)
  } catch (e) {
    // Still non-fatal - an unsigned write is refused by a migrated vault and accepted by an open
    // one, which is the right shape - but no longer INVISIBLE. A silent catch here cost a live
    // vault an afternoon, because the failure was indistinguishable from a locked device.
    console.error('[konclave] could not sign a governance write', { action, vault: vaultId.slice(0, 8), error: e instanceof Error ? e.name : 'error' })
    return undefined
  }
}

/** Who this device writes as in a vault, for a write that carries a name (#591). */
export type ActingAs =
  | { ok: true; seat: number; name: string }
  | { ok: false; why: ActingWhy }

/** Why `actingAs` cannot name this device's seat. `no-record` is the local bridge only, for a vote. */
export type ActingWhy = 'locked' | 'list-unread' | 'no-seat-name' | 'no-record'

/** The sentence for each reason `actingAs` can refuse (the screens and `humanError` both read it). */
export const ACTING_KEYS: Record<ActingWhy, string> = {
  locked: 'payment.actingLocked',
  'list-unread': 'payment.actingListUnread',
  'no-seat-name': 'payment.actingNoSeatName',
  'no-record': 'payment.actingNoRecord',
}

/** The ONE answer to "who does this device propose as in this vault": the name the coordinator
 *  serves for the seat the unlocked share holds, which is the rule it checks the write against
 *  (`seat_acts_as`). Read at send time, and the same seat signs the proof.
 *
 *  Never another member's name. Not the first member, not `myName` (a label that can be stale), not
 *  this device's own roster, and not the `member N` placeholder: it reads the coordinator's SERVED
 *  list, raw, and a seat it cannot name is a refusal that says why. The local bridge signs no
 *  writes (ADR-0011, 2026-09-05) and keeps its behaviour, here and nowhere else: its own record's
 *  name, else the first member for a proposal. A VOTE on the bridge takes only the record's name: a
 *  device with no record of the vault holds no seat in it and votes for nobody (#119, #660). */
export async function actingAs(vaultId: string, write: 'propose' | 'vote' = 'propose'): Promise<ActingAs> {
  if (!NET) {
    let mine: string | undefined
    try { mine = (await listVaults()).find((s) => s.id === vaultId)?.myName } catch { /* no record */ }
    if (write === 'vote' && !(mine ?? '').trim()) return { ok: false, why: 'no-record' }
    const name = (mine ?? (await getVault())?.member_list?.[0]?.name ?? '').trim()
    return name ? { ok: true, seat: 0, name } : { ok: false, why: 'no-seat-name' }
  }
  const share = getUnlockedShare(vaultId)
  if (!share) return { ok: false, why: 'locked' }
  let seat: number
  try { seat = decodeBundle(share).seat } catch { return { ok: false, why: 'locked' } }
  const served = await netListMembers(vaultId)
  if (served === null) return { ok: false, why: 'list-unread' }
  // Compared by the coordinator at the edges only (`member_key` trims); nothing else is normalised.
  const name = typeof served[seat - 1] === 'string' ? served[seat - 1]!.trim() : ''
  return name ? { ok: true, seat, name } : { ok: false, why: 'no-seat-name' }
}

/** The proof for a proposal or a vote under `who`'s name, or `null` when the device now holds another
 *  seat than the one the name was read for (the share changed between the two reads). Then nothing is
 *  sent: an unsigned write is accepted by a vault without signed actions, under a name this seat does
 *  not hold. `undefined` is "could not sign" as ever (`writeProof`), which is not this case. */
async function seatProof(vaultId: string, who: { seat: number; name: string }, action: 'propose' | 'approve' | 'refuse', target: string): Promise<{ proof: WriteProof | undefined } | null> {
  const share = getUnlockedShare(vaultId)
  let held: number | undefined
  try { held = share ? decodeBundle(share).seat : undefined } catch { held = undefined }
  if (held !== who.seat) return null
  return { proof: await writeProof(vaultId, action, target) }
}
const proposeProof = (vaultId: string, who: { seat: number; name: string }) => seatProof(vaultId, who, 'propose', who.name)

/** What a refused payment or payroll proposal reads as, from the coordinator's failure. ONE reading for
 *  both callers (#575): the second caller missing a branch is how a refusal ends up untranslated. */
export function proposalFailure(f: HelperPostFailure | null): CreateResult & { ok: false } {
  if (f?.status === 401) return { ok: false, error: 'write not authorized' }
  // #575: two seats share the proposer's name and the proposal did not say which seat it is.
  if (f?.status === 400 && f.code === SEAT_REQUIRED) return { ok: false, error: 'seat required' }
  // #821: too large to sign. The two counts travel with it, since the message is made of them.
  if (f?.tooLarge) return { ok: false, error: f.error ?? TOO_MANY_ACTIONS, tooLarge: f.tooLarge }
  // #1053: the library refused an address for its expiry. Worded from which way and which line.
  if (f?.expired) return { ok: false, error: DESTINATION_EXPIRED, detail: f.error, expired: f.expired }
  // #1187: a refused destination travels as its case, which `humanError` words by code. The
  // coordinator's sentence stays as the detail.
  if (f?.reason && (isDestinationReason(f.reason) || f.reason === MEMO_TOO_LONG)) return { ok: false, error: f.reason, detail: f.error }
  // The coordinator's own sentence, which names the real cause. `humanError` translates the ones
  // it recognises and shows the rest verbatim, which is still better than a wrong translation.
  if (f?.error) return { ok: false, error: f.error }
  return { ok: false, error: 'proposal rejected', detail: 'the coordinator did not say why' }
}

export async function createProposal(vaultId: string, input: NewProposal): Promise<CreateResult> {
  // Before any await: the vault the screen showed, or nothing is sent. `id` is the only one used below.
  const shown = shownVault(vaultId)
  if (!shown.ok) return refusedVault(shown)
  const id = shown.id
  if (NET) {
    const zat = parseZecToZat(input.value_zec)
    if (zat == null || zat <= 0) return { ok: false, error: 'invalid amount' }
    // The name and the proof come from one reading of the seat, taken now. The screen's name is only
    // what it showed (#591).
    const who = await actingAs(id)
    if (!who.ok) return { ok: false, error: 'proposer unresolved', detail: who.why }
    const signed = await proposeProof(id, who)
    if (!signed) return { ok: false, error: 'proposer unresolved', detail: 'locked' }
    const p = await netCreateProposal({
      vault: id,
      proposer: who.name,
      to: input.to_address,
      amountZat: zat,
      memo: input.memo,
      // Bound to the proposer's name, which the helper checks against the signing seat (#288).
      proof: signed.proof,
    })
    await ensureWasm()
    if (p) return { ok: true, proposal: mapNetProposal(p) }
    // EVERY failure used to be reported as `invalid address`, whatever went wrong: a locked device
    // that could not sign the write, a vault that could not afford the amount, a coordinator that
    // was restarting. The member was told to check an address that was fine, which on a money
    // screen is worse than saying nothing, because it sends them to fix something that is not
    // broken and hides the thing that is.
    //
    // This is the SAME defect #509 fixed for the vote, in the other caller: `postJson` collapses
    // every failure to `null` and the caller invents a reason. The machinery #509 built to stop
    // that is right here and was simply not used. One rule, two callers, one of them fixed.
    return proposalFailure(lastHelperPostFailure())
  }
  try {
    const res = await fetch(`${BASE}${vaultQuery('/api/proposals', id)}`, {
      method: 'POST',
      headers: postHeaders(),
      body: JSON.stringify(input),
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (res.status === 201) return { ok: true, proposal: data as unknown as Proposal }
    return bridgeFailure(data, res.status)
  } catch (e) {
    return { ok: false, error: 'no connection', detail: String(e) }
  }
}

/** What kind of destination an address is, from the seal's verdict (#1187), the one the coordinator
 *  and the bridge read. `refused` is an address that decodes and that no vault can pay (another
 *  network, a TEX or Sprout address, a unified address with no receiver the vault sends to);
 *  `unknown` is not a Zcash address; `checking` is the reader not loaded yet. */
export type AddressKind = 'unified' | 'sapling' | 'transparent' | 'refused' | 'unknown' | 'checking'
export function classifyAddress(addr: string): AddressKind {
  const c = destinationCode(addr)
  if (c === null) return 'checking'
  if (c === 'shielded') return 'unified'
  if (c === 'transparent') return 'transparent'
  if (c === 'sapling_destination') return 'sapling'
  if (c === 'invalid_address') return 'unknown'
  return 'refused'
}

/** A refused answer of the local bridge. A refused destination travels as its case (#1187), which
 *  `humanError` words by code, as it does the coordinator's; anything else keeps its error word. */
export function bridgeFailure(data: Record<string, unknown>, status: number): { ok: false; error: string; detail?: string; expired?: DestinationExpired } {
  // #1053: the bridge answers an expired destination as the coordinator does.
  const expired = destinationExpiredOf(data)
  if (expired) return { ok: false, error: DESTINATION_EXPIRED, detail: data.error as string, expired }
  if (isDestinationReason(data.reason)) return { ok: false, error: data.reason, detail: data.detail as string }
  return { ok: false, error: (data.error as string) ?? `HTTP ${status}`, detail: data.detail as string }
}

/** This device's reader of addresses is not loaded yet: nothing was decided about the address. */
export const CHECKING_ADDRESS = 'checking address'

/** The coordinator's code for a transparent-only destination it will not pay (`SendReject::reason`). */
export const TRANSPARENT_DESTINATION = 'transparent_destination'
/** A destination refusal's code, as the coordinator and the bridge send it in `reason`. */
export function isDestinationReason(r: unknown): r is string {
  return isRefusalCode(r) || r === TRANSPARENT_DESTINATION
}

/** Why the vault cannot pay this address, or null. ONE rule for the payment and the payroll line
 *  (#294), read from the seal's verdict (#1187), so the screen refuses what the coordinator refuses
 *  and by the same name. The hosted coordinator pays only an address with an Orchard receiver, so on
 *  the web a transparent one is refused too; the local bridge pays a transparent one as a warned
 *  public payment. With `isOwn`, the vault's own address is refused too (#691). */
export function addressRefusal(addr: string, net: boolean = NET, isOwn?: (addr: string) => boolean): AddressRefusal | null {
  const c = destinationCode(addr)
  if (c === null) return 'checking'
  if (c !== 'shielded' && c !== 'transparent') return c
  if (c === 'transparent' && net) return 'transparent'
  // #691: the vault's own address, which the signing gate reads as change and refuses at the last
  // step. The test comes from `useOwnAddress` (own-address.ts), the gate's receivers and comparison.
  if (isOwn?.(addr)) return 'own'
  return null
}

/**
 * Turn a backend error (code + technical detail) into a clear, actionable message via i18n
 * (§6.11 "human-readable errors"). Matches on the backend's English error CODES; returns a
 * localized message. Keeps the raw detail only as a last resort.
 */
/**
 * A coarse reason a failure can be told to the OTHER devices. Never the message: that names the
 * vault's balance, and the relay reads every body it carries. This says enough for each device to
 * write its own sentence, and tells the relay nothing the silence after a failed ceremony would not.
 */
export function errorCode(error?: string, detail?: string): FailureCode {
  const s = `${error ?? ''} ${detail ?? ''}`.toLowerCase()
  if (s.includes('insufficient') || s.includes('funds')) return 'funds'
  if (s.includes('over capacity') || s.includes('restarting') || s.includes('http 5')) return 'coordinator'
  if (s.includes('timed out') || s.includes('signature') || s.includes('share') || s.includes('relay')) return 'ceremony'
  return 'unknown'
}

/**
 * How many confirmations a note needs before the wallet will spend it: ZIP 315's counts, which the
 * vault's build names in konclave-signer (`vault_confirmations`, #870) and which are also
 * zcash_client_backend's default, the one the wallet's balance read uses (we never pass
 * `--min-confirmations`). A test in konclave-signer fails if these two numbers and its own differ.
 *
 * There are two numbers, and the difference is worth showing: money that arrived from OUTSIDE is
 * untrusted and waits 10; the change from the vault's own payment is trusted and waits 3.
 */
export const CONFIRMATIONS_UNTRUSTED = 10
export const CONFIRMATIONS_TRUSTED = 3

/** The message for a refusal a network upgrade is behind, decided by the coordinator's structured
 *  `reason` (and `held_until`), never by its English text: the text is a draft that will change, and a
 *  screen that read it would silently fall back to a raw sentence the day it did (#638). */
export const EPOCH_KEYS: Record<EpochReason, string> = {
  hold: 'error.upgradeHold',
  crossing_hold: 'error.upgradeHoldCrossing',
  not_updated: 'error.coordinatorNotUpdated',
  needs_new_signature: 'error.needsNewSignature',
}
/** The key and variables of an epoch ending's message (shared by the panel, which translates through
 *  `t`, and /net, which has both dictionaries). */
export function epochMessage(e: EpochEnding): { key: string; vars?: Record<string, number> } {
  if (e.reason === 'needs_new_signature' && e.heldUntil !== undefined) return { key: 'error.fundsHeldUntil', vars: { height: e.heldUntil } }
  return { key: EPOCH_KEYS[e.reason] }
}

/** The message for a payment or payroll too large to be signed in one go (#821), with its remedy:
 *  smaller payrolls for a payroll (its lines or the many small amounts the vault pays it from can be
 *  the cause, and splitting answers both), a smaller amount or several payments for a payment. No
 *  line count is promised, because how many lines fit depends on the vault and its funds. */
export function tooLargeText(t: TFn, tl: TooLarge): string {
  const vars = { actions: tl.actions, max: tl.max }
  return tl.plan === 'payroll' ? t('error.tooLargePayroll', vars) : t('error.tooLargePayment', vars)
}

/** A real send whose answer never came back: it may have reached the network. */
export const SEND_UNCLEAR = 'send unclear'

/** An expired-address refusal with what the words need: how many lines the request had, and the
 *  label of a line when the screen holds them. */
export interface ExpiredRefusal {
  refusal: DestinationExpired
  lines: number
  labelOf?: (line: number) => string | undefined
}

export function humanError(t: TFn, error?: string, detail?: string, tooLarge?: TooLarge, expired?: ExpiredRefusal): string {
  // Before every rule that reads the detail: a real send with no answer has its own wording.
  if (error === SEND_UNCLEAR) return t('error.sendUnclear')
  // #821. Before every rule that reads text: the counts are the message, and its detail must never be
  // mistaken for another refusal.
  if (tooLarge) return tooLargeText(t, tooLarge)
  // #1053. Before every rule that reads text: which way the address expired, and on which line.
  if (expired) return destinationExpiredText(t, expired.refusal, expired.lines, expired.labelOf)
  if (error === DESTINATION_EXPIRED) return t('error.destinationExpired')
  const refused = refusalFromError(error)
  if (refused) return t(refusalKey(refused, 'payment'))
  // #1187: a refused destination, by the seal's code, before any rule that reads text. A valid
  // address the vault cannot pay is never worded as an invalid one.
  if (isRefusalCode(error)) return t(destinationRefusalKey(error, 'error'))
  if (error === TRANSPARENT_DESTINATION) return t(destinationRefusalKey('transparent', 'error'))
  // #294: by its code, before the text rules below, one of which words a memo as a public address's.
  if (error === MEMO_TOO_LONG) return t('error.memoTooLong')
  if (error === CHECKING_ADDRESS) return t(destinationRefusalKey('checking', 'error'))
  // #591, #660: this device could not say whose name it proposes or votes under; the reason is the message.
  if (error === 'proposer unresolved' && detail && detail in ACTING_KEYS) return t(ACTING_KEYS[detail as keyof typeof ACTING_KEYS])
  if ((error ?? '').toLowerCase() === TOO_MANY_ACTIONS) return t('error.tooLarge')
  const e = (error ?? '').toLowerCase()
  const d = (detail ?? '').toLowerCase()
  const has = (s: string) => e.includes(s) || d.includes(s)

  // #296. The coordinator's two refusals of a payroll's name, before any rule that reads looser
  // words (a "control character" must not read as anything else).
  if (has('payroll title is longer than')) return t('payroll.errTitleTooLong', { max: PAYROLL_TITLE_MAX })
  if (has('payroll title contains')) return t('payroll.errTitleChars')

  // The engine reports the two figures that decide it. Pass them through: "the vault has X and this
  // needs Y" is actionable, where a generic "insufficient funds" leaves you guessing by how much -
  // and the gap is usually the fee, which is exactly the part nobody can compute in their head.
  // The helper now refuses an unfundable proposal up front (422) with the figures already parsed,
  // so prefer those; the regex below still reads them out of a raw engine error further down the
  // path, where nobody has parsed anything yet.
  const funds = /available_zat"?\s*[:=]\s*(\d+)[\s\S]*?required_zat"?\s*[:=]\s*(\d+)/i.exec(`${error ?? ''} ${detail ?? ''}`)
    ?? /available:\s*Zatoshis\((\d+)\)[\s\S]*?required:\s*Zatoshis\((\d+)\)/i.exec(`${error ?? ''} ${detail ?? ''}`)
  if (funds) {
    const have = Number(funds[1]), need = Number(funds[2])
    if (Number.isFinite(have) && Number.isFinite(need)) {
      // Exact, not rounded: the gap between the two is the whole point of the message.
      return t('error.insufficientExact', { have: fmtZecExact(have / 1e8), need: fmtZecExact(need / 1e8) })
    }
  }
  if (has('insufficient') || has('saldo')) return t('error.insufficient')
  // A client-side fetch failure surfaces as 'no connection' - match it BEFORE the ceremony
  // rule below, whose bare 'connection' substring would otherwise swallow it.
  if (has('no connection') || has('failed to fetch')) return t('error.noConnection')
  if (e === 'send failed' || has('connection') || has('frostd') || has('transport') || has('refused') || has('timed out'))
    return t('error.ceremony')
  if (has('signature') || has('apply_signature') || has('share')) return t('error.share')
  if (has('expiry') || has('expired') || e === 'expired') return t('error.expired')
  if (e === 'write not authorized') return t('error.writeNotAuthorized')
  if (has('device list cannot be read')) return t('error.devicesUnreadable')
  if (e === 'coordinator unavailable') return t('error.coordinatorUnavailable')
  // A write the coordinator stayed busy for (busy contract v1): nothing was done; try again.
  if (e === 'vault busy') return t('registration.tryAgain')
  // The coordinator's three wordings for one refusal (#568): the write carries a name that is not
  // the seat which signed it.
  if (has('you can only vote for your own seat') || has('you can only propose under your own name') || has('you can only rename your own seat'))
    return t('error.notYourSeat')
  if (has('not a member of this vault')) return t('error.notAMember')
  if (e === 'seat required') return t(COORDINATOR_CODE_KEYS[SEAT_REQUIRED])
  if (e === 'vote rejected') return t('error.voteRejected')
  if (e === 'not ready') return t('error.notReady')
  // The coordinator's own wordings, matched because they are what it actually sends. Before this,
  // none of the three reached here: `payment_plan` says "this is not a valid Zcash address", and
  // the client was matching a code (`invalid address`) that only the LOCAL BRIDGE produces. So the
  // helper path fell through to the raw English at the bottom of this function.
  if (has('not a valid zcash address') || e === 'invalid address' || has('unrecognized address'))
    return t('error.invalidAddress')
  if (has('testnet address')) return t('error.wrongNetwork')
  // Distinct from "unrecognized" on purpose: the address is fine, it just cannot hold the kind of
  // money this vault sends. Telling someone to check an address they typed correctly is the defect
  // this whole block exists to end.
  if (has('cannot receive shielded')) return t('error.notOrchard')
  if (has('crosses shielded pools')) return t('error.crossesPools')
  if (e === 'invalid memo' || has('transparent')) return t('error.invalidMemo')
  if (e === 'invalid amount') return t('error.invalidAmount')
  if (e === 'proposal rejected') return t('error.proposalRejected')
  if (e === 'no vault') return t('error.noVault')
  if (e === 'storage locked') return t('error.storageLocked')
  if (e === 'storage unreadable') return t('error.storageUnreadable')
  if (e === 'storage failed') return t('error.storageFailed')
  if (e === 'storage removed') return t('error.storageRemoved')
  if (e === 'no destination') return t('error.noDestination')
  if (e === 'empty payroll' || has('payroll has no lines')) return t('error.emptyPayroll')

  // Fallback: a short detail is probably already readable; otherwise a generic message.
  if (detail && detail.length > 0 && detail.length < 140) return detail
  return error && error.length < 140 ? error : t('error.unexpected')
}

export type { WalletTx } from './helper'

/** The vault's full on-chain transaction history (newest first) for the Add-funds record. Wired on
 *  BOTH paths (#211): browser-native via the helper, local bridge via `GET /api/transactions`. */
/** The vault's transactions, or WALLET_BUSY (keep the last list), or null. */
export async function readTransactions(): Promise<WalletTx[] | null | WalletBusy> {
  if (NET) {
    const id = getSelectedVault()
    if (!id) return null
    return netListTransactions(id)
  }
  return (await getJson<{ transactions: WalletTx[] }>(withVault('/api/transactions')))?.transactions ?? null
}


/** Rename THIS device's own seat (`old` -> `next`) on the selected /net vault. The helper migrates
 *  the name across every proposal's votes (no ghost approver), and we mirror the change into the
 *  on-device record so "you" keeps pointing at the right seat. Returns the new roster or an error
 *  reason. A device may only rename the seat it holds - never another member's. */
export async function renameSelf(
  shown: string | null,
  old: string,
  next: string,
): Promise<{ members: string[] } | { error: string }> {
  if (!NET) return { error: 'not available' }
  const sv = shownVault(shown)
  if (!sv.ok) return { error: refusalError(sv) }
  const id = sv.id
  // Signed like every other governance write (#288). This was the one the app never signed: the
  // coordinator has required it since #454, so on a vault with signed actions turned on a rename
  // answered 401 every time. The target is `old\0new`, which is what the coordinator verifies.
  const res = await netRenameMember(id, old, next, await writeProof(id, 'rename', `${old}\u0000${next}`))
  if ('members' in res) {
    const nm = next.trim()
    try { await updateVaultMeta(id, { myName: nm }) } catch { /* record absent - roster still renamed */ }
    // A member's own rename is this device's own fact: its roster follows, by seat and never by name.
    try {
      const share = getUnlockedShare(id)
      const rec = (await listVaults()).find((v) => v.id === id)
      if (share && rec) {
        const roster = [...rec.roster]
        roster[decodeBundle(share).seat - 1] = nm
        await updateVaultMeta(id, { roster })
      }
    } catch { /* locked or no record: the Members screen says the lists differ */ }
    // Keep the IN-SESSION share's name in sync too: the signing panel identifies "you" from the
    // unlocked share's myName, so a stale name there makes it fail to light your seat (and fall back
    // to guessing the first seat). Patch it in place so presence stays correct after a rename.
    try {
      rewriteUnlockedShare(id, (s) => (s.myName === nm ? s : { ...s, myName: nm }))
    } catch { /* nothing unlocked this session - nothing to sync */ }
  }
  return res
}

/** Self-heal for a stale on-device name: adopt an EXISTING roster name as this device's own, WITHOUT
 *  a server rename. Used when a prior rename synced the helper (the roster shows the new name) but not
 *  this device (its record kept the old name) - so the device is "stuck" (the server rejects renaming
 *  a name it no longer has). Just points the on-device record + session share at the name that is
 *  already in the roster. No network call, no vote migration (the server side already happened). */
export async function adoptSelfName(shown: string | null, name: string): Promise<{ ok: true } | { error: string }> {
  if (!NET) return { error: 'not available' }
  const sv = shownVault(shown)
  if (!sv.ok) return { error: refusalError(sv) }
  const id = sv.id
  const nm = name.trim()
  if (!nm) return { error: 'empty name' }
  try { await updateVaultMeta(id, { myName: nm }) } catch { /* record absent */ }
  try {
    rewriteUnlockedShare(id, (s) => (s.myName === nm ? s : { ...s, myName: nm }))
  } catch { /* nothing unlocked */ }
  return { ok: true }
}

/** Every vault known to this device (for the "Meus cofres" home). In browser-native (/net) mode the
 *  vault list comes from the on-device records (listVaults in storage), NOT the blind helper, so we
 *  do not call the helper's /api/vaults here (it returns bare ids, not vaults, and 404'd on older
 *  builds - #136). The Vaults screen already merges the on-device net rows itself. */
export async function getVaults(): Promise<Vault[] | null> {
  if (NET) return null
  const r = await getJson<{ vaults: Vault[] }>('/api/vaults')
  return r?.vaults ?? null
}

/** The full ledger (all proposals, terminal states included) for the Razão screen. */
export async function getLedger(): Promise<Proposal[] | null> {
  if (NET) {
    const id = getSelectedVault()
    if (!id) return null
    const ps = await netListProposals(id)
    await ensureWasm() // is_public is the verdict's, read from the wasm (#1187)
    return ps ? ps.map(mapNetProposal) : null
  }
  const r = await getJson<{ ledger: Proposal[] }>(withVault('/api/ledger'))
  return r?.ledger ?? null
}

/** Why the last getLedger read failed, from the route it actually asked: on the web the book is the
 *  vault's proposals (/api/vault/proposals), on the local bridge it is /api/ledger. Kept beside
 *  getLedger so the route asked and the route reported cannot drift apart. */
export function ledgerReadFailure(): ReadFailureInfo | null {
  return lastReadFailure(NET ? '/api/vault/proposals' : '/api/ledger')
}

/** URL of the CSV export the browser downloads (handed to the accountant). */
export function ledgerCsvUrl(): string {
  return `${BASE}${withVault('/api/ledger.csv')}`
}

// ---- payroll ----

export type PayrollLine = {
  label?: string | null
  address: string
  value_zat: number
  value_zec: string
  memo: string
  is_public: boolean
}

export type PayrollSummary = {
  count: number
  total_zat: number
  total_zec: string
  fee_zat: number
  fee_zec: string
  total_with_fee_zec: string
}

export type PayrollPreview = {
  lines: PayrollLine[]
  errors: { row: number; reason: string }[]
  summary: PayrollSummary
}

export type NewPayrollLine = { label?: string; address: string; value_zec: string; memo?: string }

/** Parse a CSV into accepted lines + per-row errors + summary (no state change). */
export async function previewPayroll(csv: string): Promise<PayrollPreview | null> {
  try {
    const res = await fetch(`${BASE}/api/payroll/preview`, {
      method: 'POST',
      headers: postHeaders(),
      body: JSON.stringify({ csv }),
    })
    if (!res.ok) return null
    return (await res.json()) as PayrollPreview
  } catch {
    return null
  }
}

/** Create a payroll proposal (N outputs, one envelope). */
export async function createPayroll(
  vaultId: string,
  proposer: string,
  lines: NewPayrollLine[],
  description?: string,
): Promise<CreateResult> {
  const shown = shownVault(vaultId)
  if (!shown.ok) return refusedVault(shown)
  const id = shown.id
  if (NET) {
    const mapped: { label?: string; to: string; amount_zat: number; memo?: string }[] = []
    for (const l of lines) {
      const zat = parseZecToZat(l.value_zec)
      if (zat == null || zat <= 0) return { ok: false, error: 'invalid amount' }
      mapped.push({ label: l.label, to: l.address, amount_zat: zat, memo: l.memo })
    }
    const who = await actingAs(id)
    if (!who.ok) return { ok: false, error: 'proposer unresolved', detail: who.why }
    const signed = await proposeProof(id, who)
    if (!signed) return { ok: false, error: 'proposer unresolved', detail: 'locked' }
    const p = await netCreatePayroll({ vault: id, proposer: who.name, lines: mapped, title: description, proof: signed.proof })
    await ensureWasm()
    if (p) return { ok: true, proposal: mapNetProposal(p) }
    // The third caller of the same defect. The vote was fixed in #509 and the payment after it;
    // the payroll went on reporting every failure as a bad address, a refused seat included.
    return proposalFailure(lastHelperPostFailure())
  }
  try {
    const res = await fetch(`${BASE}${vaultQuery('/api/payroll', id)}`, {
      method: 'POST',
      headers: postHeaders(),
      body: JSON.stringify({ proposer, description, lines }),
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (res.status === 201) return { ok: true, proposal: data.proposal as Proposal }
    return bridgeFailure(data, res.status)
  } catch (e) {
    return { ok: false, error: 'no connection', detail: String(e) }
  }
}

/** Create a vault by DKG (5-F). Long-running: the DKG ceremony takes several seconds. */
export async function createVaultDkg(
  name: string, threshold: number, members: string[],
): Promise<{ ok: true; vault: Vault; passphrase?: string } | { ok: false; error: string; detail?: string }> {
  try {
    const res = await fetch(`${BASE}/api/vault/dkg`, {
      method: 'POST',
      headers: postHeaders(),
      body: JSON.stringify({ name, threshold, members }),
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (res.status === 201) return { ok: true, vault: data.vault as Vault, passphrase: data.passphrase as string | undefined }
    return bridgeFailure(data, res.status)
  } catch (e) {
    return { ok: false, error: 'no connection', detail: String(e) }
  }
}

/** Verify the passphrase ("palavra do cofre") of the vault NAMED by the caller (the one being unlocked,
 *  which is not always the selected one): the bridge is told that id, never the selection. */
export async function unlockVault(vaultId: string, passphrase: string): Promise<{ ok: boolean; wrong: boolean }> {
  try {
    const res = await fetch(`${BASE}${vaultQuery('/api/vault/unlock', vaultId)}`, {
      method: 'POST',
      headers: postHeaders(),
      body: JSON.stringify({ passphrase }),
    })
    if (res.ok) return { ok: true, wrong: false }
    return { ok: false, wrong: res.status === 401 }
  } catch {
    return { ok: false, wrong: false }
  }
}

/** Delete the vault a screen showed from THIS device. Locked vaults require the passphrase. The id is
 *  the caller's (checked by `shownVault`), never the selection, which could name another vault. */
export async function deleteVault(
  vaultId: string,
  passphrase?: string,
  confirmName?: string,
): Promise<{ ok: boolean; wrong: boolean }> {
  try {
    const res = await fetch(`${BASE}${vaultQuery('/api/vault/delete', vaultId)}`, {
      method: 'POST',
      headers: postHeaders(),
      body: JSON.stringify({ passphrase, confirm_name: confirmName }),
    })
    if (res.ok) return { ok: true, wrong: false }
    return { ok: false, wrong: res.status === 401 }
  } catch {
    return { ok: false, wrong: false }
  }
}

// ---- beneficiaries (address book) ----

export type Beneficiary = { id: string; name: string; address: string; memo: string; is_public: boolean }

// Browser-native (/net): the payee address-book is a per-vault convenience with NO secrets, so it
// lives ON THIS DEVICE (localStorage keyed by vault id) instead of the blind helper - which does not
// implement /api/beneficiaries (the 404s in #136). This keeps the console clean, works offline, and
// stays local-first. (A vault-shared list would be a helper feature; tracked separately.)
// Through vault-local: sealed on a protected vault's device, in the clear on an open one.
/** The change an add makes: a list gets one more, nothing yet starts one, anything else is REFUSED
 *  (never turned into a list, which would overwrite what it was). */
export function appendPerson(cur: unknown, b: Beneficiary): unknown {
  return cur === undefined ? [b] : Array.isArray(cur) ? [...cur, b] : REFUSE
}
export function withoutPerson(cur: unknown, id: string): unknown {
  return cur === undefined ? [] : Array.isArray(cur) ? (cur as Beneficiary[]).filter((b) => b.id !== id) : REFUSE
}

/** The saved people and, when there are none to show, why: 'locked' (the vault is not unlocked here),
 *  'unreadable' (what this device keeps does not open) or 'failed' (the read itself failed). The one read
 *  the screens decide from; `getBeneficiaries` is this, without the reason. */
export type PeopleRead = { list: Beneficiary[] } | { unavailable: 'locked' | 'unreadable' | 'failed' }
export async function readPeople(shown: string | null): Promise<PeopleRead> {
  if (NET) {
    const id = shown
    if (!id) return { list: [] }
    const r = await readLocal(id, 'benef')
    // Locked or unreadable is "unavailable", never an empty list a caller could add to and overwrite.
    if (r.s === 'absent') return { list: [] }
    if (r.s === 'ok' && Array.isArray(r.value)) return { list: r.value as Beneficiary[] }
    return { unavailable: r.s === 'locked' ? 'locked' : 'unreadable' }
  }
  const r = await getJson<{ beneficiaries: Beneficiary[] }>(shown ? vaultQuery('/api/beneficiaries', shown) : '/api/beneficiaries')
  return r?.beneficiaries ? { list: r.beneficiaries } : { unavailable: 'failed' }
}
export async function getBeneficiaries(shown: string | null): Promise<Beneficiary[] | null> {
  const r = await readPeople(shown)
  return 'list' in r ? r.list : null
}
/** Let go of the saved people this device keeps but cannot open, at the member's word, for the vault the
 *  screen showed. Never removes a list that opens (vault-local decides, on the same read): a copy set
 *  aside that is a list goes back in place instead, and the answer says `restored`. */
export async function discardUnreadablePeople(shown: string | null): Promise<{ ok: true; discarded: boolean; restored?: boolean } | { ok: false; error: string }> {
  const sv = shownVault(shown)
  if (!sv.ok) return refusedVault(sv) as { ok: false; error: string }
  if (!NET) return { ok: false, error: 'storage failed' }
  const r = await discardUnreadable(sv.id, 'benef')
  if (r === 'restored') return { ok: true, discarded: false, restored: true }
  return r === 'discarded' || r === 'nothing' ? { ok: true, discarded: r === 'discarded' } : { ok: false, error: r === 'locked' ? 'storage locked' : 'storage failed' }
}

export async function addBeneficiary(
  shown: string | null, name: string, address: string, memo?: string,
): Promise<{ ok: true; beneficiary: Beneficiary } | { ok: false; error: string; detail?: string }> {
  // Before anything is read or sent: the vault the screen showed, or nothing is written.
  const sv = shownVault(shown)
  if (!sv.ok) return refusedVault(sv) as { ok: false; error: string }
  // #1231: every save of a payee comes through here, so the vault's own address is refused here,
  // once, with the receivers and comparison the payment screens and the signing gate use (#691).
  if ((await ownAddressFor(sv.id))(address)) return { ok: false, error: OWN_VAULT_ERROR }
  if (NET) {
    const addr = address.trim()
    if (!name.trim() || !addr) return { ok: false, error: 'invalidAddress' }
    // #1187: by the verdict. What is not an address, or is one no vault can pay, is not saved as a payee;
    // each says its own case. A Sapling or transparent one is saved, and refused where it is paid.
    const c = destinationCode(addr)
    if (c === 'invalid_address') return { ok: false, error: 'invalidAddress' }
    if (c === null) return { ok: false, error: CHECKING_ADDRESS }
    if (c !== 'shielded' && c !== 'transparent' && c !== 'sapling_destination') return { ok: false, error: c }
    const b: Beneficiary = {
      id: crypto.randomUUID(),
      name: name.trim(),
      address: addr,
      memo: memo?.trim() ?? '',
      is_public: classifyAddress(addr) === 'transparent',
    }
    const w = await updateLocal(sv.id, 'benef', (cur) => appendPerson(cur, b))
    if (w === 'written') return { ok: true, beneficiary: b }
    return { ok: false, error: w === 'locked' ? 'storage locked' : w === 'unreadable' ? 'storage unreadable' : w === 'removed' ? 'storage removed' : 'storage failed' }
  }
  try {
    const res = await fetch(`${BASE}${vaultQuery('/api/beneficiaries', sv.id)}`, {
      method: 'POST',
      headers: postHeaders(),
      body: JSON.stringify({ name, address, memo }),
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (res.status === 201) return { ok: true, beneficiary: data.beneficiary as Beneficiary }
    return bridgeFailure(data, res.status)
  } catch (e) {
    return { ok: false, error: 'no connection', detail: String(e) }
  }
}

export async function deleteBeneficiary(shown: string | null, id: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const sv = shownVault(shown)
  if (!sv.ok) return { ok: false, error: refusalError(sv) }
  if (NET) {
    const w = await updateLocal(sv.id, 'benef', (cur) => withoutPerson(cur, id))
    return w === 'written' ? { ok: true } : { ok: false, error: w === 'removed' ? 'storage removed' : 'not removed' }
  }
  try {
    const res = await fetch(`${BASE}${vaultQuery(`/api/beneficiaries/${encodeURIComponent(id)}/delete`, sv.id)}`, { method: 'POST' })
    return res.ok ? { ok: true } : { ok: false, error: 'not removed' }
  } catch {
    return { ok: false, error: 'not removed' }
  }
}

/** A payroll's lines as the coordinator's proposal carries them, in the screens' shape. */
function netLines(hp: { lines?: Array<{ label?: string | null; to: string; amount_zat: number; memo?: string | null }> | null }): PayrollLine[] {
  return (hp.lines ?? []).map((l) => ({
    label: l.label ?? null,
    address: l.to,
    value_zat: l.amount_zat,
    value_zec: zatToZec(l.amount_zat),
    memo: l.memo ?? '',
    is_public: classifyAddress(l.to) !== 'unified',
  }))
}

/** The vault's book with its payrolls' lines, what a proposal is compared with (unusual.ts). */
export type Book = { history: Proposal[]; linesById: Record<string, PayrollLine[]> }

/** The book from the web's list of the vault's proposals, which carries every payroll's lines. The
 *  one place that builds it: `getBookWithLines` and `getProposalDetail` both read through here. */
function bookFromNet(ps: NetProposal[]): Book {
  const linesById: Record<string, PayrollLine[]> = {}
  for (const hp of ps) if (hp.lines && hp.lines.length > 0) linesById[hp.id] = netLines(hp)
  return { history: ps.map(mapNetProposal), linesById }
}

/** Settled payrolls whose lines the local bridge reads one by one, newest first. */
export const BRIDGE_PAYROLLS_READ = 12

/** The book with its payrolls' lines, for comparing a proposal with what was paid before
 *  (unusual.ts). On the web the vault's proposals already carry every payroll's lines, so this is
 *  ONE read. The local bridge serves lines by id only, so there the newest settled payrolls are
 *  read, up to BRIDGE_PAYROLLS_READ; a payroll past that has no lines here, and the comparison says
 *  it is partial. null when the book itself could not be read. */
export async function getBookWithLines(): Promise<Book | null> {
  if (NET) {
    const id = getSelectedVault()
    if (!id) return null
    const ps = await netListProposals(id)
    if (!ps) return null
    await ensureWasm()
    return bookFromNet(ps)
  }
  const history = await getLedger()
  if (!history) return null
  const linesById: Record<string, PayrollLine[]> = {}
  const payrolls = history
    .filter((h) => h.kind === 'payroll' && SETTLED(h.state))
    .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))
    .slice(0, BRIDGE_PAYROLLS_READ)
  for (const r of payrolls) {
    const d = await getProposalDetail(r.id)
    if (d?.lines && d.lines.length > 0) linesById[r.id] = d.lines
  }
  return { history, linesById }
}

/** This device's seat on `vaultId` (the selected vault when omitted), from its unlocked share; undefined
 *  while it is locked or holds no share here. Screens read a member's stance by this seat (#575), and
 *  fall back to the name, unique on the roster, while it is unknown. */
export function mySeat(vaultId?: string): number | undefined {
  const vid = vaultId ?? getSelectedVault()
  const share = vid ? getUnlockedShare(vid) : undefined
  if (!share) return undefined
  try { return decodeBundle(share).seat } catch { return undefined }
}

/** Proposal detail including payroll lines (empty for a single payment). */
export async function getProposalDetail(
  id: string,
  /** The vault to read it from. The signer passes its own: the selection lives in shared storage,
   *  so another tab switching vaults would otherwise change which vault this reads (#610 review). */
  vaultId?: string,
): Promise<{
  proposal: Proposal
  lines: PayrollLine[]
  /** Web only: the book from the same list this read already holds, built only when asked (#970).
   *  Lazy so the signer and the poll, which never ask, do not map every proposal on each read, and a
   *  malformed OTHER proposal cannot make this read fail. */
  book?: () => Book
} | null> {
  if (NET) {
    const vid = vaultId ?? getSelectedVault()
    if (!vid) return null
    const ps = await netListProposals(vid)
    const hp = ps?.find((x) => x.id === id)
    if (!ps || !hp) return null
    await ensureWasm()
    return { proposal: mapNetProposal(hp), lines: netLines(hp), book: () => bookFromNet(ps) }
  }
  const r = await getJson<{ proposal: Proposal; lines: PayrollLine[] }>(`/api/proposals/${encodeURIComponent(id)}`)
  if (!r?.proposal) return null
  return { proposal: r.proposal, lines: r.lines ?? [] }
}

/** Why the last read of a proposal failed, from the route that read it: on the web a proposal is
 *  found in the vault's proposals (/api/vault/proposals); on the local bridge it is read by id, or,
 *  with no id, picked from /api/proposals. `null` when that read succeeded: then a missing proposal
 *  is really missing. Kept beside getProposalDetail so the route asked and the route reported agree. */
export function proposalReadFailure(id: string | null): ReadFailureInfo | null {
  if (NET) return lastReadFailure('/api/vault/proposals')
  return lastReadFailure(id ? `/api/proposals/${encodeURIComponent(id)}` : '/api/proposals')
}

export type SendResult =
  /** `recordError`: the payment went out but the bridge could not record it, so `proposal` (when
   *  present) still reads as it did before the send. */
  | { ok: true; dryRun: boolean; txid?: string; sighash?: string; proposal?: Proposal; recordError?: string }
  | { ok: false; error: string; detail?: string; expired?: DestinationExpired }

/**
 * Run the FROST ceremony for a Ready proposal on the LOCAL BRIDGE. `dryRun` signs without
 * broadcasting. The hosted path never calls this: there the Proposal screen opens the signing
 * panel, where this device's share signs (#627).
 * No client timeout: the ceremony (create→prove→sign→broadcast) can take 30-60s.
 */
export async function sendProposal(id: string, dryRun: boolean): Promise<SendResult> {
  try {
    const res = await fetch(`${BASE}/api/proposals/${encodeURIComponent(id)}/send`, {
      method: 'POST',
      headers: postHeaders(),
      body: JSON.stringify({ dry_run: dryRun }),
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (res.ok) {
      return {
        ok: true,
        dryRun: Boolean(data.dry_run),
        txid: typeof data.txid === 'string' ? data.txid : undefined,
        sighash: typeof data.sighash === 'string' ? data.sighash : undefined,
        proposal: data.proposal as Proposal | undefined,
        ...(typeof data.record_error === 'string' && data.record_error ? { recordError: data.record_error } : {}),
        ...(data.by_epoch === true ? { byEpoch: true } : {}),
        ...(typeof data.held_until === 'number' && data.held_until > 0 ? { heldUntil: data.held_until } : {}),
      }
    }
    return bridgeFailure(data, res.status)
  } catch (e) {
    // A network drop must never dump a raw exception at the user; the raw cause stays in detail for
    // logs. A real send with no answer has its own wording; humanError reads 'send unclear' before
    // any other rule.
    return { ok: false, error: dryRun ? 'send failed' : SEND_UNCLEAR, detail: String(e) }
  }
}

/** Why the bridge kept a send held when asked to settle it: each has its own thing to do next. */
export type SettleReason = 'still_possible' | 'unreadable' | 'wallet_unread' | 'archive_failed' | 'directory_unreadable'
const SETTLE_REASONS: readonly string[] = ['still_possible', 'unreadable', 'wallet_unread', 'archive_failed', 'directory_unreadable']

export type SettleResult =
  | { ok: true; proposal?: Proposal; txid?: string; recordError?: string; byEpoch?: boolean; heldUntil?: number; unread?: boolean }
  | { ok: false; error: string; detail?: string; stillHeld?: boolean; reason?: SettleReason; untilHeight?: number }

/**
 * Ask the local bridge to check the network for a held send of this proposal. It reads the wallet
 * and settles the record; it never builds, signs or broadcasts, so there is no preview to confirm.
 */
export async function settleProposal(id: string): Promise<SettleResult> {
  try {
    const res = await fetch(`${BASE}/api/proposals/${encodeURIComponent(id)}/settle`, {
      method: 'POST',
      headers: postHeaders(),
      body: '{}',
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (res.ok) {
      return {
        ok: true,
        proposal: data.proposal as Proposal | undefined,
        txid: typeof data.txid === 'string' ? data.txid : undefined,
        ...(typeof data.record_error === 'string' && data.record_error ? { recordError: data.record_error } : {}),
        ...(data.by_epoch === true ? { byEpoch: true } : {}),
        ...(typeof data.held_until === 'number' && data.held_until > 0 ? { heldUntil: data.held_until } : {}),
        // The check was done but the bridge could not read the payment back: the screen reads it again.
        ...(data.reload === true ? { unread: true } : {}),
      }
    }
    const failed = bridgeFailure(data, res.status)
    // A 409 that still says "ready": the record stays, the network could not settle it yet.
    const held = res.status === 409 && data.state === 'ready'
    const reason = held && typeof data.reason === 'string' && SETTLE_REASONS.includes(data.reason) ? (data.reason as SettleReason) : undefined
    return {
      ok: false, error: failed.error, detail: failed.detail,
      ...(held ? { stillHeld: true } : {}),
      ...(reason ? { reason } : {}),
      ...(reason === 'still_possible' && typeof data.until_height === 'number' ? { untilHeight: data.until_height } : {}),
    }
  } catch (e) {
    return { ok: false, error: 'settle failed', detail: String(e) }
  }
}

/** Why the coordinator did not take a vote, as the code `humanError` words. */
export function voteFailure(f: { status: number; error?: string; code?: string } | null): string {
  // Not every failure is a conflict, and saying so when it is not sends the member looking for a
  // vote that does not exist. A 401 here means this device could not prove it holds the seat:
  // it is locked, or it never registered a write key for its seat on this vault (#288).
  if (f?.status === 401) return 'write not authorized'
  // 400 seat_required (#575): two seats of this vault share the name, and a vote with no proof of
  // its seat cannot say which. Unlocking the vault on this device supplies the proof.
  if (f?.status === 400 && f.code === SEAT_REQUIRED) return 'seat required'
  // A 403 is a refusal WITH a reason: the name is not on the roster, or it is not the seat that
  // signed (#568). Calling it a conflicting vote sent the member looking for a vote that does
  // not exist.
  if (f?.status === 403 && f.error) return f.error
  // The coordinator could not take any write: its vault's device list cannot be read (503 with a
  // reason, which humanError words), or it is down. Neither is a conflict with this vote.
  if (f && f.status >= 500) return f.error || 'coordinator unavailable'
  return 'vote rejected'
}

/** Approve or refuse a proposal as the seat this device holds in the shown vault (`actingAs`). */
export async function voteProposal(
  shown: string | null,
  id: string,
  approve: boolean,
): Promise<CreateResult> {
  // Before anything is signed or sent: the vault the screen showed, or no vote is cast.
  const sv = shownVault(shown)
  if (!sv.ok) return refusedVault(sv)
  // The name a vote goes out under is the seat's served name, read now, by the same reader as a
  // proposal (#591). Never the device's stored `myName`: after a rename on another device it is the
  // old name, and the coordinator refuses it as not this seat's (#660).
  const who = await actingAs(sv.id, 'vote')
  if (!who.ok) return { ok: false, error: 'proposer unresolved', detail: who.why }
  const member = who.name
  if (NET) {
    const vid = sv.id
    // #288, #660: the vote is signed by the seat `actingAs` read, which needs the share unlocked
    // here (a locked device was refused above). `proof` is undefined only when this device cannot
    // sign; the helper then still accepts it while the vault has no registered write key.
    // One signer for every governance write (#288): it ensures the WASM, signs, and returns
    // undefined only when this device genuinely cannot - locked, or holding no share for this
    // vault. The old version wrapped a bare `signGovernanceWrite` in a silent catch, so a WASM
    // module that had never been loaded looked exactly like a locked device.
    const signed = await seatProof(vid, who, approve ? 'approve' : 'refuse', id)
    if (!signed) return { ok: false, error: 'proposer unresolved', detail: 'locked' }
    const p = await netVote(vid, id, member, approve, signed.proof)
    await ensureWasm()
    if (p) return { ok: true, proposal: mapNetProposal(p) }
    return { ok: false, error: voteFailure(lastHelperPostFailure()) }
  }
  try {
    const res = await fetch(`${BASE}${vaultQuery(`/api/proposals/${encodeURIComponent(id)}/${approve ? 'approve' : 'refuse'}`, sv.id)}`, {
      method: 'POST',
      headers: postHeaders(),
      body: JSON.stringify({ member }),
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (res.ok) return { ok: true, proposal: data.proposal as Proposal }
    return bridgeFailure(data, res.status)
  } catch (e) {
    return { ok: false, error: 'no connection', detail: String(e) }
  }
}
