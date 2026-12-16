// What this browser keeps for a vault in localStorage, behind ONE door (#868).
//
// A PROTECTED vault (one whose record holds the access secret S) keeps its sealed values as an
// AES-GCM envelope `{v, iv, ct}` under a key derived from S (`deriveLocalKey`, vault-secret.ts); an
// open vault and the local bridge keep what they always kept, byte for byte. The rules, each in this
// file only:
//   - the key exists while S is in the session: `session.ts` calls `vaultLocalUnlocked` /
//     `vaultLocalLocked` from the setters that put S in and take it out, so no unlock path can skip it;
//   - there is NO cache of values. A read is `getItem` + decrypt, so two tabs never diverge and
//     "not loaded yet" is not a state that could be mistaken for "empty";
//   - a read answers ok | absent | locked | unreadable. Only `ok` and `absent` can be written over,
//     and a change is `updateLocal`, serialized per key, so no caller reads-then-writes on its own;
//   - an envelope that does not open is moved aside (never overwritten) and the read says unreadable;
//   - the primitives take S explicitly (export and import hold S before the session does).
// Only a vault whose record carries `secretCipher` is protected: a web vault with no record on this
// device is neither read nor written. The envelope is a JSON OBJECT on purpose: a bundle from before
// this reads `[...obj]` / `.filter` on it and throws, where a bare string would parse to `[]` and be
// overwritten. One-way for whoever migrated: do not roll the app back past this.
// Known limits: key names carry the vault id and sizes show; another member of the vault holds S.
import { deriveLocalKey } from './vault-secret'
import { b64, unb64 } from './bytes'

// sealed: an envelope under S for a protected vault, the clear value for an open one and the bridge.
// ephemeral: for a protected vault held in MEMORY while unlocked and never written (the payroll draft);
//   for an open vault and the bridge, the clear value, as always.
// plain: not touched by this module yet (read and written by its own file).
type Policy = 'sealed' | 'ephemeral' | 'plain'
/** Every per-vault key this browser keeps. `sweep-removed.ts` and `remove-vault.ts` iterate THIS. */
export const VAULT_KEYS = {
  benef: { prefix: 'konclave.benef.', policy: 'sealed' },
  draft: { prefix: 'konclave.folha.rascunho.', policy: 'ephemeral' },
  recent: { prefix: 'konclave.recentPayees.', policy: 'sealed' },
  seen: { prefix: 'konclave.seen.', policy: 'plain' },
  status: { prefix: 'konclave.status.', policy: 'plain' },
  prf: { prefix: 'konclave.prf.', policy: 'plain' },
} as const satisfies Record<string, { prefix: string; policy: Policy }>
export type VaultKeyName = keyof typeof VAULT_KEYS
/** The unkeyed lists of earlier versions: whose vault they belong to cannot be known, so they are only dropped. */
const LEGACY_KEYS = ['konclave.recentPayees', 'konclave.folha.rascunho']
export const [LEGACY_RECENTS_KEY, LEGACY_DRAFT_KEY] = LEGACY_KEYS as [string, string]
export function clearLegacyKeys(): void { for (const k of LEGACY_KEYS) { try { localStorage.removeItem(k) } catch { /* storage unavailable */ } } }

export const vaultKey = (name: VaultKeyName, id: string): string => VAULT_KEYS[name].prefix + id
/** Where an envelope that would not open is moved. */
export const unreadableKey = (name: VaultKeyName, id: string): string => `konclave.unreadable.${name}.${id}`
/** Every key function, the quarantine's included: the one list a sweep and a removal read. */
export const ALL_VAULT_KEY_FNS: ReadonlyArray<(id: string) => string> = (Object.keys(VAULT_KEYS) as VaultKeyName[]).flatMap(
  (n) => [(id: string) => vaultKey(n, id), ...(VAULT_KEYS[n].policy === 'sealed' || VAULT_KEYS[n].policy === 'ephemeral' ? [(id: string) => unreadableKey(n, id)] : [])],
)

export type LocalRead = { s: 'ok'; value: unknown } | { s: 'absent' } | { s: 'locked' } | { s: 'unreadable' }
/** What a change function returns to say "this is not a value I can change": nothing is written. */
export const REFUSE = Symbol('refuse')
/** 'removed': a vault was removed from this browser since the change was made (this vault, or, in another
 *  tab, any vault: the tabs are not told which), so nothing was written and the change can be made again. */
