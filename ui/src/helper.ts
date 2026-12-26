import { destinationExpiredOf, type DestinationExpired } from './destination-expired'
import { recordRead, classifyRead, type ReadFailure } from './read-failure'
import { ensureWasm } from './wasm-ready'
import { forgetRefusedServiceUrl, readServiceUrl, storeServiceUrl, type ServiceUrlRefusal } from './service-url'

// Client for the hosted BLIND helper (orchestrator/src/helper.rs + helper-server, ADR-0006
// Rung A). The helper turns a browser-DKG group key into an operable vault: it derives the
// vault's Orchard address + UFVK (public material only), keeps a view-only wallet per vault,
// and - over Architecture B - builds/proves/broadcasts a spend while the browsers sign over the
// blind relay. It NEVER receives, derives, or stores a share. So this client only ever sends the
// PUBLIC group key (already shown on `/net`) and public send parameters; no secret crosses it.
//
// `VITE_HELPER_BASE` points at the hosted helper (e.g. https://konclave-helper-production.up.
// railway.app). When unset, every call degrades to `null` and `/net` stays a pure two-device
// ceremony with no hosted vault - the local-first path is unchanged.

import { readSecretFor } from './session'
import { readUfvkAnswerNoDevice, type DeviceKey } from './wasm-pkg/konclave_wasm.js'
import { isDesktop } from './platform'
import { deriveReadKey } from './vault-secret'
import { bytesToHex } from './bytes'
import type { WriteProof } from './device-key'
import type { SendReply, TooLarge } from './send-outcome'
import type { Stance } from './stance'

// The env is read one key at a time, never as an object (#605, src/env-reads.test.ts).

/** The BUILT-IN hosted helper's base URL ("our helper"), or '' when none is baked in. */
export const HELPER_BASE: string = import.meta.env.VITE_HELPER_BASE ?? ''

// Coordination mode - the user's runtime choice of WHERE the blind helper lives (desktop):
//   'ours'   → the built-in HELPER_BASE (default when one is baked in)
//   'custom' → a self-hosted helper URL the user provides
//   'local'  → no helper at all (pure local orchestrator/bridge)
// Persisted per device. The helper stays BLIND in every mode - it never sees a share; switching
// modes only changes which blind coordinator (or none) the browser talks to.
export type CoordMode = 'ours' | 'custom' | 'local'
const MODE_KEY = 'konclave.coord.mode'

function ls(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}

/** Whether 'local' coordination (no helper: the local bridge and the old `/create` ceremony) can
 *  work in this shell. Not on desktop until #212: the Tauri shell embeds neither the orchestrator
 *  nor the local bridge, so 'local' there sends every read and the ceremony to a bridge that does
 *  not exist (#664). The one place this rule lives: the create chooser (Vaults), the coordination
 *  row (Settings) and `getCoordMode` all read it. Make it `true` on desktop when #212 lands. */
export function localCoordAvailable(): boolean {
  return !isDesktop
}

/** The chosen coordination mode; defaults to 'ours' when a helper is baked in, else 'local'.
 *  A saved 'local' is ignored where 'local' cannot work (desktop until #212): desktop members who
 *  picked "This device only" while it was the only option on screen would otherwise stay routed to
 *  the missing bridge after the hosted option comes back (#664). */
export function getCoordMode(): CoordMode {
  const m = ls(MODE_KEY)
  if (m === 'ours' || m === 'custom') return m
  if (m === 'local' && localCoordAvailable()) return m
  return HELPER_BASE ? 'ours' : 'local'
}

/** The member's own coordinator (for 'custom' mode), read through the one rule (#1067), or ''. A
 *  stored address the rule refuses counts as none, so `helperBase` gives '' ("no coordinator") and
 *  nothing is sent to it; the value stays stored until the member saves another or picks a mode, and
 *  Settings says why it is not used. Never the hosted coordinator instead: that would send the
 *  vault's requests to a server the member did not choose. */
export function getCustomHelper(): string {
  const r = readServiceUrl('coordinator')
  return r?.ok ? r.base : ''
}

/** Persist the coordination choice. Callers reload so `netMode` recomputes app-wide. With a `url`,
 *  the address goes through the one rule first (#1067): a refused one stores nothing, not even the
 *  mode, and the refusal is returned for the screen to say. `null` means stored. */
export function setCoordMode(mode: CoordMode, url?: string): ServiceUrlRefusal | null {
  forgetRefusedServiceUrl('coordinator')
  if (url !== undefined) {
    const r = storeServiceUrl('coordinator', url)
    if (!r.ok) return r.reason
  }
  try {
    localStorage.setItem(MODE_KEY, mode)
  } catch { /* storage unavailable - the choice won't persist, but applies this session */ }
  return null
}

/** The EFFECTIVE helper base for the current mode, or '' when local / unset. */
export function helperBase(): string {
  const mode = getCoordMode()
  if (mode === 'local') return ''
  if (mode === 'custom') return getCustomHelper()
  return HELPER_BASE
}

/** True when a hosted helper is in effect (so `/net` can offer the full-vault path). */
export function helperConfigured(): boolean {
  return helperBase() !== ''
}

/** The coordination mode, read ONCE when the app loads. The guard on a write (`shown-vault.ts`) and
 *  the paths of `api.ts` follow this one reading, so they cannot disagree about which mode they are in. */
export const NET_AT_LOAD: boolean = helperConfigured()