export type LocalWrite = 'written' | 'locked' | 'unreadable' | 'removed' | 'failed'

const enc = new TextEncoder()
const aad = (id: string, name: string) => enc.encode(`konclave-local-v1|${id}|${name}`)
const bufOf = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer
const getRaw = (k: string): string | null => { try { return localStorage.getItem(k) } catch { return null } }

type Envelope = { v: 1; iv: string; ct: string }
/** A v1 envelope is exactly `{v, iv, ct}`, with an iv of 12 bytes and a ct in base64 that holds at least
 *  the 16-byte tag: anything else is not sealed, and is treated as a value in the clear. */
function asEnvelope(o: unknown): Envelope | null {
  const e = o as Partial<Envelope> | null
  if (!e || typeof e !== 'object' || Array.isArray(e) || Object.keys(e).length !== 3) return null
  if (e.v !== 1 || typeof e.iv !== 'string' || typeof e.ct !== 'string') return null
  try { return unb64(e.iv).length === 12 && unb64(e.ct).length >= 16 ? (e as Envelope) : null } catch { return null }
}
function envelopeOf(raw: string): Envelope | null {
  try { return asEnvelope(JSON.parse(raw)) } catch { return null }
}
async function seal(key: CryptoKey, id: string, name: string, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: bufOf(iv), additionalData: aad(id, name) }, key, enc.encode(text)))
  return JSON.stringify({ v: 1, iv: b64(iv), ct: b64(ct) })
}
async function open(key: CryptoKey, id: string, name: string, e: Envelope): Promise<string> {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bufOf(unb64(e.iv)), additionalData: aad(id, name) }, key, bufOf(unb64(e.ct)))
  return new TextDecoder().decode(pt)
}

// ---- the key, held by the session ----
const keys = new Map<string, Promise<CryptoKey>>()

/** S entered the session for `id`: the key is posted at once (no state of "opening") and anything
 *  still in the clear is sealed. Called from `session.ts` only. */
export function vaultLocalUnlocked(id: string, s: Uint8Array): void {
  const key = deriveLocalKey(s)
  keys.set(id, key)
  // A pass that fails (a full browser storage, most often) leaves the clear copy and the next unlock tries
  // again; what it left is read back from storage by `stillInClear`, so the failure is said, not swallowed.
  sealing.set(id, migrate(id, key).catch(() => undefined))
}
const sealing = new Map<string, Promise<void>>()
/** Runs this session's sealing pass for `id` again (after the member freed some room) and answers what
 *  it still left in the clear. Answers null, and does nothing, while the vault's key is not in the
 *  session: it did not try, which is not the same as "nothing left". */
export async function sealAgain(id: string): Promise<VaultKeyName[] | null> {
  const key = keys.get(id)
  if (!key) return null
  const prev = sealing.get(id)
  sealing.set(id, (async () => { await prev; await migrate(id, key) })().catch(() => undefined))
  const left = await stillInClear(id)
  // Locked while the pass ran: what is left was not tried with this key, so it is not an answer.
  return keys.has(id) ? left : null
}
/** A value the sealing pass would seal: present and not an envelope. One test, read by the pass and by
 *  `stillInClear`, so the notice and the pass cannot disagree. */
function inClear(raw: string | null): raw is string {
  return raw !== null && !envelopeOf(raw)
}
/** A clear value that is a JSON list (the book itself, in the clear form of an earlier version). */
function clearList(raw: string | null): raw is string {
  if (!inClear(raw)) return false
  try { return Array.isArray(JSON.parse(raw)) } catch { return false }
}
/** The same bytes under the key, checked to open back to them; null when they did not. */
async function sealed(key: CryptoKey, id: string, name: VaultKeyName, raw: string): Promise<string | null> {
  const out = await seal(key, id, name, raw) // the raw string, not a re-serialised value
  const e = envelopeOf(out)
  return e && (await open(key, id, name, e)) === raw ? out : null
}
/** Replace a clear value in `slot` by the same bytes under the key, only if the slot still holds them
 *  (compare-and-set). The one place a value is sealed where it lies. A full storage throws. */
async function sealWhereItLies(key: CryptoKey, id: string, name: VaultKeyName, slot: string, raw: string | null): Promise<void> {
  if (!inClear(raw)) return
  const out = await sealed(key, id, name, raw)
  if (out !== null && getRaw(slot) === raw) localStorage.setItem(slot, out)
}
/** The sealed names of `id` that still hold a value in the clear, in place or set aside, once this
 *  session's sealing pass has ended, read from storage itself (not from a note the pass kept). Empty while the vault's key is not
 *  in the session: nothing was tried, and the known limit covers what an earlier version saved. */
export async function stillInClear(id: string): Promise<VaultKeyName[]> {
  await sealing.get(id)
  if (!keys.has(id)) return []
  return (Object.keys(VAULT_KEYS) as VaultKeyName[]).filter((name) => {
    if (VAULT_KEYS[name].policy !== 'sealed') return false
    return inClear(getRaw(vaultKey(name, id))) || inClear(getRaw(unreadableKey(name, id)))
  })
}
/** How many times `id` was removed from this device in this page. A change captures it when it is made
 *  and lands only while it is unchanged, so a change still queued at a removal does not write the vault's
 *  data back. */
const removals = new Map<string, number>()
const removalsOf = (id: string): number => removals.get(id) ?? 0
/** A check taken now: true while `id` has not been removed from this device since. */
export function stillHere(id: string): () => boolean {
  const at = removalsOf(id)
  return () => removalsOf(id) === at
}
/** The most recent removals in this browser, by any tab: a random token per removal, newest last, no
 *  vault id. A change reads it just before it writes, so a change queued in one tab does not write back a
 *  vault removed in another. A removal another tab made stops every change queued here, whatever its
 *  vault: that change answers 'removed' and can be made again. The removals this page made itself are
 *  known (`removedHere`, and by vault in `removals`), so they stop only a change to the vault removed.
 *  Storage cleared meanwhile, or more removals than the list keeps, also answer 'removed'.
 *  Across tabs this is best effort, not a lock: a browser may show one tab another tab's write late, and
 *  two tabs adding a removal at the same moment can lose one of the two. What lands in that window is
 *  cleared when the app next opens (`sweep-removed.ts`). */
const REMOVED = 'konclave.removed'
const REMOVED_KEPT = 64
function removedList(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(REMOVED) ?? '[]')
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string') : []
  } catch { return [] }
}
const removedHere = new Set<string>()
/** `id` was removed from this device: what is still queued for it does not land, and its key leaves the
 *  session. Called from `remove-vault.ts` only, before it clears the storage. Returns what to call once
 *  that clearing is done: when storage was too full to note the removal for the other tabs, it tries
 *  again there, with the room the clearing made. */
export function vaultLocalForgotten(id: string): () => void {
  removals.set(id, removalsOf(id) + 1)
  const t = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('')
  removedHere.add(t)
  const tell = (): boolean => {
    try { localStorage.setItem(REMOVED, JSON.stringify([...removedList(), t].slice(-REMOVED_KEPT))); return true }
    catch { return false } // storage full or blocked: this page still knows
  }
  const told = tell()
  vaultLocalLocked(id)
  return () => { if (!told) tell() }
}
/** The newest removal token when a change is made ('' when there is none). */
const lastRemoved = (): string => removedList().at(-1) ?? ''
/** Whether every removal since `last` was made by this page (each of a vault other than this one: one of
 *  this vault is caught first, by `removals`). */
function removedOnlyHere(last: string): boolean {
  const now = removedList()
  const from = last === '' ? 0 : now.indexOf(last) + 1
  if (last !== '' && from === 0) return false // cleared, or rolled off the list
  return now.slice(from).every((t) => removedHere.has(t))
}
/** How many times `id` was locked in this page. A change that seals with the session's key lands only
 *  while it is unchanged. Counted, not read from the key itself: S set again without a lock (a second
 *  unlock) posts a new key for the same S, and a change queued then still lands. */
const locks = new Map<string, number>()
const locksOf = (id: string): number => locks.get(id) ?? 0
/** S left the session for `id`. */
export function vaultLocalLocked(id: string): void {
  locks.set(id, locksOf(id) + 1)
  keys.delete(id)
  sealing.delete(id)
  for (const k of [...memory.keys()]) if (k.endsWith(`.${id}`)) memory.delete(k)
}
/** What a protected vault keeps in memory only (the ephemeral names), as the JSON text. */
const memory = new Map<string, string>()
/** Where `name` is kept for `id` right now: 'memory' for an ephemeral name on a vault unlocked in this
 *  session, else 'storage'. One answer for the screens that say where a draft is. */