// ---- request helpers (one place for fetch + ok-check + parse, degrading to null) ----

/** The #388 read token header for a request whose `?vault=<id>` names a vault this device has
 *  UNLOCKED (its access secret S is in memory). Absent otherwise, so an unmigrated or locked vault
 *  simply reads open - the helper keeps the gate open until a readKey is registered. */
async function readAuthFor(id: string): Promise<Record<string, string>> {
  const s = readSecretFor(id)
  if (!s) return {}
  try {
    return { 'X-Konclave-Read': bytesToHex(await deriveReadKey(s)) }
  } catch {
    return {}
  }
}

/** The same token for a request that names its vault in the QUERY. A POST names it in the body and
 *  calls `readAuthFor` directly - one derivation, two ways of finding the id, rather than two
 *  derivations that can drift. */
async function readAuthHeaders(path: string): Promise<Record<string, string>> {
  const id = /[?&]vault=([0-9a-fA-F]{64})/.exec(path)?.[1]
  return id ? readAuthFor(id) : {}
}

/** The coordinator answered a read with 503 `{"busy": "wallet"}`: the vault's wallet is in use (a
 *  send, a funding check, another read) and the read did not wait for it. Not "nothing": the screen
 *  keeps what it had and says why (COORD-LOCK phase 1). */
export const WALLET_BUSY = 'wallet-busy' as const
export type WalletBusy = typeof WALLET_BUSY

/** Why the coordinator did not serve a request now, from its typed 503 (the busy contract, v1):
 *  `wallet` for a read whose wallet is in use; `vault` for a write that found the vault's lock held;
 *  `service` when the coordinator is saturated. Anything else, or no `busy` at all, is `null`, and the
 *  caller reads the answer exactly as it did before the contract (an old coordinator never sends it).
 *  The one reader of the field: every caller decides by this, never by the sentence. */
export type BusyKind = 'wallet' | 'vault' | 'service'
export function busyOf(status: number, body: unknown): BusyKind | null {
  if (status !== 503 || !body || typeof body !== 'object') return null
  const b = (body as { busy?: unknown }).busy
  return b === 'wallet' || b === 'vault' || b === 'service' ? b : null
}

/** A write the coordinator answered busy is retried at most 3 times within about 20 s; a send for
 *  about two minutes, because the vault may be held by another proposal's send while its quorum
 *  signs. The refusal comes before the coordinator does anything, so the SAME request is sent again. */
const WRITE_BUSY = { tries: 3, ms: 20_000 }
const SEND_BUSY = { tries: Infinity, ms: 120_000 }

/** How long each write of this device's registration may take in all (#1233), the read key's and
 *  the seat's: the write's busy budget (`WRITE_BUSY`, 20 s) plus 10 s for the answer that ends it, so
 *  a busy coordinator is still retried as before and only one that holds the answer open is cut off.
 *  Other writes pass none; the send above all keeps no deadline while a quorum signs. */
export const DEVICE_REGISTRATION_TIMEOUT_MS = 30_000

/** How long the read of the viewing key may take when it is the check that follows a registration
 *  (#1233): one answer, no busy retries, so the 10 s the registration allows for its last answer. A
 *  read cut off leaves the check `unavailable`, as an unreachable coordinator does. */
export const RECEIVERS_CHECK_TIMEOUT_MS = 10_000

/** A busy that means "this write was not served": `vault` or `service`. `wallet` is a read's. */
function busyWrite(kind: BusyKind | null): kind is 'vault' | 'service' {
  return kind === 'vault' || kind === 'service'
}

/** `fetch` that retries a write the coordinator answered busy (`vault` or `service`), waiting the
 *  `retry_after` it advised (from the body: a page cannot read the header across origins), longer
 *  each time, at most 10 s a wait. Returns the last answer and its parsed body. */
async function fetchRetryingBusy(
  doFetch: () => Promise<Response>,
  budget: { tries: number; ms: number },
  onBusy?: () => void,
  /** The write's deadline, if it has one: a body cut off by it is not read as an answer. The waits
   *  need no check, since a wait is taken only while the busy budget (shorter) has room. */
  signal?: AbortSignal,
): Promise<{ res: Response; body: unknown }> {
  const start = Date.now()
  for (let attempt = 1; ; attempt++) {
    const res = await doFetch()
    const body: unknown = await res.json().catch(() => null)
    signal?.throwIfAborted()
    // A busy that also names a txid or a state is not a clean busy: the payment may be on the
    // network, so it is never retried and reaches `readReply`, which puts the txid first.
    const b = body as { retry_after?: unknown; txid?: unknown; state?: unknown } | null
    if (!busyWrite(busyOf(res.status, body)) || b?.txid !== undefined || b?.state !== undefined) return { res, body }
    // Advice from the coordinator, held between 1 and 10 s, longer each time.
    const advised = b?.retry_after
    const secs = typeof advised === 'number' && Number.isFinite(advised) ? Math.min(Math.max(advised, 1), 10) : 2
    const wait = Math.min(secs * 1000 * attempt, 10_000)
    if (attempt >= budget.tries || Date.now() - start + wait > budget.ms) return { res, body }
    onBusy?.()
    await new Promise((r) => setTimeout(r, wait))
  }
}

/** One read's own answer: the value, or the reason THIS read failed (null when no helper is configured,
 *  so nothing was asked). `saturated` is set when a busy coordinator answered a read. Records the reason in the
 *  per-route memory for the screens that ask for it (read-failure.ts), as every read always did. */