export function keptIn(id: string, name: VaultKeyName): 'memory' | 'storage' {
  return VAULT_KEYS[name].policy === 'ephemeral' && keys.has(id) ? 'memory' : 'storage'
}
/** How many times each key was cleared in this page. A change captures it when it is made and lands only
 *  while it is unchanged, so a change still queued at a clear does not write the value back. */
const clears = new Map<string, number>()
const clearsOf = (k: string): number => clears.get(k) ?? 0
/** Forget everything kept for `id` under `name`: the stored value, the one set aside, the memory copy, and
 *  any change to it still queued. */
export function clearLocal(id: string, name: VaultKeyName): void {
  clears.set(vaultKey(name, id), clearsOf(vaultKey(name, id)) + 1)
  memory.delete(vaultKey(name, id))
  for (const k of [vaultKey(name, id), unreadableKey(name, id)]) { try { localStorage.removeItem(k) } catch { /* storage unavailable */ } }
}

// ---- protected or open, decided in one place ----
/** With no key: the vault's RECORD decides, read each time (nothing cached to go stale on an import or an
 *  upgrade, #406): a protected record is 'locked' (neither read nor written), an open one 'plain'; records
 *  that cannot be read are 'locked'. Only when there is no record does the answer come from whether this is the
 *  local bridge: on the bridge these keys are kept as they always were ('plain'), on the web a vault
 *  with no record here is 'locked'. That is api.ts's `IS_NET`, the value the screens chose their path
 *  with, and the one reading of it: not a second reading of the coordination mode, which could change
 *  under a running tab. */
async function modeWithoutKey(id: string): Promise<'plain' | 'locked'> {
  const bridge = async () => ((await import('./api')).IS_NET ? 'locked' : 'plain')
  try {
    const rec = (await (await import('./storage')).readVaults()).find((v) => v.id === id)
    if (!rec) return await bridge()
    return rec.secured ? 'locked' : 'plain'
  } catch { return 'locked' } // records that cannot be read may hide a protected vault: never plain
}

// ---- reads ----
/** Move a value that did not open aside. `key` is the vault's when the caller holds it: the value is then
 *  kept under it (an envelope that did not open is kept as it came). Runs inside the key's chain from
 *  `change`, the pass or `discardUnreadable`, and outside it from a plain read (`readLocal`, `readSealed`): every write is
 *  decided after the wait, against the slot as it is then, so it does not queue itself again. */
async function quarantine(key: CryptoKey | null, id: string, name: VaultKeyName, raw: string): Promise<void> {
  const q = unreadableKey(name, id)
  const here = vaultKey(name, id)
  try {
    const kept = key && inClear(raw) ? await sealed(key, id, name, raw) : raw
    if (kept === null) return // did not seal: the value stays where it is, and the pass tries again
    // Decided after the wait, in one synchronous step: a value no longer in place (discarded, rewritten
    // by another tab) is not brought back.
    if (getRaw(here) !== raw) return
    if (getRaw(q) !== null) { if (kept !== raw) localStorage.setItem(here, kept); return } // never overwrite an earlier one
    localStorage.setItem(q, kept)
    localStorage.removeItem(here)
    console.error(`vault-local: ${name} for vault ${id.slice(0, 8)} did not open; kept aside`)
  } catch { /* storage blocked or full: what is in place stays, and the pass says so */ }
}
async function readWith(key: CryptoKey | null, id: string, name: VaultKeyName): Promise<LocalRead> {
  const sealed = VAULT_KEYS[name].policy === 'sealed'
  const raw = getRaw(vaultKey(name, id))
  // A copy set aside stays the answer: once the value was moved, "nothing here" would read as an empty
  // book and be exported, or written over, as one.
  if (raw === null) return sealed && getRaw(unreadableKey(name, id)) !== null ? { s: 'unreadable' } : { s: 'absent' }
  const e = envelopeOf(raw)
  try {
    if (e && !key) return { s: 'locked' }
    const value = JSON.parse(e && key ? await open(key, id, name, e) : raw) as unknown // no envelope: the clear form, until sealed
    if (sealed && !Array.isArray(value)) throw new Error('not a list') // a book is a list: any other shape is not the book
    return { s: 'ok', value }
  } catch {
    await quarantine(key, id, name, raw)
    return { s: 'unreadable' }
  }
}
/** Read with S given explicitly (export, import); `null` = a vault with no S, read in the clear. */
export async function readSealed(s: Uint8Array | null, id: string, name: VaultKeyName): Promise<LocalRead> {
  return readWith(s ? await deriveLocalKey(s) : null, id, name)
}
/** Read with the session's key. */
export async function readLocal(id: string, name: VaultKeyName): Promise<LocalRead> {
  if (VAULT_KEYS[name].policy === 'plain') return readWith(null, id, name)
  const k = keys.get(id)
  if (k && VAULT_KEYS[name].policy === 'ephemeral') {
    const m = memory.get(vaultKey(name, id))
    return m === undefined ? { s: 'absent' } : { s: 'ok', value: JSON.parse(m) as unknown }
  }
  if (k) return readWith(await k, id, name)
  return (await modeWithoutKey(id)) === 'plain' ? readWith(null, id, name) : { s: 'locked' }
}

// ---- writes: serialized per key, compare-and-set against another tab ----
const chains = new Map<string, Promise<unknown>>()
function serialized<T>(k: string, run: () => Promise<T>): Promise<T> {
  const guarded = () => (typeof navigator !== 'undefined' && navigator.locks ? navigator.locks.request(`konclave-local:${k}`, run) : run())
  const next = (chains.get(k) ?? Promise.resolve()).then(guarded, guarded)
  chains.set(k, next.catch(() => undefined))
  return next
}
/** The change itself. Runs INSIDE the key's chain: whatever has to be learned first (the key, whether the
 *  vault is protected) is learned there too, so two changes made in order cannot swap while one of them
 *  waits to find out. */
async function change(key: CryptoKey | null, id: string, name: VaultKeyName, fn: (cur: unknown) => unknown, stale: Stale): Promise<LocalWrite> {
  const k = vaultKey(name, id)
  for (let attempt = 0; attempt < 50; attempt++) {
    const before = getRaw(k)
    const cur = await readWith(key, id, name)
    if (cur.s === 'locked') return 'locked'
    if (cur.s === 'unreadable') return 'unreadable'
    const next = fn(cur.s === 'ok' ? cur.value : undefined)
    if (next === REFUSE) return 'unreadable'
    const text = JSON.stringify(next)
    const out = key ? await seal(key, id, name, text) : text
    try {
      if (getRaw(k) !== before) continue // another tab wrote meanwhile: read again, do not lose its change
      const gone = stale() // checked in the same synchronous step as the write: nothing can lock or remove between them
      if (gone) return gone
      localStorage.setItem(k, out)
      return 'written'
    } catch { return 'failed' }
  }
  return 'failed'
}
/** True while no removal stops a change to `id` that began when this was taken: the vault was not removed
 *  by this page, and every removal another tab made since is one this page made itself. Taken before a
 *  wait, read in the same synchronous step as the write. The one removal check: a queued change, a read of
 *  the coordinator, a passkey prompt and an unlock all take it. */
export type Kept = () => boolean
export function whileKept(id: string): Kept {
  const removed = removalsOf(id)
  const last = lastRemoved()
  return () => removalsOf(id) === removed && (lastRemoved() === last || removedOnlyHere(last))
}
/** Why a queued change must not land any more, or null while it still may: the vault was removed from
 *  this device since the change was made ('removed'), the value cleared since ('failed'), or, for a change
 *  that seals with the session's key, the vault was locked since ('locked'). Decided when the change is
 *  made, read just before it writes. */
type Stale = () => LocalWrite | null
function staleAfter(id: string, name: VaultKeyName, withSessionKey: boolean, kept: Kept = whileKept(id)): Stale {
  const cleared = clearsOf(vaultKey(name, id))
  const locked = locksOf(id)
  return () => {
    if (!kept()) return 'removed'
    if (clearsOf(vaultKey(name, id)) !== cleared) return 'failed'
    return withSessionKey && locksOf(id) !== locked ? 'locked' : null
  }
}
/** Change a value: `fn` gets the current one (undefined when absent). Writes only over ok or absent. */
export async function updateLocal(id: string, name: VaultKeyName, fn: (cur: unknown) => unknown): Promise<LocalWrite> {
  if (VAULT_KEYS[name].policy === 'plain') { const stale = staleAfter(id, name, false); return serialized(vaultKey(name, id), () => change(null, id, name, fn, stale)) }
  const k = keys.get(id)
  const stale = staleAfter(id, name, k !== undefined)
  if (k && VAULT_KEYS[name].policy === 'ephemeral') {
    const cur = memory.get(vaultKey(name, id))
    const next = fn(cur === undefined ? undefined : (JSON.parse(cur) as unknown))
    if (next === REFUSE) return 'unreadable'
    memory.set(vaultKey(name, id), JSON.stringify(next)) // memory only: this vault is protected and unlocked
    return 'written'
  }
  return serialized(vaultKey(name, id), async () => {
    if (k) return change(await k, id, name, fn, stale)
    return (await modeWithoutKey(id)) === 'plain' ? change(null, id, name, fn, stale) : 'locked'
  })
}
/** Write with S given explicitly (an import holds S before the session does). `null` = in the clear.
 *  `kept` is taken where the change began (an import takes it before it writes the record). */