type ReadResult<T> = { ok: T } | { failure: ReadFailure | null; saturated?: boolean }

// Every read asks the browser not to store the answer (`cache: 'no-store'`), as the coordinator
// also says: a private read lives under a URL with the vault id, and a stored copy would outlive
// the session, the lock and a removal of the vault from the device.
/** A call's deadline, if it has one: the signal to pass to `fetch` (it also ends a body still being
 *  read), and the timer to clear when the call ends. ONE mechanism for the reads (#1234) and the
 *  writes (#1233) that carry a deadline; each decides what an abort means for its own answer. */
function deadline(timeoutMs: number | undefined): { signal: AbortSignal | undefined; clear: () => void } {
  if (timeoutMs === undefined) return { signal: undefined, clear: () => {} }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  return { signal: ctrl.signal, clear: () => clearTimeout(timer) }
}

async function readJsonResult<T>(path: string, timeoutMs?: number): Promise<ReadResult<T>> {
  const base = helperBase()
  if (!base) return { failure: null }
  // A deadline, for the reads a screen waits on before it can act (#1234). It covers the body too:
  // aborting the signal ends a `res.json()` still reading. An abort reads as `timeout` (classifyRead).
  const due = deadline(timeoutMs)
  try {
    const res = await fetch(`${base}${path}`, { headers: await readAuthHeaders(path), cache: 'no-store', signal: due.signal })
    if (res.status === 503) {
      // A saturated coordinator is read like a busy wallet: the screen keeps what it shows.
      const kind = busyOf(res.status, await res.json().catch(() => null))
      recordRead(path, 'unavailable', 'coordinator')
      return { failure: 'unavailable', saturated: kind === 'wallet' || kind === 'service' }
    }
    if (!res.ok) { const failure = classifyRead({ status: res.status }); recordRead(path, failure, 'coordinator'); return { failure } }
    const data = (await res.json()) as T
    recordRead(path, null)
    return { ok: data }
  } catch (error) {
    // The reason travels with this call (`{ failure }`), and is also recorded where a screen can ask for it (read-failure.ts).
    const failure = classifyRead({ error })
    recordRead(path, failure, 'coordinator')
    return { failure }
  } finally {
    due.clear()
  }
}

async function getJsonOrBusy<T>(path: string, timeoutMs?: number): Promise<T | null | WalletBusy> {
  const r = await readJsonResult<T>(path, timeoutMs)
  if ('ok' in r) return r.ok
  return r.saturated ? WALLET_BUSY : null
}

async function getJson<T>(path: string, timeoutMs?: number): Promise<T | null> {
  const r = await getJsonOrBusy<T>(path, timeoutMs)
  return r === WALLET_BUSY ? null : r
}

/** The reason the last `postJson` failed, when the helper gave one.
 *
 *  `postJson` collapses every failure to `null`, and the callers then invent a reason for the UI.
 *  That is how a 401 came to be shown as "the proposal already changed state, or there is a
 *  conflicting vote" - a sentence about consensus, for a device that simply could not prove it holds
 *  the seat. Wrong on a money screen is worse than silent: it sends someone to look for a conflict
 *  that does not exist.
 *
 *  Rather than change `postJson`'s signature at forty call sites, the last failure is recorded here.
 *  It is ONE slot for the whole document: any other POST that finishes between a call and the read
 *  overwrites it. So it is only for a reader that turns a failure into wording and decides nothing
 *  by it (the proposal, payroll and vote screens). A caller whose decision depends on WHY a call
 *  failed uses the `...Result` variants, which return the failure of that call itself. */
let lastPostFailure: HelperPostFailure | null = null

/** The code of the coordinator's size refusal (#821): `TOO_MANY_ACTIONS` in `helper-server`, which
 *  `too-large.test.ts` reads, so the two cannot drift apart. */
export const TOO_MANY_ACTIONS = 'too many actions'

/** The coordinator's `422 too many actions`, read from its answer, or undefined. The numbers are what
 *  the message is made of, so an answer without two whole counts and a known plan is not one. */
export function tooLargeOf(body: unknown): TooLarge | undefined {
  if (!body || typeof body !== 'object') return undefined
  const b = body as { error?: unknown; actions?: unknown; max_actions?: unknown; plan?: unknown }
  if (b.error !== TOO_MANY_ACTIONS) return undefined
  const whole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0
  if (!whole(b.actions) || !whole(b.max_actions)) return undefined
  if (b.plan !== 'payment' && b.plan !== 'payroll') return undefined
  return { actions: b.actions, max: b.max_actions, plan: b.plan }
}

export interface HelperPostFailure { status: number; error?: string; code?: string; reason?: string; updateRequired?: boolean; busy?: boolean; tooLarge?: TooLarge; expired?: DestinationExpired }

/** The failure from the most recent `postJson`, or null. Cleared by the next call. */
export function lastHelperPostFailure(): HelperPostFailure | null {
  return lastPostFailure
}

/** One POST's own answer: the value, or the failure THIS call produced (null when nothing answered).
 *  The failure travels with the call, so a registration never reads another call's failure out of
 *  the module slot while two of them are in flight. */
export type PostResult<T> = { ok: T } | { failure: HelperPostFailure | null }

/** The one adapter from a bound result to the old shape (a value or null, the failure left in the
 *  slot). Every slot-writing wrapper goes through it, so the slot has one writer. */