export async function writeSealed(s: Uint8Array | null, id: string, name: VaultKeyName, value: unknown, kept: Kept = whileKept(id)): Promise<LocalWrite> {
  const stale = staleAfter(id, name, false, kept) // S comes with the call, not from the session: only a removal or a clear stops it
  return serialized(vaultKey(name, id), async () => change(s ? await deriveLocalKey(s) : null, id, name, () => value, stale))
}

/** The NEWEST copy of a value that would not open: the one still in place when a later bad value found
 *  the aside key already taken (the aside key holds the first one), else the one set aside. Opaque;
 *  only a backup carries it. */
export function heldAside(id: string, name: VaultKeyName): string | null {
  return getRaw(vaultKey(name, id)) ?? getRaw(unreadableKey(name, id))
}
/** What the member chose to let go of: a value of `id` that does not open here (the copy set aside, and
 *  one still in place that does not open either). Decided on the key's chain, by the same read the
 *  screens use, so a value that opens is never removed. 'locked' (and nothing touched) while a protected
 *  vault's key is not in the session; 'nothing' when there was nothing unreadable to let go of (or what
 *  was read changed meanwhile); 'restored' when a copy set aside that is a list went back in place and
 *  nothing was removed; 'failed' when storage refused a step (the copy set aside stays where it is). */
export async function discardUnreadable(id: string, name: VaultKeyName): Promise<'discarded' | 'restored' | 'nothing' | 'locked' | 'failed'> {
  if (VAULT_KEYS[name].policy !== 'sealed') return 'nothing'
  return serialized(vaultKey(name, id), async () => {
    const k = keys.get(id)
    if (!k && (await modeWithoutKey(id)) === 'locked') return 'locked'
    const cur = await readWith(k ? await k : null, id, name)
    if (cur.s !== 'unreadable') return cur.s === 'locked' ? 'locked' : 'nothing'
    const q = unreadableKey(name, id)
    const here = vaultKey(name, id)
    const rawQ = getRaw(q)
    const rawHere = getRaw(here)
    // A copy set aside that is a list (it reads as a list) is the member's book:
    // it is not let go of. Decided on its own, apart from the put-back below.
    const eq = rawQ === null ? null : envelopeOf(rawQ)
    if (await asideBook(k ? await k : null, id, name, rawQ)) {
      // The list goes back in place of whatever did not open there (both slots as read), so the next read
      // opens it.
      try {
        const back = !eq && k ? await sealed(await k, id, name, rawQ as string) : rawQ
        if (back === null) return 'failed'
        if (getRaw(here) !== rawHere || getRaw(q) !== rawQ) return 'nothing'
        localStorage.setItem(here, back)
        localStorage.removeItem(q)
        return 'restored'
      } catch { return 'failed' }
    }
    // Each slot goes only if it still holds the exact value read in this call.
    try {
      if (getRaw(q) === rawQ) localStorage.removeItem(q)
      if (getRaw(here) === rawHere) localStorage.removeItem(here)
      return 'discarded'
    } catch { return 'failed' }
  })
}
/** The book a copy set aside holds, or null when it holds none: a list in the clear, or an envelope that
 *  opens under `key` to a list. The one reading of "a copy set aside that reads as a list is the book",
 *  for the discard and for the import (through `asideBookGiven`), so the two cannot disagree. */