async function viaSlot<T>(p: Promise<PostResult<T>>): Promise<T | null> {
  lastPostFailure = null
  const r = await p
  if ('ok' in r) return r.ok
  lastPostFailure = r.failure
  return null
}

function postJson<T>(path: string, body: unknown, extra: Record<string, string> = {}): Promise<T | null> {
  return viaSlot(postJsonResult<T>(path, body, extra))
}

async function postJsonResult<T>(path: string, body: unknown, extra: Record<string, string> = {}, timeoutMs?: number): Promise<PostResult<T>> {
  const base = helperBase()
  if (!base) return { failure: null }
  // An optional deadline for the whole write, busy retries and body included (#1233). Absent, the
  // write waits as it always did. A write that reaches it ends as `{ failure: null }`, not reached.
  const due = deadline(timeoutMs)
  try {
    const sent = JSON.stringify(body)
    const { res, body: answer } = await fetchRetryingBusy(() => fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...extra },
      body: sent,
      signal: due.signal,
    }), WRITE_BUSY, undefined, due.signal)
    if (!res.ok) {
      const j = answer as { error?: string; code?: unknown; reason?: unknown; update_required?: unknown } | null
      // Still busy after the retries: `vault busy` is the code `humanError` words, so no caller
      // shows the coordinator's English sentence or reads it as "unreachable".
      const stillBusy = busyWrite(busyOf(res.status, answer))
      return { failure: stillBusy
        ? { status: res.status, error: 'vault busy', busy: true }
        : { status: res.status, error: j?.error, code: typeof j?.code === 'string' ? j.code : undefined, reason: typeof j?.reason === 'string' ? j.reason : undefined, updateRequired: j?.update_required === true, tooLarge: tooLargeOf(answer), expired: destinationExpiredOf(answer) } }
    }
    return { ok: answer as T }
  } catch {
    return { failure: null }
  } finally {
    due.clear()
  }
}

async function getText(path: string): Promise<string | null> {
  const base = helperBase()
  if (!base) return null
  try {
    const res = await fetch(`${base}${path}`, { headers: await readAuthHeaders(path), cache: 'no-store' })
    if (!res.ok) return null
    return await res.text()
  } catch {
    return null
  }
}

const q = (v: string) => encodeURIComponent(v)

/** A vault's PUBLIC view as the helper returns it (never the UFVK or account).
 *
 *  `change_receiver` is the vault's INTERNAL address (#281). A signing device cannot derive it -
 *  the viewing key it comes from is minted from a random key `zcash-sign` discards - so without it
 *  the money gate reads the change output of every honest payment as an unrecognised destination.
 *  It is an address, the same class of public material as `address`, and grants no viewing power.
 *  Optional and possibly empty: a registration written before the field existed has none, and that
 *  must be read as UNKNOWN, never as "matches nothing". */
export type HelperVault = {
  vault_id: string
  address: string
  threshold?: number
  total?: number
  change_receiver?: string
  /** `legacy`, `closed`, `pinned` or `unreadable`. */
  state?: string
  pkp_digest?: string | null
}

/** Helper liveness: the registered-vault count, or `null` if no/unreachable helper. */
export async function helperHealth(): Promise<{ status?: string } | null> {
  // Liveness only. Health used to carry a vault count; it told any caller how many vaults the
  // helper holds and no client ever read it, so it is gone (#267).
  return getJson<{ status?: string }>('/api/health')
}

/** The lowest creation protocol the coordinator accepts, from its health answer; null when it states
 *  none (an older coordinator) or cannot be asked. Only an integer counts. */
export async function coordinatorCreationMin(): Promise<number | null> {
  const base = helperBase()
  if (!base) return null
  try {
    // A coordinator that hangs must not hold a creation up: no answer in time is no minimum.
    const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(4000), cache: 'no-store' })
    if (!res.ok) return null
    const h = (await res.json()) as { client?: { creation?: unknown } } | null
    const c = h?.client?.creation
    return typeof c === 'number' && Number.isInteger(c) ? c : null
  } catch {
    return null
  }
}

/**
 * Register the just-created browser-DKG vault with the helper by its group key. The helper
 * derives the Orchard address + a view-only wallet; it gets NO share. Idempotent: registering a
 * known group key returns the same vault without re-running the tooling. Returns the vault's
 * public view, or `null` if no helper is configured or the call fails. threshold/total come from
 * the DKG so proposals inherit the quorum (a proposer cannot spoof a lower one).
 */
export async function registerVaultResult(
  groupKeyHex: string,
  name: string,
  threshold: number,
  total: number,
  cp: number,
  /** Protocol 3: the package and the seats' certificates, as the creation built them. */
  pinBundle?: string,
): Promise<PostResult<HelperVault>> {
  // `cp`: the creation protocol this vault was made with, REQUIRED and never defaulted to the
  // app's own number: a registration that stamped today's protocol on an older vault would be a
  // false statement. The coordinator refuses a registration without it, so an outdated app's vault
  // never gets an address. Its only caller reads it from the device's record (conclude-registration.ts).
  return postJsonResult<HelperVault>('/api/vault', { group_key: groupKeyHex, name, threshold, total, cp, ...(pinBundle ? JSON.parse(pinBundle) : {}) })
}

/** A payment proposal on a browser-native vault, as the helper stores it. All public. */
export type Proposal = {
  id: string
  vault_id: string
  kind?: string // payment | payroll
  to: string
  amount_zat: number
  memo?: string | null
  /** A payroll's own name (#296). Absent on a payment and on records older than the field. Not signed (#567). */
  title?: string | null
  lines?: { label?: string; to: string; amount_zat: number; memo?: string | null }[]
  proposer: string
  state: string // pending | ready | sent | refused | expired
  /** Every recorded name, for the record. Who counts is `stances` / `approvals_counted` (#575). */
  approvals: string[]
  refusals: string[]
  /** Seats whose approval counts (#575). Absent from a coordinator older than the field. */
  approvals_counted?: number
  refusals_counted?: number
  stances?: Stance[]
  threshold: number
  total: number
  created_at_unix: number
  expiry_unix: number
  txid?: string | null
}

/** Create a payment proposal. The helper validates the destination + amount authoritatively. */
/**
 * How long a proposal stays open on the browser-native path: 72 hours, the same deadline the local
 * bridge already uses (`server.rs`) and the one CLAUDE.md §10 documents. Both call sites here used
 * to send `0`, which the helper reads as "never" - so on the web a proposal nobody acted on stayed
 * open forever, and the lifecycle the product describes was one the product did not run.
 */
const PROPOSAL_TTL_SECONDS = 72 * 60 * 60

export async function createProposal(args: {
  vault: string
  proposer: string
  to: string
  amountZat: number
  memo?: string
  expiryUnix?: number
  /** #288: present when this device can sign. Spread like the vote's, so a vault migrates without a
   *  flag day - the helper ignores it while the vault is still open. */
  proof?: WriteProof
}): Promise<Proposal | null> {
  return postJson<Proposal>('/api/vault/proposals', {
    vault: args.vault,
    proposer: args.proposer,
    to: args.to,
    amount_zat: args.amountZat,
    memo: args.memo,
    expiry_unix: args.expiryUnix ?? Math.floor(Date.now() / 1000) + PROPOSAL_TTL_SECONDS,
    ...(args.proof ?? {}),
  })
}

/** The vault's member names (seat order), or `null` if no helper / unknown vault. */
/** Register this device's persistent comms pubkey so the helper can SEAL a SignRequest to it (#63),
 *  keeping recipient + amount off the relay. Idempotent, so it is safe to call on every unlock.
 *  Best-effort: returns null on any failure (a device still signs even if registration did not land;
 *  an unsealed request is the compat fallback until every device has registered). */
export async function registerDeviceKeyResult(
  groupKeyHex: string,
  devicePubHex: string,
  write?: { seat: number; pub: string },
  /** A seat's certificate, as JSON, which a pinned vault asks of a seat it does not hold. */
  proof?: string,
  /** The height from which this build accepts the lower network fee. Omitted, it clears the seat's report. */
  feeFrom?: number,
): Promise<PostResult<boolean>> {
  // The vault's readKey rides along: claiming a seat now requires it, because an unclaimed seat
  // used to be free to anyone holding the vault id. This device has `S` - registration runs on
  // unlock, right after the share is seated - so the token is derivable here. A vault with no
  // readKey registered stays open, exactly as its reads do.
  const r = await postJsonResult<{ ok: boolean; added: boolean }>('/api/vault/devicekey', {
    group_key: groupKeyHex,
    device_pub: devicePubHex,
    // #288: the seat and its Ed25519 write key travel together or not at all. Sending them turns
    // the vault's write gate ON - from then on every governance write must be signed - so this is
    // only ever sent by a device that can actually sign, i.e. one holding the share.
    ...(write ? { seat: write.seat, write_pub: write.pub } : {}),
    ...(proof ? { proof: JSON.parse(proof) } : {}),
    ...(feeFrom !== undefined ? { fee_from: feeFrom } : {}),
  }, await readAuthFor(groupKeyHex), DEVICE_REGISTRATION_TIMEOUT_MS)
  if ('failure' in r) return r
  // An answer without a boolean `added` is no answer: it is not read blindly.
  return typeof r.ok?.added === 'boolean' ? { ok: r.ok.added } : { failure: null }
}

/** Register the vault's #388 readKey (hex of HKDF(S, "read")) with the helper, turning on the read
 *  gate for this vault. Idempotent (same S -> same readKey). Best-effort: returns false on any
 *  failure (a helper without the endpoint just 404s, and the vault stays open until it lands). */
export async function registerReadKey(groupKeyHex: string, readKeyHex: string): Promise<boolean> {
  return (await viaSlot(registerReadKeyResult(groupKeyHex, readKeyHex))) ?? false
}

/** `registerReadKey`, with the failure of THIS call returned beside it (device-registration reads it). */
export async function registerReadKeyResult(groupKeyHex: string, readKeyHex: string, timeoutMs?: number): Promise<PostResult<boolean>> {
  // The current key rides along, so ROTATING one works: the coordinator accepts the first
  // registration from anyone (a new vault has no key to prove) and a change only from whoever holds
  // the present one. For a vault with no key yet there is nothing to send and nothing to prove, and
  // the header is simply absent. Called by the registration that follows an unlock and the end of a
  // creation (device-registration.ts), which passes the deadline.
  const r = await postJsonResult<{ ok: boolean }>('/api/vault/readkey', {
    group_key: groupKeyHex,
    read_key: readKeyHex,
  }, await readAuthFor(groupKeyHex), timeoutMs)
  return 'ok' in r ? { ok: r.ok?.ok ?? false } : r
}