async function asideBook(key: CryptoKey | null, id: string, name: VaultKeyName, raw: string | null): Promise<unknown[] | null> {
  if (raw === null) return null
  const e = envelopeOf(raw)
  if (e && !key) return null
  try {
    const value = JSON.parse(e && key ? await open(key, id, name, e) : raw) as unknown
    return Array.isArray(value) ? value : null
  } catch { return null } // does not open, or is not JSON: not the book
}
/** `asideBook` with S given explicitly (a backup's own S at the import); `undefined` = no S. */
export async function asideBookGiven(s: Uint8Array | undefined, id: string, name: VaultKeyName, raw: string): Promise<unknown[] | null> {
  try { return await asideBook(s ? await deriveLocalKey(s) : null, id, name, raw) }
  catch { return null } // an S the key cannot be derived from opens nothing
}
/** True when `raw` is an envelope that opens under `key` for this vault and name. */
async function opensUnder(key: CryptoKey, id: string, name: VaultKeyName, raw: string): Promise<boolean> {
  const e = envelopeOf(raw)
  if (!e) return false
  try { await open(key, id, name, e); return true } catch { return false }
}
/** Keep a copy that came from a backup, aside, where an unreadable one of this device would go. With
 *  the backup's S (a protected vault) a copy that does not open under it is sealed under it first, so it is
 *  not kept in the clear; when that cannot be done it is not kept here (the backup file still holds it). */
export async function keepAside(s: Uint8Array | undefined, id: string, name: VaultKeyName, raw: string, kept: Kept = whileKept(id)): Promise<void> {
  const q = unreadableKey(name, id)
  const stale = staleAfter(id, name, false, kept) // like writeSealed: only a removal or a clear stops it, read after the sealing
  // In the queue of the value it belongs to, where the sealing pass also handles the aside slot.
  await serialized(vaultKey(name, id), async () => {
    try {
      let value: string | null = raw
      if (s) {
        const key = await deriveLocalKey(s)
        if (!(await opensUnder(key, id, name, raw))) value = await sealed(key, id, name, raw)
      }
      if (value !== null && stale() === null && localStorage.getItem(q) === null) localStorage.setItem(q, value)
    } catch { /* storage blocked, or an S the key cannot be derived from */ }
  })
}

/** An envelope that arrives as DATA (a backup written by an older tab carries the sealed book as its
 *  book), opened with the S of the vault it belongs to. The list inside, or undefined when it is not a
 *  v1 envelope for this vault and name or does not open. */
export async function openEnvelopeGiven(s: Uint8Array, id: string, name: VaultKeyName, value: unknown): Promise<unknown[] | undefined> {
  const e = asEnvelope(value)
  if (!e) return undefined
  try {
    const list = JSON.parse(await open(await deriveLocalKey(s), id, name, e)) as unknown
    return Array.isArray(list) ? list : undefined
  } catch { return undefined }
}

// ---- migration: the clear copy is replaced by an envelope of the same bytes ----
async function migrate(id: string, keyP: Promise<CryptoKey>): Promise<void> {
  // A pass queued behind another (sealAgain) may start after the vault locked: it then touches nothing,
  // so it neither refills the memory the lock emptied nor writes under a key the session no longer holds.
  if (keys.get(id) !== keyP) return
  const pending: Promise<unknown>[] = []
  // Every change is queued in this one synchronous pass, so a change made right after the unlock lines up behind it.
  for (const name of Object.keys(VAULT_KEYS) as VaultKeyName[]) {
    const k = vaultKey(name, id)
    // A protected vault's draft lives in memory now: the clear copy an earlier version left is deleted.
    if (VAULT_KEYS[name].policy === 'ephemeral') {
      // Brought into memory first (unless this session already has one), so the member does not lose it once.
      try {
        const raw = getRaw(k)
        if (raw !== null && !memory.has(k)) { JSON.parse(raw); memory.set(k, raw) }
      } catch { /* not JSON: nothing to bring over */ }
      try { localStorage.removeItem(k) } catch { /* storage unavailable */ }
      continue
    }
    if (VAULT_KEYS[name].policy !== 'sealed') continue
    pending.push(serialized(k, async () => {
      const key = await keyP
      const raw = getRaw(k)
      // The slot in place has its own try, so it cannot keep the aside one in the clear. The aside slot
      // is last: its failure ends only this list's pass.
      try {
        if (inClear(raw)) {
          if (clearList(raw)) await sealWhereItLies(key, id, name, k, raw) // one write replaces the clear copy; a full quota leaves it
          else await quarantine(key, id, name, raw)
        }
      } catch { /* this slot stays as it was; the aside slot is still tried */ }
      // Then the aside slot, through the same helper.
      const q = unreadableKey(name, id)
      await sealWhereItLies(key, id, name, q, getRaw(q))
    }))
  }
  await Promise.allSettled(pending) // every list's pass has ended, the ones that failed included
}