/** How long the members read may take before it counts as failed (#1234). A device reads the list
 *  before it can vote or propose (`actingAs`), and `useProposer` starts no new ask while one is out, so
 *  an answer held open would hold those screens with it. The coordinator serves this list from a small
 *  file, with no wallet behind it: 8 s is twice the 4 s the health probe allows for no work at all, and
 *  shorter than two of `useProposer`'s 5 s polls, so a stall costs at most one missed ask. */
export const MEMBERS_READ_TIMEOUT_MS = 8_000

export async function listMembers(groupKeyHex: string): Promise<string[] | null> {
  return (await getJson<{ members: string[] }>(`/api/vault/members?vault=${q(groupKeyHex)}`, MEMBERS_READ_TIMEOUT_MS))?.members ?? null
}

/** One on-chain transaction the vault's wallet recorded (mined_height null while unconfirmed). */
export type WalletTx = { txid: string; mined_height: number | null }

/** The vault's full on-chain transaction history (newest first), or `null` if unavailable. */
export async function listTransactions(groupKeyHex: string): Promise<WalletTx[] | null | WalletBusy> {
  const r = await getJsonOrBusy<{ transactions: WalletTx[] }>(`/api/vault/transactions?vault=${q(groupKeyHex)}`)
  return r === WALLET_BUSY ? r : r?.transactions ?? null
}

/** Set the vault's member names (seat order); overwrites the list. Returns the saved names or null.
 *  Used once at DKG completion, where every device writes the same self-declared roster. For later
 *  edits use {@link renameMember}, which changes only one seat and migrates that member's votes. */
export async function setMembers(groupKeyHex: string, names: string[]): Promise<string[] | null> {
  return viaSlot(setMembersResult(groupKeyHex, names))
}

/** `setMembers`, with the failure of THIS call returned beside it (conclude-registration reads it). */
export async function setMembersResult(groupKeyHex: string, names: string[]): Promise<PostResult<string[]>> {
  // The read key rides along for the same reason it does on the other writes: once a vault has
  // one, changing its roster needs it. At the DKG there is none yet - the roster is claimed before
  // the creator registers the key - so the header is simply absent and the first claim goes
  // through, which is what keeps vault creation working.
  const r = await postJsonResult<{ members: string[] }>('/api/vault/members', { vault: groupKeyHex, names }, await readAuthFor(groupKeyHex))
  if ('failure' in r) return r
  // An answer without a list is no answer (the old `?? null`), and carries no failure code.
  return Array.isArray(r.ok?.members) ? { ok: r.ok.members } : { failure: null }
}

/** Rename ONE seat (`old` -> `new`) and migrate that member's votes across every proposal, so a
 *  rename never leaves an orphaned "ghost" approver under the old name. Returns the updated roster,
 *  or a `{ error }` reason (unknown seat / name already taken / empty) the UI can surface. */
export async function renameMember(
  groupKeyHex: string,
  old: string,
  next: string,
  proof?: WriteProof,
): Promise<{ members: string[] } | { error: string }> {
  const base = helperBase()
  if (!base) return { error: 'no helper' }
  try {
    // Read the body even on a 400 (postJson drops it) so the specific reason - name taken / unknown
    // seat / empty - reaches the UI instead of a generic failure.
    // `proof` is present when this device holds its share unlocked, and the coordinator
    // requires it once the vault has a registered write key.
    const sent = JSON.stringify({ vault: groupKeyHex, old, new: next, ...(proof ?? {}) })
    const { res, body } = await fetchRetryingBusy(() => fetch(`${base}/api/vault/members/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: sent,
    }), WRITE_BUSY)
    if (busyWrite(busyOf(res.status, body))) return { error: 'vault busy' }
    const data = body as { members?: string[]; error?: string } | null
    if (res.ok && data?.members) return { members: data.members }
    return { error: data?.error ?? 'rename failed' }
  } catch {
    return { error: 'rename failed' }
  }
}

/** Fetch the vault's ledger (its confirmed, governed payments) as a CSV string, or `null`. */
export async function fetchLedgerCsv(groupKeyHex: string): Promise<string | null> {
  return getText(`/api/vault/ledger.csv?vault=${q(groupKeyHex)}`)
}

/** A payroll beneficiary line (one private shielded output). */
export type PayrollLine = { label?: string; to: string; amount_zat: number; memo?: string }

/** Create a payroll proposal (N beneficiaries, one tx). The helper validates each line. */
export async function createPayroll(args: {
  vault: string
  proposer: string
  lines: PayrollLine[]
  /** The payroll's name (#296), its own field and never a memo. Omitted when there is none. */
  title?: string
  expiryUnix?: number
  /** #288, as on `createProposal`. */
  proof?: WriteProof
}): Promise<Proposal | null> {
  return postJson<Proposal>('/api/vault/payroll', {
    vault: args.vault,
    proposer: args.proposer,
    ...(args.title?.trim() ? { title: args.title.trim() } : {}),
    lines: args.lines.map((l) => ({ label: l.label ?? '', to: l.to, amount_zat: l.amount_zat, memo: l.memo })),
    expiry_unix: args.expiryUnix ?? Math.floor(Date.now() / 1000) + PROPOSAL_TTL_SECONDS,
    ...(args.proof ?? {}),
  })
}

/** List a vault's proposals (newest first), or `null` if no helper / unknown vault. */
export async function listProposals(groupKeyHex: string): Promise<Proposal[] | null> {
  return (await getJson<{ proposals: Proposal[] }>(`/api/vault/proposals?vault=${q(groupKeyHex)}`))?.proposals ?? null
}

/**
 * Record an approve/refuse vote. This is SOCIAL coordination on the public helper (unauthenticated
 * in this iteration); the real money gate stays the FROST ceremony, which needs `threshold` real
 * browser shares. Returns the updated proposal, or `null` on failure (e.g. 409 if already terminal).
 */
export async function voteProposal(
  groupKeyHex: string,
  proposalId: string,
  member: string,
  approve: boolean,
  proof?: WriteProof,
): Promise<Proposal | null> {
  const action = approve ? 'approve' : 'refuse'
  // #288: `proof` is present when this device holds its share unlocked, and the helper requires it
  // once ANY device on the vault has registered a write key. Sent unconditionally when available so
  // a vault migrates without a flag day: the helper ignores it while the vault is still open.
  return postJson<Proposal>(`/api/vault/proposals/${q(proposalId)}/${action}`, {
    vault: groupKeyHex,
    member,
    ...(proof ?? {}),
  })
}

/** The vault's UFVK, for an export that can actually rebuild the vault (#214/#434).
 *
 *  It is a viewing key: it reads the vault's whole history, memos included, and cannot move a coin.
 *  The helper serves it ONLY on an authenticated read, and refuses outright for a vault with no
 *  readKey - so an unprotected vault cannot hand out its viewing key by id alone. `null` covers
 *  every one of those cases, and the caller exports without it rather than failing.
 *
 *  An answer from a NEWER Konclave is also `null` for the caller, but it is logged first: it is an
 *  answer this build cannot read, which is not the same as one that is absent. */
export async function getUfvk(
  groupKeyHex: string,
  device?: Pick<DeviceKey, 'readUfvkAnswer'>,
  timeoutMs?: number,
): Promise<{ ufvk: string; birthday?: number } | null> {
  // The scan floor comes back WITH the key, from the same gated call (#480). Two calls would be two
  // chances for a restore path to make only one - which is how the birthday came to be missing from
  // the export while sitting on the helper the whole time.
  const raw = await getJson<unknown>(`/api/vault/ufvk?vault=${q(groupKeyHex)}`, timeoutMs)
  if (!raw) return null

  // #481: once the vault has a registered device the helper seals this, so an extension or a
  // TLS-terminating proxy reading the response learns nothing. The shape is decided, opened and
  // checked in ONE place, in Rust (`konclave_seal::ufvk::read_answer`); this only asks it. `device`
  // opens a sealed answer; without one the plaintext an UNMIGRATED vault returns still reads, which
  // keeps a vault whose members are all on older builds from losing its own viewing key.
  // Belt and braces with the caller (#483): the reader is WASM, and this is the async boundary where
  // it is needed - so a future caller that forgets still works.
  await ensureWasm()
  const wire = JSON.stringify(raw)
  let read: ReturnType<typeof readUfvkAnswerNoDevice> | undefined
  try {
    // Inside the try: a device whose pointer was freed throws here, and that is an answer that did
    // not read (null), never a rejection that reaches the caller.
    read = device ? device.readUfvkAnswer(wire) : readUfvkAnswerNoDevice(wire)
    if (read.kind === 'update') {
      console.warn('viewing key: the vault answered in a newer format than this app reads; update Konclave')
      return null
    }
    const ufvk = read.ufvk
    if (read.kind === 'refused' || !ufvk) return null
    return { ufvk, birthday: read.birthday ?? undefined }
  } catch {
    // A fixed code and nothing from the error or the wire: the reader's own text can carry the answer.
    console.warn('viewing key: the answer could not be read [unreadable]')
    return null
  } finally {
    read?.free()
  }
}

/** Fetch a registered vault's public view (address + id), or `null`. */
export async function getVault(groupKeyHex: string): Promise<HelperVault | null> {
  return (await getJson<{ vault: HelperVault }>(`/api/vault?vault=${q(groupKeyHex)}`))?.vault ?? null
}

/** `getVault`, with the reason of THIS read returned beside it (conclude-registration decides by it).
 *  The reason is the one `classifyRead` gave this read, not the per-route memory every vault shares. */
export async function getVaultResult(groupKeyHex: string): Promise<{ ok: HelperVault } | { failure: ReadFailure | null }> {
  const r = await readJsonResult<{ vault: HelperVault }>(`/api/vault?vault=${q(groupKeyHex)}`)
  if ('failure' in r) return { failure: r.failure }
  return r.ok?.vault ? { ok: r.ok.vault } : { failure: 'malformed' }
}

/** A vault's shielded balance (zatoshis) as the helper reports it from its view-only wallet.
 *  Spendable is the combined Orchard (withdrawal-only) + Ironwood pools since NU6.3. */
export type HelperBalance = {
  orchard_spendable_zat: number
  // Since NU6.3 the spendable funds live in the Ironwood pool; the helper reports both and the
  // combined shielded_spendable_zat. Optional so an older helper (orchard + total only) still parses.
  ironwood_spendable_zat?: number
  shielded_spendable_zat?: number
  chain_tip_height?: number
  total_zat: number
}

/**
 * Sync + read a registered vault's shielded balance from the helper's view-only wallet. It is a
 * watcher's read (the helper holds the UFVK, never a share). Slow (the helper syncs against
 * lightwalletd first). Returns `null` if no helper is configured or the vault is unknown.
 */
export async function vaultBalance(groupKeyHex: string): Promise<HelperBalance | null | WalletBusy> {
  return getJsonOrBusy<HelperBalance>(`/api/vault/balance?vault=${q(groupKeyHex)}`)
}

/** One recorded signing ceremony (ZecSafe-inspired reproducible evidence). All public. */
export type CeremonyRecord = {
  vault_id: string
  sighash: string
  signatures: string[]
  txid: string | null
  dry_run: boolean
  created_at_unix: number
}

/** The vault's ceremony trail (oldest first), or `null` if no helper / unknown vault. */
export async function vaultCeremonies(groupKeyHex: string): Promise<CeremonyRecord[] | null> {
  return (await getJson<{ ceremonies: CeremonyRecord[] }>(`/api/vault/ceremonies?vault=${q(groupKeyHex)}`))?.ceremonies ?? null
}

/**
 * Execute a READY proposal: the helper builds the PCZT for the proposal's payment, the browsers in
 * `room` sign over the relay, and (unless `dryRun`) the helper broadcasts and marks the proposal
 * `sent` with its txid. `dryRun` has no default: every caller says whether the send broadcasts, so
 * a forgotten flag is a type error rather than a silent dry run or a silent broadcast. Returns
 * the outcome (with the proposal's new `state`), or `null` on failure (e.g. 409 if not ready).
 */
export async function executeProposal(args: {
  vault: string
  proposalId: string
  relayBase: string
  room: string
  dryRun: boolean
  /** #288: firing a broadcast is a governance write. Bound to the proposal id. */
  proof?: WriteProof
  /** Called each time the send waits on a busy vault, so the screen can say it is trying again. */
  onBusy?: () => void
}): Promise<SendReply> {
  // A send can fail at any of ~7 stages (build/prove/sign/inject/broadcast); the helper returns a
  // precise `{error}` with an accurate status. We read that body instead of collapsing every
  // failure to null, so the UI can show WHY (CLAUDE.md §6.11, §11) instead of a generic guess.
  const base = helperBase()
  if (!base) return null
  try {
    const sent = JSON.stringify({
      vault: args.vault,
      relay_base: args.relayBase,
      room: args.room,
      dry_run: args.dryRun,
      ...(args.proof ?? {}),
    })
    const { res, body } = await fetchRetryingBusy(() => fetch(`${base}/api/vault/proposals/${q(args.proposalId)}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: sent,
    }), SEND_BUSY, args.onBusy)
    // Still busy after about two minutes: the coordinator did not start this send. `readReply` ends
    // it as busy, which keeps every signer's consent, unless the answer also named a txid or a state.
    const kind = busyOf(res.status, body)
    const stillBusy = busyWrite(kind) ? kind : undefined
    const data = body as
      | { txid: string | null; dry_run: boolean; state: string }
      | { error?: string; state?: unknown; txid?: unknown; reason?: unknown; held_until?: unknown }
      | null
    if (!res.ok) {
      const raw = data && 'error' in data && typeof data.error === 'string' ? data.error : ''
      // An error with a reason says where the send stopped, and it is not always "nothing was
      // broadcast": it may carry the state of the payment or a txid. `readReply` (send-outcome.ts)
      // is what tells the endings apart.
      const state = data && 'error' in data && typeof data.state === 'string' ? data.state : ''
      const txid = data && 'error' in data && typeof data.txid === 'string' && data.txid.trim() ? data.txid.trim() : ''
      // `reason` and `held_until` are the coordinator's structured account of a refusal caused by a
      // network upgrade (#638): kept, so the screen decides by them and not by the English text.
      const reason = data && 'reason' in data && typeof data.reason === 'string' ? data.reason : ''
      const heldUntil = data && 'held_until' in data && typeof data.held_until === 'number' ? data.held_until : undefined
      // #821: too large to sign, found at the send's last gate. Nothing was published or broadcast.
      const tooLarge = tooLargeOf(data)
      // #1053: an address that expired between the proposal and the send. Nothing was built.
      const expired = destinationExpiredOf(data)
      if (raw || stillBusy) {
        return {
          error: raw || 'vault busy',
          ...(tooLarge ? { tooLarge } : {}),
          ...(expired ? { expired } : {}),
          ...(stillBusy ? { busy: stillBusy } : {}),
          ...(state ? { state } : {}),
          ...(txid ? { txid } : {}),
          ...(reason ? { reason } : {}),
          ...(heldUntil !== undefined ? { heldUntil } : {}),
        }
      }
      // A gateway status with NO reason is the dangerous case (#280). The reply comes after a blocking
      // build+prove+broadcast that routinely outlives a proxy idle timeout. So
      // a bare 502 is at least as likely to mean "it went out and the answer was lost" as "nothing
      // happened". This used to return the sentence "Nothing was sent. Retry in a moment.", which is
      // the exact claim we cannot make - and the retry it invited is a double-spend attempt.
      // Any 5xx with no reason is the same case: a bare 500 can follow a broadcast too.
      if (res.status >= 500) return { unknown: true }
      return { error: `HTTP ${res.status}` }
    }
    // A success whose body was lost or is not the coordinator's answer says nothing about the send:
    // read as "no txid", it was a failure that withdrew every signature.
    if (!data || typeof data !== 'object' || !('txid' in data)) return { unknown: true }
    return data as { txid: string | null; dry_run: boolean; state: string }
  } catch {
    // No response at all. Same reasoning: the request may have been fully served.
    return { unknown: true }
  }
}
