// Encrypted on-device vault persistence (Marco 5).
//
// The /net vault's per-device secret share lives only in memory today, so a page reload loses
// the vault. This module persists it in IndexedDB, with the secret bytes encrypted at rest under
// a key derived from a user passphrase (PBKDF2 -> AES-GCM, both via WebCrypto). Only public
// metadata (group key, address, roster) is kept in the clear so vaults can be listed for unlock;
// the secret share, `S` and the viewing key are NEVER written except as AES-GCM ciphertext.
//
// No dependencies: raw IndexedDB + crypto.subtle, with feature detection and explicit errors so a
// missing/blocked API surfaces a clear failure instead of a silent loss (a boundary, §6.8).

import { clearPayrollDraft } from './payroll-draft'
import { bytesToHex as hex, hexToBytes as unhex } from './bytes'
import { newPassphraseProblem } from './passphrase'
import { readSealed, writeSealed, openEnvelopeGiven, heldAside, keepAside, asideBookGiven, whileKept, type Kept } from './vault-local'
import { storageError } from './storage-errors'
import { addressText } from './approved-payment'
import { CREATION_PROTOCOL } from './creation-protocol'
import { assertShareIsThisSeats } from './share-check'
import { ensureWasm } from './wasm-ready'
import { floorCeiling, formatSupport } from './wasm-pkg/konclave_wasm.js'

const DB_NAME = 'konclave'
const STORE = 'vaults'
const DB_VERSION = 1
/**
 * The PBKDF2 count a record sealed **before** the parameter was stored must be opened with. It is
 * history, not policy: never change it, or every such record stops opening.
 */
const PBKDF2_ITERS_LEGACY = 210_000

/**
 * The count NEW records are sealed with (#435).
 *
 * 600,000, OWASP's floor for PBKDF2-HMAC-SHA256. Phase one of the migration (#443) made the count
 * travel with the ciphertext; this is phase two (#479), and a record keeps opening at its own count.
 */
// OWASP's PBKDF2 guidance is per HASH, and the two numbers look interchangeable: 600k for
// HMAC-SHA256, ~210k for SHA-512. `deriveKey` uses SHA-256 and this was 210k - the SHA-512 number
// paired with the SHA-256 hash, so it was short by roughly 3x (#479).
//
// Raising it is safe only because #443 made the count travel WITH the ciphertext: every vault and
// every backup already sealed keeps opening at its own count, and only new writes use this one. A
// record at an older count is re-sealed at this one the next time its passphrase opens it (not on a
// passkey unlock, and not while one of its sealed fields does not open).
//
// Measured before choosing: 27ms at 210k, 71ms at 600k on a laptop - so a few hundred ms on a
// phone, once per unlock. That is a fair price for three times the work an attacker must do.
const PBKDF2_ITERS = 600_000
/** Exposed for the test that checks the count matches the HASH in use - the two OWASP numbers look
 *  interchangeable and the wrong pairing is invisible at `deriveKey`'s call site. */
export const PBKDF2_ITERS_FOR_TESTS = PBKDF2_ITERS

/**
 * The most rounds a sealed record or a backup may name. About eight times today's count: room for a
 * later raise (a record above today's count keeps opening). `scripts/open-export.mjs` holds the
 * same two numbers and a test compares the two rules.
 */
const PBKDF2_ITERS_MAX = 5_000_000

/** The count a record or backup was sealed with, from its stored field: absent means the legacy
 *  count; otherwise a whole number from the legacy count to the ceiling, or refused. The one rule
 *  every derivation reads, through `deriveKey`. */
export function kdfItersOf(field: unknown): number {
  if (field === undefined || field === null) return PBKDF2_ITERS_LEGACY
  if (typeof field !== 'number' || !Number.isInteger(field) || field < PBKDF2_ITERS_LEGACY || field > PBKDF2_ITERS_MAX) {
    throw storageError('corrupt', 'The saved data names a key-derivation count this app does not accept')
  }
  return field
}

/**
 * Vault governance policy, set at creation and propagated to every device (public metadata).
 * `quorum` = sensitive metadata changes (signer names, beneficiaries) are group decisions;
 * `open` = any member edits directly. This is a PRODUCT rule the app helps a group honor, NOT a
 * cryptographic lock: moving funds always needs the FROST quorum regardless of this setting.
 * Undefined on older records is treated as `open` (the historical behavior) by the UI.
 */
export type Governance = 'open' | 'quorum'

/** Public, cleartext metadata kept for listing/unlock. Contains no secret material. */
export interface VaultPublic {
  id: string
  name?: string // user-given vault name (public metadata); falls back to a generated one in the UI
  governance?: Governance
  myName?: string // the name THIS device chose at create/join - lets the UI mark "you" correctly
  creatorName?: string // who set up the vault (propagated) - marks the creator, not a rotating coordinator
  groupKey: string // hex of the 32-byte group verifying key (the vault's public identity)
  address: string
  roster: string[]
  createdAt: number
  /** #388: whether this vault holds the per-vault secret S (its reads + signing room are gated).
   *  `false` = a legacy/open vault (a leaked id can read its books). Derived from the presence of the
   *  sealed S, never the secret itself, so it is safe to expose without unlocking. */
  secured?: boolean
  /** Set (false) only by an import whose backup carried saved people that could not be saved here. */
  peopleSaved?: boolean
  /** #784: whether the record still carries the viewing key IN THE CLEAR, as imports wrote it before
   *  #599. Presence only, derived here so no screen touches the value; the value itself is never
   *  listed. True means the passphrase has not been typed on this device since; `loadVault` seals
   *  the key and removes the clear field. */
  plainViewingKey?: boolean
  /** The vault's internal (change) receiver, captured once (#281). Present means the money gate can
   *  tell this vault's own change from a stranger; absent means UNKNOWN, and the gate must stay
   *  unarmed rather than read it as an empty allowlist. */
  changeReceiver?: string
  /** Saved before every member had saved its share: no screen shows or adopts an address for it
   *  until the creation finishes (`vaultIsFinished`). */
  pending?: boolean
  /** The quorum every member confirmed at creation (public), to compare with the coordinator's. */
  threshold?: number
  total?: number
  /** The creation protocol the vault was made with (creation-protocol.ts); absent for a vault made
   *  before it was recorded. The vault's, never the app's. */
  cp?: number
  /** Every member's share was proven saved (the ceremony's verified `done` from each seat) before
   *  the registration was attempted: written by `finishVault` ahead of any network call. Absent on
   *  records older than that, whose finish is asked of the member. */
  /** Protocol 3: the package and the seats' certificates, public material, until it is registered. */
  pinBundle?: string
  /** This creation was stopped on this device, and why. Nothing finishes it. */
  abandoned?: string
  /** The member said they compared the viewing code with the others. */
  codeCompared?: boolean
  /** Protocol 3: whether the address and change receiver below were derived from the vault's own key here. */
  receiversState?: 'verified' | 'refused'
  /** Protocol 3: the code of the viewing key this device verified, and of one it refused. */
  viewingFingerprint?: string
  servedFingerprint?: string
  allSaved?: boolean
  /** The coordinator's base URL the registration was attempted against (public). */
  coordinator?: string
}

/** Whether a saved vault finished creation: every member saved its share and the coordinator holds
 *  it with the confirmed quorum. The one predicate every reader of a vault's address uses. */
export function vaultIsFinished(v: { pending?: boolean }): boolean {
  return !v.pending
}

/** Plaintext payload handed to saveVault; `sealedShare` is the secret to be encrypted at rest. */
export interface VaultData {
  name?: string
  governance?: Governance
  myName?: string
  creatorName?: string
  groupKey: Uint8Array
  address: string
  roster: string[]
  sealedShare: Uint8Array
  /** The per-vault access secret S (#388): every seated member holds it, an id-only outsider does
   *  not. Sealed at rest like the share. Optional so vaults created before #388 still save/load. */
  accessSecret?: Uint8Array
  /** The height the vault's wallet must scan FROM (#434/#480). Not a secret - a block number - but
   *  losing it is expensive in one direction: a wallet rebuilt without it starts at NOW and never
   *  sees the notes the vault already holds, and there is no rescan. `undefined` means "this device
   *  never learned it", never "start at zero". */
  birthday?: number
  pending?: boolean
  threshold?: number
  total?: number
  /** The creation protocol the vault was made with (creation-protocol.ts); absent for a vault made
   *  before it was recorded. The vault's, never the app's. */
  cp?: number
}

/** What loadVault returns after decrypting: the same shape, group key back as bytes. */
export interface VaultLoaded {
  name?: string
  governance?: Governance
  myName?: string
  creatorName?: string
  groupKey: Uint8Array
  address: string
  roster: string[]
  sealedShare: Uint8Array
  createdAt: number
  /** The per-vault access secret S (#388), or undefined for a vault saved before #388. */
  accessSecret?: Uint8Array
  /** The vault's UFVK, when this device has learned it (#214). View-only: it reads the vault's
   *  whole history and cannot move a coin. Undefined until fetched, and for an open vault that
   *  cannot fetch it at all. */
  ufvk?: string
  birthday?: number
  /** The pinned internal (change) receiver (#281), when this device captured one. */
  changeReceiver?: string
  /** Creation not finished on this device (see `vaultIsFinished`), and the quorum the members confirmed. */
  pending?: boolean
  threshold?: number
  total?: number
  /** The creation protocol the vault was made with (creation-protocol.ts); absent for a vault made
   *  before it was recorded. The vault's, never the app's. */
  abandoned?: string
  /** The member said they compared the viewing code with the others. */
  codeCompared?: boolean
  cp?: number
}

// Internal on-disk record. `cipher`/`salt`/`iv` protect `sealedShare`; `secretCipher`/`secretIv`
// protect the #388 access secret under the SAME derived key (a distinct iv per GCM rule), and
// `ufvkCipher`/`ufvkIv` the viewing key (#599); the rest is public. `secret*` are absent on pre-#388
// records.
interface VaultRecord {
  id: string
  name?: string
  governance?: Governance
  myName?: string
  creatorName?: string
  groupKey: string
  address: string
  roster: string[]
  createdAt: number
  salt: Uint8Array
  iv: Uint8Array
  cipher: Uint8Array
  secretIv?: Uint8Array
  secretCipher?: Uint8Array
  /** The PBKDF2 count this envelope was sealed with (#435). Absent means the legacy count: the
   *  parameter has to travel with the ciphertext, or raising it locks every existing record. */
  kdfIters?: number
  /** The vault's UFVK once this device has it (#214), so an export can carry it and a restore
   *  can rebuild the vault rather than only the seat. It cannot move a coin, but it reads the vault's
   *  whole history and cannot be rotated, so it is sealed like `S` (#599). */
  ufvkIv?: Uint8Array
  ufvkCipher?: Uint8Array
  /** The same key IN THE CLEAR, as imports wrote it from #447 until #599. Never written any more:
   *  read only so `loadVault` can seal it and remove it. */
  ufvk?: string
  birthday?: number
  /** The vault's internal (change) receiver, as the helper published it (#281). WRITE-ONCE: only
   *  `recordChangeReceiver` sets it, and only when the slot is empty. The device cannot derive this
   *  - `zcash-sign generate` mints the viewing key from a random `sk` it discards - so it is told,
   *  once, and pinned. Pinning is the whole point: a helper that turns hostile later cannot re-answer
   *  with an attacker's receiver and have the gate accept it as "our change". */
  changeReceiver?: string
  pending?: boolean
  threshold?: number
  total?: number
  /** The creation protocol the vault was made with (creation-protocol.ts); absent for a vault made
   *  before it was recorded. The vault's, never the app's. */
  cp?: number
  /** Protocol 3: the package and the seats' certificates, public material, until it is registered. */
  pinBundle?: string
  /** This creation was stopped on this device, and why. Nothing finishes it. */
  abandoned?: string
  /** The member said they compared the viewing code with the others. */
  codeCompared?: boolean
  /** Protocol 3: whether the address and change receiver below were derived from the vault's own key here. */
  receiversState?: 'verified' | 'refused'
  /** Protocol 3: the code of the viewing key this device verified, and of one it refused. */
  viewingFingerprint?: string
  servedFingerprint?: string
  allSaved?: boolean
  coordinator?: string
}


/** What this browser promises about the stored share. `unknown` is its own answer, not a `false`. */
export type StoragePersistence = 'persisted' | 'evictable' | 'unknown'

/**
 * Ask the browser to mark this origin's storage as persistent, so the encrypted share is NOT
 * evicted under storage pressure or the ~7-day inactivity clear (Safari ITP is the worst case).
 * Best-effort: Chromium/Firefox grant it on engagement/PWA-install; iOS Safari usually declines.
 * Call it from a user gesture (right after the user commits a share) for the best chance.
 *
 * Returns THREE states, not a boolean, and that distinction is the point of #307: a browser with
 * no Storage API has not refused, it has failed to answer. Collapsing that into `false` - or into
 * a silently discarded result, which is what shipped - is how a member ends up on a browser that
 * will quietly delete their key share while the app assures them nothing is wrong.
 */
export async function storagePersistence(
  nav: Navigator | undefined = typeof navigator === 'undefined' ? undefined : navigator,
): Promise<StoragePersistence> {
  try {
    if (!nav?.storage?.persist) return 'unknown'
    if (await nav.storage.persisted()) return 'persisted'
    return (await nav.storage.persist()) ? 'persisted' : 'evictable'
  } catch {
    return 'unknown'
  }
}

/**
 * Whether to tell the member their share can be deleted from under them.
 *
 * Anything but a granted persistence warns, `unknown` included. The costs are not symmetric: a
 * missed warning loses a key share and there is no recovery path today (#58 has the primitive and
 * neither the transport nor the UI), while a false warning is a banner someone reads twice. Same
 * fail-closed rule the propose gate follows: "I do not know" is never "all clear".
 */
export function warnsAboutEviction(state: StoragePersistence): boolean {
  return state !== 'persisted'
}

/** True when this browser has both IndexedDB and WebCrypto (AES-GCM/PBKDF2 live under subtle). */
export function storageAvailable(): boolean {
  try {
    return (
      typeof indexedDB !== 'undefined' &&
      typeof crypto !== 'undefined' &&
      typeof crypto.subtle !== 'undefined' &&
      typeof crypto.getRandomValues === 'function'
    )
  } catch {
    return false
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this browser'))
      return
    }
    let req: IDBOpenDBRequest
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION)
    } catch (e) {
      reject(new Error('Could not open the local database: ' + String(e)))
      return
    }
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' })
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('Failed to open the local database'))
  })
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new Error('Local database transaction aborted'))
    tx.onerror = () => reject(tx.error ?? new Error('Local database transaction failed'))
  })
}

function reqDone<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('Local database request failed'))
  })
}

/**
 * Derive the AES key. `iters` is REQUIRED at every call site rather than defaulted, so a new site
 * cannot silently inherit the wrong one: reads must pass what the record stores, writes must pass
 * what we currently seal with, and those are allowed to differ (#435).
 */
async function deriveKey(passphrase: string, salt: Uint8Array, kdfIters: unknown): Promise<CryptoKey> {
  const iters = kdfItersOf(kdfIters)
  const base = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  )
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: bufOf(salt), iterations: iters, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

// A fresh ArrayBuffer copy: an unambiguous BufferSource WebCrypto always accepts (TS 5.7's
// Uint8Array<ArrayBufferLike> does not satisfy the DOM BufferSource type; a real ArrayBuffer does).
function bufOf(b: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(b.byteLength)
  new Uint8Array(out).set(b)
  return out
}

/** Binds the sealed viewing key to its field: every envelope in a record shares one key, so without
 *  this the field could be pointed at the share's or `S`'s ciphertext and open as a "viewing key". */
const UFVK_AAD = new TextEncoder().encode('konclave-ufvk-at-rest')

/** Refuse a passphrase being chosen that the rule refuses (`newPassphraseProblem`). Called by every
 *  writer that seals under a NEW passphrase, so no screen can skip it. Export and import do not: they
 *  seal under one they have just proved, and nobody is locked out of what they already have. The
 *  message never carries the passphrase. */
function requireNewPassphrase(passphrase: string): void {
  if (newPassphraseProblem(passphrase)) throw storageError('weak-passphrase', 'That passphrase is too short or too easy to guess')
}

/** Seal the viewing key under a record's key, with its own iv. */
async function sealUfvk(key: CryptoKey, ufvk: string): Promise<{ ufvkIv: Uint8Array; ufvkCipher: Uint8Array }> {
  const ufvkIv = crypto.getRandomValues(new Uint8Array(12))
  const buf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: bufOf(ufvkIv), additionalData: bufOf(UFVK_AAD) }, key, bufOf(new TextEncoder().encode(ufvk)))
  return { ufvkIv, ufvkCipher: new Uint8Array(buf) }
}

/**
 * Open the sealed viewing key, or undefined. A failure is corruption of this field, since the share
 * has already proved the passphrase. It does not throw, unlike `S`: that would read as a wrong
 * passphrase and lock the member out of a share that opens. The cost is an export without the key
 * unless the coordinator can still serve it, and the logged line says so.
 */
async function openUfvk(key: CryptoKey, record: VaultRecord): Promise<string | undefined> {
  if (!record.ufvkCipher || !record.ufvkIv) return undefined
  try {
    const buf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bufOf(record.ufvkIv), additionalData: bufOf(UFVK_AAD) }, key, bufOf(record.ufvkCipher))
    return new TextDecoder().decode(buf)
  } catch {
    console.error('[konclave] the sealed viewing key on this device did not open', { id: record.id.slice(0, 8) })
    return undefined
  }
}

/**
 * Change a stored record in one transaction, so what is written is built from what is there at that
 * moment and nothing that lands in between is undone. `change` must not await: a transaction with
 * nothing pending commits, and a later `put` fails. Answering undefined leaves the record alone.
 * Returns whether it wrote.
 */
async function updateRecord(id: string, change: (rec: VaultRecord) => VaultRecord | undefined): Promise<boolean> {
  const db = await openDb()
  try {
    const tx = db.transaction(STORE, 'readwrite')
    const store = tx.objectStore(STORE)
    const get = store.get(id) as IDBRequest<VaultRecord | undefined>
    let wrote = false
    get.onsuccess = () => {
      const next = get.result && change(get.result)
      if (next) {
        store.put(next)
        wrote = true
      }
    }
    await txDone(tx)
    return wrote
  } finally {
    db.close()
  }
}

/**
 * Seal a viewing key an older import left in the clear, and remove the plain field, in one `put`.
 *
 * The put happens only if the record is still sealed with the salt `key` came from. The encryption
 * takes time, and a passphrase change landing meanwhile would otherwise leave the viewing key sealed
 * under a key that no longer opens anything.
 *
 * A failure leaves the record as it was and costs the unlock nothing: the next one tries again.
 */
async function retireClearUfvk(record: VaultRecord, key: CryptoKey, ufvk: string | undefined): Promise<void> {
  try {
    const sealed = ufvk ? await sealUfvk(key, ufvk) : {}
    await updateRecord(record.id, (latest) => {
      if (hex(latest.salt) !== hex(record.salt)) return undefined
      const next: VaultRecord = { ...latest, ...sealed }
      delete next.ufvk
      return next
    })
  } catch {
    console.error('[konclave] could not seal the viewing key on this device; the next unlock tries again', { id: record.id.slice(0, 8) })
  }
}

/**
 * Re-seal a record that was sealed at an older PBKDF2 count, at the current one, with a fresh salt.
 * Runs only after a successful open, so the passphrase is known to be right.
 *
 * The new envelope is opened again before anything is written, and the write happens only if the
 * stored record still has the salt this one was opened with, in one `put` (the same
 * guard as `retireClearUfvk`). Any failure leaves the old record, which still opens, and the next
 * unlock tries again.
 */
async function upgradeSeal(
  record: VaultRecord,
  passphrase: string,
  plain: { share: Uint8Array; accessSecret?: Uint8Array; ufvk?: string },
): Promise<void> {
  try {
    const salt = crypto.getRandomValues(new Uint8Array(16))
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const key = await deriveKey(passphrase, salt, PBKDF2_ITERS)
    const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: bufOf(iv) }, key, bufOf(plain.share)))
    let secretIv: Uint8Array | undefined
    let secretCipher: Uint8Array | undefined
    if (plain.accessSecret) {
      secretIv = crypto.getRandomValues(new Uint8Array(12))
      secretCipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: bufOf(secretIv) }, key, bufOf(plain.accessSecret)))
    }
    const sealedUfvk = plain.ufvk ? await sealUfvk(key, plain.ufvk) : { ufvkIv: undefined, ufvkCipher: undefined }

    // Prove the new seal opens, and to the same bytes, before replacing anything.
    const back = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bufOf(iv) }, key, bufOf(cipher)))
    if (hex(back) !== hex(plain.share)) throw storageError('corrupt', 're-sealed share does not match')
    if (secretIv && secretCipher) {
      const s2 = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bufOf(secretIv) }, key, bufOf(secretCipher)))
      if (hex(s2) !== hex(plain.accessSecret!)) throw storageError('corrupt', 're-sealed secret does not match')
    }
    if (plain.ufvk && (await openUfvk(key, { ...record, ...sealedUfvk })) !== plain.ufvk) throw storageError('corrupt', 're-sealed viewing key does not match')

    await updateRecord(record.id, (latest) => {
      if (hex(latest.salt) !== hex(record.salt)) return undefined
      const next: VaultRecord = { ...latest, salt, iv, cipher, secretIv, secretCipher, ...sealedUfvk, kdfIters: PBKDF2_ITERS }
      delete next.ufvk
      return next
    })
  } catch {
    console.error('[konclave] could not re-seal this vault at the current key strength; the next unlock tries again', { id: record.id.slice(0, 8) })
  }
}

/**
 * Encrypt `data.sealedShare` under a key derived from `passphrase` and store the vault.
 * Overwrites any existing record with the same id. Public metadata is stored in the clear.
 */
export async function saveVault(id: string, data: VaultData, passphrase: string): Promise<void> {
  if (!storageAvailable()) throw storageError('no-storage', 'This browser cannot store the vault (no IndexedDB/WebCrypto)')
  if (!id) throw storageError('no-id', 'A vault id is required to save')
  if (!passphrase) throw storageError('passphrase-required', 'A passphrase is required to save the vault')
  requireNewPassphrase(passphrase)

  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveKey(passphrase, salt, PBKDF2_ITERS)
  const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: bufOf(iv) }, key, bufOf(data.sealedShare))

  // The #388 access secret is sealed under the same key with its OWN iv (GCM requires a unique iv
  // per encryption). Absent when the vault has no S yet (pre-#388, or not distributed).
  let secretIv: Uint8Array | undefined
  let secretCipher: Uint8Array | undefined
  if (data.accessSecret) {
    secretIv = crypto.getRandomValues(new Uint8Array(12))
    const buf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: bufOf(secretIv) }, key, bufOf(data.accessSecret))
    secretCipher = new Uint8Array(buf)
  }

  const record: VaultRecord = {
    id,
    name: data.name,
    governance: data.governance,
    myName: data.myName,
    creatorName: data.creatorName,
    groupKey: hex(data.groupKey),
    address: data.address,
    roster: data.roster,
    createdAt: Date.now(),
    salt,
    iv,
    cipher: new Uint8Array(cipherBuf),
    secretIv,
    secretCipher,
    ...(data.birthday !== undefined ? { birthday: data.birthday } : {}),
    ...(data.pending ? { pending: true } : {}),
    ...(data.threshold !== undefined ? { threshold: data.threshold, total: data.total } : {}),
    ...(data.cp !== undefined ? { cp: data.cp } : {}),
    // Sealed WITH this, so it must be stored WITH it (#435).
    kdfIters: PBKDF2_ITERS,
  }

  const db = await openDb()
  try {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).put(record)
    await txDone(tx)
  } finally {
    db.close()
  }

  // The user just committed a share to this device: the strongest moment to ask the browser to
  // keep it. The request stays fire-and-forget, because a decline must not fail the save - but the
  // ANSWER is no longer discarded (#307). The Dashboard reads it back and warns, because nothing
  // else covers a share this browser deletes: recovery (#58) is a proven primitive with no
  // transport and no UI, so it cannot be the safety net this comment used to claim it was.
  void storagePersistence()
}

/** The record for `id` exactly as it is stored, envelope and all, or undefined if there is none. */
async function readRecord(id: string): Promise<VaultRecord | undefined> {
  const db = await openDb()
  try {
    const tx = db.transaction(STORE, 'readonly')
    const record = await reqDone(tx.objectStore(STORE).get(id) as IDBRequest<VaultRecord | undefined>)
    await txDone(tx)
    return record
  } finally {
    db.close()
  }
}

/**
 * Decrypt and return a saved vault. Throws a clear error on a wrong passphrase or tampering
 * (AES-GCM authentication fails), and a distinct one when no such vault exists.
 */
export async function loadVault(id: string, passphrase: string): Promise<VaultLoaded> {
  if (!storageAvailable()) throw storageError('no-storage', 'This browser cannot read the vault (no IndexedDB/WebCrypto)')

  const record = await readRecord(id)
  if (!record) throw storageError('no-vault', 'No saved vault with that id on this device')

  // What this record was sealed with. Absent on records written before the parameter travelled
  // with the ciphertext (#435), and those are all at the legacy count by definition.
  const key = await deriveKey(passphrase, record.salt, record.kdfIters)
  let plainBuf: ArrayBuffer
  try {
    plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bufOf(record.iv) }, key, bufOf(record.cipher))
  } catch {
    throw storageError('wrong-passphrase-saved', 'Wrong passphrase, or the saved vault was tampered with')
  }
  // The share just opened is the one every screen signs with, so it is checked here, the one place a
  // sealed share is opened: it must be this seat's share of this vault (#965). Before anything else
  // is read from the record or re-sealed, and before any caller can put it in a session.
  await assertShareIsThisSeats(new Uint8Array(plainBuf), unhex(record.groupKey))

  // The #388 access secret, when this vault has one (same key, its own iv). The share already
  // authenticated the passphrase above, so a failure here is genuine corruption of that field.
  let accessSecret: Uint8Array | undefined
  if (record.secretCipher && record.secretIv) {
    const buf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bufOf(record.secretIv) }, key, bufOf(record.secretCipher))
    accessSecret = new Uint8Array(buf)
  }

  // Only here, with the passphrase's key at hand: a passkey unlock opens `S` from its own wrap and
  // never reads this record, so a clear field waits for the next time the passphrase is typed.
  const ufvk = (await openUfvk(key, record)) ?? record.ufvk
  if (record.ufvk !== undefined) await retireClearUfvk(record, key, ufvk)
  // Not over a sealed field that did not open: the new seal could not carry it, and the old one might.
  const fieldLost = (!!record.ufvkCipher && !ufvk) || (!!record.secretCipher && !accessSecret)
  if (kdfItersOf(record.kdfIters) < PBKDF2_ITERS && !fieldLost) {
    await upgradeSeal(record, passphrase, { share: new Uint8Array(plainBuf), accessSecret, ufvk })
  }

  return {
    name: record.name,
    governance: record.governance,
    myName: record.myName,
    creatorName: record.creatorName,
    groupKey: unhex(record.groupKey),
    address: record.address,
    roster: record.roster,
    sealedShare: new Uint8Array(plainBuf),
    createdAt: record.createdAt,
    accessSecret,
    ufvk,
    changeReceiver: record.changeReceiver,
    birthday: record.birthday,
    pending: record.pending,
    threshold: record.threshold,
    total: record.total,
    cp: record.cp,
    abandoned: record.abandoned,
  }
}

/** A v1 export: public metadata in the CLEAR plus the sealed share (salt/iv/cipher). Kept only so a
 *  backup made before v2 still imports; its metadata (id, address, member names) is cleartext, which
 *  is exactly what v2 closes. `secret*`/`beneficiaries` are optional (some late-v1 builds carried them). */
export interface VaultExportV1 {
  format: 'konclave-vault-export'
  version: 1
  exportedAt: number
  vault: {
    id: string
    name?: string
    governance?: Governance
    myName?: string
    creatorName?: string
    groupKey: string
    address: string
    roster: string[]
    createdAt: number
    salt: string
    iv: string
    cipher: string
    secretIv?: string
    secretCipher?: string
    beneficiaries?: unknown[]
    /** As on v2. We never WRITE v1 any more, but reading one must honour what it declares (#435). */
    kdfIters?: number
  }
}

/** A v2 export: a SINGLE opaque blob. Everything - metadata, the share, the #388 secret S, the
 *  beneficiaries - is encrypted under the passphrase, so a leaked export file reveals nothing (not
 *  even the vault id, address, or member names) without the passphrase. Only the envelope
 *  (format/version/salt/iv) is cleartext, and none of it is sensitive. */
export interface VaultExportV2 {
  format: 'konclave-vault-export'
  version: 2
  exportedAt: number
  salt: string
  iv: string
  cipher: string
  /** The PBKDF2 count this envelope was sealed with (#435). Absent means the legacy count: the
   *  parameter has to travel with the ciphertext, or raising it locks every existing record. */
  kdfIters?: number
}

export type VaultExport = VaultExportV1 | VaultExportV2

/** The plaintext inside a v2 blob (encrypted at rest inside `cipher`). Hex for the byte fields. */
interface V2Payload {
  id: string
  name?: string
  governance?: Governance
  myName?: string
  creatorName?: string
  groupKey: string
  address: string
  roster: string[]
  createdAt: number
  share: string
  accessSecret: string | null
  beneficiaries: unknown[]
  /** The set-aside copy of a book that would not open here, opaque (see `readBeneficiaries`). */
  peopleUnreadable?: string
  /** The vault's UFVK, when this device could get it (#214/#434).
   *
   *  Without it an export restores the SEAT, not the vault: `t` members would hold real spend
   *  authority over money none of them can see, because detecting notes needs the viewing key and
   *  it is minted once, randomly, and kept only on the helper's volume. It lives INSIDE the
   *  encrypted blob, never the envelope - it is the whole transaction history, memos included.
   *  Absent on an export made before this, or made by a device that could not fetch it (an open
   *  vault cannot: the helper refuses to hand a viewing key out by id alone). */
  ufvk?: string
  birthday?: number
  abandoned?: string
  /** The pinned internal (change) receiver (#281). It rides inside the encrypted blob for the same
   *  reason the viewing key does: a restore that dropped it would have to re-ask the helper, and
   *  that re-opens the exact window the pin exists to close - by then the helper may be the thing
   *  being defended against. Absent on an export written before this. */
  changeReceiver?: string
  /** Carried so a backup of a vault whose creation had not finished is restored as such, and with
   *  the quorum its members confirmed: otherwise the copy would show an address the original hides. */
  pending?: boolean
  threshold?: number
  total?: number
  /** The creation protocol the vault was made with (creation-protocol.ts); absent for a vault made
   *  before it was recorded. The vault's, never the app's. */
  cp?: number
}

/**
 * Build a portable export of a saved vault. Verifies the passphrase decrypts the share first (so the
 * bundle is guaranteed usable on import), then serializes the ENCRYPTED record - never the plaintext
 * share. The result is safe to store anywhere: without the passphrase it is opaque ciphertext.
 */
/** The book for an export, with the vault's S in hand (the session may be empty). A book that does not
 *  open does NOT block the backup of the seat: the export goes on without it, says so through `report`,
 *  and carries the set-aside copy as opaque data (`peopleUnreadable`) for a later import to try. */
async function readBeneficiaries(id: string, s: Uint8Array | undefined, report?: { peopleLeftOut?: boolean }): Promise<{ list: unknown[]; aside?: string }> {
  const r = await readSealed(s ?? null, id, 'benef')
  if (r.s === 'absent') return { list: [] }
  if (r.s === 'ok' && Array.isArray(r.value)) return { list: r.value }
  if (report) report.peopleLeftOut = true
  return { list: [], aside: heldAside(id, 'benef') ?? undefined }
}
/** Save a backup's book. True when there is nothing to save or it was saved; false when it was NOT,
 *  and the import says so. A book that arrives as a sealed envelope (a backup made by an older tab,
 *  which exported what it found in storage) is opened with the backup's own S: it is the same vault. */
async function writeBeneficiaries(id: string, book: unknown, s: Uint8Array | undefined, kept: Kept): Promise<boolean> {
  try {
    const list = Array.isArray(book) ? book : s ? await openEnvelopeGiven(s, id, 'benef', book) : undefined
    if (!list) return false
    if (list.length === 0) return true
    return (await writeSealed(s ?? null, id, 'benef', list, kept)) === 'written'
  } catch {
    return false // storage blocked or full: the vault still imports, and the import says its people did not
  }
}

/** The file name a backup downloads under: neutral, with the local date and time it was made, so a
 *  second copy does not replace or shadow the first and the newest is plain. Nothing about who made
 *  it (a member's name in a file name lands in download folders and cloud drives; Daniel, 2026-10-16)
 *  and nothing about the vault (#587): the contents reveal nothing without the passphrase, not even
 *  which vault the file belongs to, and a name that said it broke that promise wherever the file was
 *  listed. One function for every screen that offers a backup. */
export function backupFileName(now: Date): string {
  const two = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}`
  return `konclave-backup-${stamp}.konclave.json`
}

/**
 * Build a portable v2 export: a SINGLE opaque blob. Everything the device needs to operate the vault
 * - metadata, the share, the #388 secret S, and the beneficiaries - is encrypted under the passphrase
 * (a fresh salt/iv), so a leaked export file reveals nothing without the passphrase, not even the
 * vault id, address, or member names. Verifies the passphrase unlocks the share before exporting, so
 * the bundle is guaranteed importable.
 */
export async function exportVault(
  id: string,
  passphrase: string,
  ufvk?: string,
  birthday?: number,
  opts: { storedKey?: boolean; report?: { peopleLeftOut?: boolean; floorUnchecked?: boolean } } = {},
): Promise<VaultExportV2> {
  if (!storageAvailable()) throw storageError('no-storage', 'This browser cannot read the vault (no IndexedDB/WebCrypto)')
  if (!passphrase) throw storageError('passphrase-required', 'A passphrase is required to export the vault')

  // loadVault decrypts the share + S with the passphrase (and throws on a wrong one), so the export
  // is guaranteed usable and we never touch ciphertext we could not open.
  const loaded = await loadVault(id, passphrase)
  await ensureWasm() // the scan floor's ceiling is read from the one rule, in the wasm
  const { floor, unchecked } = boundedFloor(id, birthday ?? loaded.birthday, loaded.createdAt)
  if (unchecked && opts.report) opts.report.floorUnchecked = true

  const payload: V2Payload = {
    id,
    name: loaded.name,
    governance: loaded.governance,
    myName: loaded.myName,
    creatorName: loaded.creatorName,
    groupKey: hex(loaded.groupKey),
    address: loaded.address,
    roster: loaded.roster,
    createdAt: loaded.createdAt,
    share: hex(loaded.sealedShare),
    accessSecret: loaded.accessSecret ? hex(loaded.accessSecret) : null,
    ...(await (async () => { const b = await readBeneficiaries(id, loaded.accessSecret, opts.report); return { beneficiaries: b.list, ...(b.aside ? { peopleUnreadable: b.aside } : {}) } })()),
    // Explicit wins (a fresh authenticated fetch), else whatever this device already recorded.
    ...(ufvk ?? (opts.storedKey === false ? undefined : loaded.ufvk) ? { ufvk: ufvk ?? (opts.storedKey === false ? undefined : loaded.ufvk) } : {}),
    // The scan floor travels with the viewing key, for the same reason it is served with it:
    // neither rebuilds a vault alone (#480).
    // Never above what the vault's own creation time allows, whoever supplied it (#1224).
    ...(floor !== undefined ? { birthday: floor } : {}),
    ...(loaded.changeReceiver ? { changeReceiver: loaded.changeReceiver } : {}),
    ...(loaded.pending ? { pending: true } : {}),
    ...(loaded.abandoned ? { abandoned: loaded.abandoned } : {}),
    ...(loaded.threshold !== undefined ? { threshold: loaded.threshold, total: loaded.total } : {}),
    ...(loaded.cp !== undefined ? { cp: loaded.cp } : {}),
  }

  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveKey(passphrase, salt, PBKDF2_ITERS)
  const plaintext = new TextEncoder().encode(JSON.stringify(payload))
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: bufOf(iv) }, key, bufOf(plaintext))

  return {
    format: 'konclave-vault-export',
    version: 2,
    // The parameter travels WITH the ciphertext. Without it, raising the count would make every
    // export already in someone's backup unopenable (#435).
    kdfIters: PBKDF2_ITERS,
    exportedAt: Date.now(),
    salt: hex(salt),
    iv: hex(iv),
    cipher: hex(new Uint8Array(cipher)),
  }
}

/** The one place the versions an export opens are decided: the registry (konclave-seal), asked through
 *  the WASM, which must be loaded. The binding answers "unknown" for anything that is not a version, so
 *  nothing here re-checks the number. A version the registry opens but has no decoder below is refused
 *  too: it never falls into another version's decoder. */
function assertExportOpens(version: unknown): void {
  const support = formatSupport('vault-export', version)
  if (support === 'open') return
  // Only a version the registry knows is newer than this build is "update Konclave". Anything it cannot
  // read as a version at all (0, "2", null, missing, a fraction) is not a backup this build can name.
  if (support === 'newer') throw storageError('unsupported-version', 'Unsupported export version - update Konclave')
  throw storageError('not-an-export', 'This is not a Konclave vault export')
}

/** Parse + validate an export bundle (from a file or pasted text). Throws a clear error otherwise. */
export function parseVaultExport(raw: string): VaultExport {
  let obj: unknown
  try {
    obj = JSON.parse(raw)
  } catch {
    throw storageError('not-an-export', 'This does not look like a Konclave vault export (not valid JSON)')
  }
  const b = obj as {
    format?: unknown
    version?: unknown
    salt?: unknown
    iv?: unknown
    cipher?: unknown
    vault?: VaultExportV1['vault']
  }
  if (!b || b.format !== 'konclave-vault-export') throw storageError('not-an-export', 'This is not a Konclave vault export')
  assertExportOpens(b.version)
  if (b.version === 2) {
    if (!b.salt || !b.iv || !b.cipher) throw storageError('corrupt', 'The export is incomplete or corrupt')
    return b as unknown as VaultExportV2
  }
  if (b.version === 1) {
    const v = b.vault
    if (!v || !v.id || !v.groupKey || !v.cipher || !v.salt || !v.iv || !Array.isArray(v.roster)) {
      throw storageError('corrupt', 'The export is incomplete or corrupt')
    }
    return b as unknown as VaultExportV1
  }
  throw storageError('unsupported-version', 'Unsupported export version - update Konclave')
}

/**
 * Import a vault export onto THIS device. Verifies the passphrase decrypts the share before writing
 * anything (never imports a share the user cannot unlock). Refuses to overwrite an existing vault of
 * the same id unless `overwrite` is set. Returns the imported vault's public metadata.
 */
/** What both export formats decode to before re-persisting: metadata + the raw share bytes + the
 *  optional #388 secret S + the optional beneficiaries. */
export interface DecodedImport {
  id: string
  name?: string
  governance?: Governance
  myName?: string
  creatorName?: string
  groupKey: Uint8Array
  address: string
  roster: string[]
  createdAt: number
  share: Uint8Array
  accessSecret?: Uint8Array
  beneficiaries?: unknown
  /** The copy of a book that would not open on the exporting device (opaque; see `readBeneficiaries`). */
  peopleUnreadable?: string
  /** The vault's UFVK, when the export carried one. Absent on a v1 export and on any v2 written
   *  before #214, so an importer must treat it as "not in this file", never as "none exists". */
  ufvk?: string
  birthday?: number
  abandoned?: string
  /** The pinned change receiver (#281), when the export carried one. */
  changeReceiver?: string
  pending?: boolean
  threshold?: number
  total?: number
  /** The creation protocol the vault was made with (creation-protocol.ts); absent for a vault made
   *  before it was recorded. The vault's, never the app's. */
  cp?: number
}

/** The quorum a v2 backup records, only if it agrees with the share it carries (the share's own
 *  t and n, fixed by the ceremony); a file whose two records disagree was edited, and is refused. */
function quorumOfExport(p: V2Payload): { threshold?: number; total?: number } {
  if (!(Number.isInteger(p.threshold) && Number.isInteger(p.total))) return {}
  let bundle: { t?: unknown; n?: unknown } = {}
  try {
    bundle = JSON.parse(new TextDecoder().decode(unhex(p.share)))
  } catch { /* not a device bundle: nothing to compare with */ }
  if (bundle.t !== undefined && (bundle.t !== p.threshold || bundle.n !== p.total)) {
    throw storageError('corrupt', 'The export is corrupt')
  }
  return { threshold: p.threshold, total: p.total }
}

/** The id a backup restores under: the vault's id IS its group key, so both must be a 64-character key
 *  and equal, and the id is stored as the app writes it (lowercase hex), so one spelled in capitals is
 *  not a second record of the same vault. The one rule both decoders read; anything else is refused
 *  with the same sentence as every other edit. */
function vaultIdOf(id: unknown, groupKey: unknown): string {
  const KEY_HEX = /^[0-9a-f]{64}$/i
  const idText = String(id).trim()
  const groupKeyText = String(groupKey ?? '').trim()
  if (!KEY_HEX.test(idText) || !KEY_HEX.test(groupKeyText) || idText.toLowerCase() !== groupKeyText.toLowerCase()) {
    throw storageError('corrupt', 'The export is incomplete or corrupt')
  }
  return idText.toLowerCase()
}

/** Decode a v2 opaque blob: decrypt the whole payload with the passphrase, then read the fields. */
async function decodeV2(b: VaultExportV2, passphrase: string): Promise<DecodedImport> {
  if (!b.salt || !b.iv || !b.cipher) throw storageError('corrupt', 'The export is incomplete or corrupt')
  const key = await deriveKey(passphrase, unhex(b.salt), b.kdfIters)
  let plainBuf: ArrayBuffer
  try {
    plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bufOf(unhex(b.iv)) }, key, bufOf(unhex(b.cipher)))
  } catch {
    throw storageError('wrong-passphrase', 'Wrong passphrase for this export')
  }
  let p: V2Payload
  try {
    p = JSON.parse(new TextDecoder().decode(plainBuf)) as V2Payload
  } catch {
    throw storageError('corrupt', 'The export is corrupt')
  }
  if (!p.id || !p.groupKey || !p.share || !Array.isArray(p.roster)) throw storageError('corrupt', 'The export is incomplete or corrupt')
  // A vault's id IS its group key, in a v2 as in a v1 (see `vaultIdOf`).
  const id = vaultIdOf(p.id, p.groupKey)
  // The share must be this seat's share of this vault (#965), checked before anything is written.
  const share = unhex(p.share)
  // Not a device bundle at all is the same refusal as in a v1 (below); a bundle that is not this
  // seat's is `assertShareIsThisSeats`'s.
  if (!isShareBundle(share)) throw storageError('corrupt', 'The export is incomplete or corrupt')
  await assertShareIsThisSeats(share, unhex(id))
  // The creation protocol is never read as an older one: read as older, a vault would skip the checks
  // its own protocol requires. A newer one than this app speaks means update the app; one present but
  // not a whole number from 1 is a damaged backup. Absent is a vault of the earlier flow.
  if (p.cp !== undefined) {
    if (typeof p.cp !== 'number' || !Number.isInteger(p.cp) || p.cp < 1) {
      throw storageError('corrupt', 'The export is incomplete or corrupt')
    }
    if (p.cp > CREATION_PROTOCOL) {
      throw storageError('unsupported-version', 'This vault was made by a newer app - update Konclave')
    }
  }
  return {
    id, name: p.name, governance: p.governance, myName: p.myName, creatorName: p.creatorName,
    groupKey: unhex(p.groupKey), address: addressText(p.address), roster: p.roster, createdAt: importedCreatedAt(p.createdAt),
    share, accessSecret: p.accessSecret ? unhex(p.accessSecret) : undefined,
    peopleUnreadable: typeof p.peopleUnreadable === 'string' ? p.peopleUnreadable : undefined,
    beneficiaries: p.beneficiaries ?? undefined, // a list, or what an older tab exported (writeBeneficiaries reads it)
    ufvk: typeof p.ufvk === 'string' && p.ufvk ? p.ufvk : undefined,
    changeReceiver: addressText(p.changeReceiver) || undefined,
    // A height, so it is validated as one: a string or a negative here would be a corrupt bundle,
    // and a wrong scan floor is the one failure that looks like a successful restore (#480).
    birthday:
      typeof p.birthday === 'number' && Number.isInteger(p.birthday) && p.birthday >= 0
        ? p.birthday
        : undefined,
    // A backup of a vault whose creation had not finished comes back unfinished, with its quorum.
    pending: p.pending === true ? true : undefined,
    abandoned: typeof p.abandoned === 'string' && p.abandoned ? p.abandoned : undefined,
    ...quorumOfExport(p),
    // Checked above: absent, or a whole number from 1 to this app's protocol.
    cp: p.cp,
  }
}

/** Whether these bytes are a device bundle, the form every share is stored and exported in. */
function isShareBundle(bytes: Uint8Array): boolean {
  try {
    const b = JSON.parse(new TextDecoder().decode(bytes)) as { kp?: unknown; pubkeys?: unknown }
    return typeof b.kp === 'string' && b.kp !== '' && typeof b.pubkeys === 'string' && b.pubkeys !== ''
  } catch {
    return false
  }
}

/** Decode a legacy v1 bundle: the share is `cipher` (decrypt it); metadata is cleartext. */
async function decodeV1(b: VaultExportV1, passphrase: string): Promise<DecodedImport> {
  const v = b.vault
  if (!v || !v.id || !v.cipher || !v.salt || !v.iv) throw storageError('corrupt', 'The export is incomplete or corrupt')
  const key = await deriveKey(passphrase, unhex(v.salt), v.kdfIters)
  let shareBuf: ArrayBuffer
  try {
    shareBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bufOf(unhex(v.iv)) }, key, bufOf(unhex(v.cipher)))
  } catch {
    throw storageError('wrong-passphrase', 'Wrong passphrase for this export')
  }
  // What a v1 sealed was the device bundle (JSON with the key package and the group's public keys).
  // The vault id beside it is cleartext, so anyone who can edit the file could copy a v2 export's
  // sealed payload in here and write another vault's id: the passphrase opens it, and the seat would
  // restore under that id, whose address Add funds then shows (#610 review, A9). Anything that is not
  // a share is refused.
  if (!isShareBundle(new Uint8Array(shareBuf))) throw storageError('corrupt', 'The export is incomplete or corrupt')
  // A vault's id IS its group key (every v1 the app wrote has them equal). Edited apart, the seat
  // would restore under another vault's id, whose address Add funds shows, while the fingerprint,
  // drawn from the group key, stayed the member's own (#610 closing check). Edited together, the
  // fingerprint changes, which comparing it with another member catches (Known limits).
  // Both must be a 64-character key before they are compared, so a malformed one gets the same
  // refusal as every other edit instead of a decoder's own message.
  const idLower = vaultIdOf(v.id, v.groupKey)
  const groupKeyText = String(v.groupKey ?? '').trim()
  // And it must be this seat's share of that vault, not just a bundle (#965).
  await assertShareIsThisSeats(new Uint8Array(shareBuf), unhex(groupKeyText))
  let accessSecret: Uint8Array | undefined
  if (v.secretIv && v.secretCipher) {
    try {
      const secret = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bufOf(unhex(v.secretIv)) }, key, bufOf(unhex(v.secretCipher))))
      // S is 32 random bytes. Its envelope sits in the clear too, and pointed at the share's own
      // ciphertext it opened as "S": the vault showed as Private while its books stayed open.
      if (secret.length === 32) accessSecret = secret
    } catch { /* a corrupt late-v1 S field: import the share without it */ }
  }
  return {
    // The id as the app writes it (lowercase hex): one spelled in capitals would otherwise land as a
    // second record of the same vault.
    id: idLower, name: v.name, governance: v.governance, myName: v.myName, creatorName: v.creatorName,
    // NOT the bundle's address: in v1 it sits in cleartext outside the AES-GCM tag, so anyone who can
    // edit the file can change it, and the record's address is the one the screens show for deposits
    // over the coordinator's (A9). An empty one is filled by the coordinator's first answer, the same
    // first-answer trust as a record made before the address was kept (#501).
    groupKey: unhex(groupKeyText), address: '', roster: v.roster,
    // Nor its creation time, cleartext beside the address: an edited one would decide how high a
    // scan floor a later backup made from this record may carry (`boundedFloor`). 0 bounds nothing, and every later backup
    // says so.
    createdAt: 0,
    share: new Uint8Array(shareBuf), accessSecret,
    // Not the payee book either: in v1 it is cleartext, so an edited file could put an address of
    // its own under a payee's name. A member who restores an old backup adds payees again.
    beneficiaries: undefined,
  }
}

/**
 * Import an export bundle (v1 or v2) and re-persist it on this device. The secrets (share, S) are
 * re-encrypted at rest under the passphrase with a fresh salt/iv; the beneficiaries are restored.
 * Refuses to clobber a different vault with the same id unless `overwrite`.
 */
/**
 * Re-seal this device's copy of a vault under a NEW passphrase (#470).
 *
 * Local, and per DEVICE: each device seals its own copy, so rotating here does not rotate the
 * member's other machines. Nothing leaves the browser - no quorum, no relay, no helper, no chain.
 *
 * It does NOT go through `saveVault`, deliberately. `saveVault` stamps `createdAt: Date.now()` and
 * does not persist `ufvk`, so the obvious load-then-save would reset the creation date and silently
 * DELETE the viewing key #447/#458 put on this device - leaving `t` members with spend authority
 * over money none of them could see. Nor does it list the fields to keep: it re-seals the share,
 * `S` and the viewing key, and every other field of the stored record is carried as it is.
 *
 * The new record is built and PROVEN openable in memory before anything is written, so a failure
 * cannot leave a share sealed under a passphrase nobody has. The write itself is a single
 * IndexedDB `put`: the record is either the old one or the new one, never half of each.
 */
export async function changePassphrase(id: string, oldPassphrase: string, newPassphrase: string): Promise<void> {
  if (!storageAvailable()) throw storageError('no-storage', 'This browser cannot store the vault (no IndexedDB/WebCrypto)')
  if (!newPassphrase) throw storageError('new-passphrase-required', 'A new passphrase is required')
  if (newPassphrase === oldPassphrase) throw storageError('same-passphrase', 'The new passphrase is the same as the current one')
  requireNewPassphrase(newPassphrase)

  // Throws on a wrong current passphrase, which is also the proof that the member can still open
  // the vault. A rotation must never be a way to re-seal a share you cannot read.
  const loaded = await loadVault(id, oldPassphrase)

  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveKey(newPassphrase, salt, PBKDF2_ITERS)
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: bufOf(iv) }, key, bufOf(loaded.sealedShare)))
  let secretIv: Uint8Array | undefined
  let secretCipher: Uint8Array | undefined
  if (loaded.accessSecret) {
    secretIv = crypto.getRandomValues(new Uint8Array(12))
    secretCipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: bufOf(secretIv) }, key, bufOf(loaded.accessSecret)))
  }
  const sealedUfvk = loaded.ufvk ? await sealUfvk(key, loaded.ufvk) : { ufvkIv: undefined, ufvkCipher: undefined }

  // Prove it opens BEFORE replacing anything. AES-GCM authenticates, so a successful decrypt is a
  // real check and not a formality.
  await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bufOf(iv) }, key, bufOf(cipher))

  // The STORED record with only the envelope replaced. This used to rebuild the record from a list
  // of the fields to keep, and the list missed the pinned change receiver (#281). Dropping it did
  // not make the device refuse: the next screen to read the vault found the slot empty and pinned
  // whatever the helper answered then, so a rotation reopened the write-once slot the money gate
  // depends on. Carrying the record whole means a field added later cannot be lost here either.
  let unreadable = false
  const wrote = await updateRecord(id, (stored) => {
    // A new key could not carry a sealed field that did not open, and it may be the only copy.
    if ((stored.ufvkCipher && !loaded.ufvk) || (stored.secretCipher && !loaded.accessSecret)) {
      unreadable = true
      return undefined
    }
    const record: VaultRecord = {
      ...stored,
      salt,
      iv,
      cipher,
      secretIv,
      secretCipher,
      // Under the new key: carried as stored, this envelope would stop opening. And the plain field
      // goes even if `loadVault` could not retire it above.
      ...sealedUfvk,
      kdfIters: PBKDF2_ITERS,
    }
    delete record.ufvk
    return record
  })
  if (unreadable) throw storageError('sealed-field-unreadable', 'A sealed field of this vault did not open, so its passphrase was not changed')
  if (!wrote) throw storageError('no-vault', 'No saved vault with that id on this device')
}

/** The one reading of an export bundle (v1 or v2), shared by the import and the backup check: the
 *  decoder follows the registry's version, and an open version with no decoder here is refused. */
async function decodeExport(bundle: VaultExport, passphrase: string): Promise<DecodedImport> {
  assertExportOpens(bundle?.version)
  if (bundle.version === 2) return decodeV2(bundle, passphrase)
  if (bundle.version === 1) return decodeV1(bundle as VaultExportV1, passphrase)
  throw storageError('unsupported-version', 'Unsupported export version - update Konclave')
}

/** A backup file opened and read, with what the file says about its own sealing. */
export interface DecodedVaultExport extends DecodedImport {
  version: 1 | 2
  /** The PBKDF2 count the file was sealed with: 210,000 for a file written before #435. */
  kdfIters: number
  /** Sealed at a lower count than this app seals at today: a new backup is stronger. */
  belowCurrentCount: boolean
}

/**
 * Open a backup file with its passphrase and read it, writing nothing (#584). The same reading an
 * import makes, so a check and an import cannot disagree about a file.
 */
export async function decodeVaultExport(raw: string, passphrase: string): Promise<DecodedVaultExport> {
  if (!passphrase) throw storageError('passphrase-required', 'A passphrase is required to open the backup')
  await ensureWasm()
  const bundle = parseVaultExport(raw)
  const d = await decodeExport(bundle, passphrase)
  const iters = bundle.version === 2 ? bundle.kdfIters : (bundle as VaultExportV1).vault.kdfIters
  const kdfIters = kdfItersOf(iters)
  return { ...d, version: bundle.version, kdfIters, belowCurrentCount: kdfIters < PBKDF2_ITERS }
}

export async function importVault(
  bundle: VaultExport,
  passphrase: string,
  opts?: { overwrite?: boolean },
): Promise<VaultPublic> {
  if (!storageAvailable()) throw storageError('no-storage', 'This browser cannot store the vault (no IndexedDB/WebCrypto)')
  if (!passphrase) throw storageError('passphrase-required', 'A passphrase is required to import the vault')
  // The one load of the WASM an import needs: the registry decides which export versions open, and
  // nothing is decoded, derived or written from a version it does not.
  await ensureWasm()
  assertExportOpens(bundle?.version)

  const d = await decodeExport(bundle, passphrase)

  // Never silently clobber a different vault already on this device.
  const existing = (await listVaults()).find((s) => s.id === d.id)
  if (existing && !opts?.overwrite) throw storageError('already-exists', 'A vault with this id already exists on this device')

  // Re-encrypt the secrets at rest (fresh salt/iv), preserving the original createdAt.
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveKey(passphrase, salt, PBKDF2_ITERS)
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: bufOf(iv) }, key, bufOf(d.share)))
  let secretIv: Uint8Array | undefined
  let secretCipher: Uint8Array | undefined
  if (d.accessSecret) {
    secretIv = crypto.getRandomValues(new Uint8Array(12))
    secretCipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: bufOf(secretIv) }, key, bufOf(d.accessSecret)))
  }

  const record: VaultRecord = {
    id: d.id, name: d.name, governance: d.governance, myName: d.myName, creatorName: d.creatorName,
    groupKey: hex(d.groupKey), address: d.address, roster: d.roster, createdAt: d.createdAt,
    salt, iv, cipher, secretIv, secretCipher, kdfIters: PBKDF2_ITERS,
    // Whatever viewing key the export carried comes across with it, sealed (#599): an import that
    // decoded it and dropped it would restore the seat and quietly lose the vault (#214). The scan
    // floor is the same bargain (#480): decoding it and dropping it restores a wallet that starts at now.
    // The floor is kept as the backup gives it, not bounded here: a backup this app makes is bounded
    // when it is made (`exportVault`), and the next backup made from this record is bounded again. A
    // backup made before that check is the known limit the release notes name (make a new backup).
    ...(d.ufvk ? await sealUfvk(key, d.ufvk) : {}),
    ...(d.birthday !== undefined ? { birthday: d.birthday } : {}),
    ...(d.changeReceiver ? { changeReceiver: d.changeReceiver } : {}),
    ...(d.pending ? { pending: true } : {}),
    ...(d.abandoned ? { abandoned: d.abandoned } : {}),
    ...(d.threshold !== undefined ? { threshold: d.threshold, total: d.total } : {}),
    ...(d.cp !== undefined ? { cp: d.cp } : {}),
  }

  // Taken with the record about to be written, after the slow key derivation: a removal of this vault
  // while the import writes it stops what the import writes after the record, as it stops any change
  // queued for a removed vault. The record itself is this new, explicit act, and is written.
  const kept = whileKept(d.id)
  const db = await openDb()
  try {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).put(record)
    await txDone(tx)
  } finally {
    db.close()
  }

  let peopleSaved = d.beneficiaries == null ? true : await writeBeneficiaries(d.id, d.beneficiaries, d.accessSecret, kept)
  if (d.peopleUnreadable && !(Array.isArray(d.beneficiaries) && d.beneficiaries.length > 0)) {
    // The exporting device could not open its book: try it here, under the backup's own S; failing that
    // keep it aside on this device, so the copy is not lost with the file.
    const book = await asideBookGiven(d.accessSecret, d.id, 'benef', d.peopleUnreadable)
    const opened = book !== null && await writeBeneficiaries(d.id, book, d.accessSecret, kept)
    if (!opened) { await keepAside(d.accessSecret, d.id, 'benef', d.peopleUnreadable, kept); peopleSaved = false }
  }
  // Same as `saveVault`: ask on the strongest gesture and let the Dashboard surface the answer
  // (#307). An import is exactly when someone is recovering from a lost device, so a browser that
  // will evict again is the last thing to leave unsaid.
  void storagePersistence()

  return {
    id: record.id, name: record.name, governance: record.governance, myName: record.myName,
    creatorName: record.creatorName, groupKey: record.groupKey, address: record.address,
    roster: record.roster, createdAt: record.createdAt, secured: !!record.secretCipher,
    ...(peopleSaved ? {} : { peopleSaved: false }),
  }
}

/** List saved vaults' public metadata (no secrets touched, no passphrase needed). Answers `[]` when
 *  this browser has no storage or the database will not open, which every caller but the Vaults list
 *  treats as "no record here". The Vaults list must not: it reads with `readVaults` (#320). */
export async function listVaults(): Promise<VaultPublic[]> {
  if (!storageAvailable()) return []
  let db: IDBDatabase
  try {
    db = await openDb()
  } catch {
    return []
  }
  return vaultsIn(db)
}

/** The same list, refusing instead of answering `[]` when storage is missing or will not open: an
 *  empty answer there reads as "No vaults yet" over vaults that are still on the device (#320). */
export async function readVaults(): Promise<VaultPublic[]> {
  if (!storageAvailable()) throw storageError('no-storage', 'This browser cannot read the vaults (no IndexedDB/WebCrypto)')
  return vaultsIn(await openDb())
}

async function vaultsIn(db: IDBDatabase): Promise<VaultPublic[]> {
  try {
    const tx = db.transaction(STORE, 'readonly')
    const records = await reqDone(tx.objectStore(STORE).getAll() as IDBRequest<VaultRecord[]>)
    await txDone(tx)
    return records
      .map((r) => ({ id: r.id, name: r.name, governance: r.governance, myName: r.myName, creatorName: r.creatorName, groupKey: r.groupKey, address: r.address, roster: r.roster, createdAt: r.createdAt, secured: !!r.secretCipher, plainViewingKey: typeof r.ufvk === 'string', changeReceiver: r.changeReceiver, pending: r.pending, threshold: r.threshold, total: r.total, cp: r.cp, allSaved: r.allSaved, pinBundle: r.pinBundle, abandoned: r.abandoned, codeCompared: r.codeCompared, receiversState: r.receiversState, viewingFingerprint: r.viewingFingerprint, servedFingerprint: r.servedFingerprint, coordinator: r.coordinator }))
      .sort((a, b) => b.createdAt - a.createdAt)
  } finally {
    db.close()
  }
}

/** Patch a saved vault's PUBLIC metadata (never touches the sealed share, so no passphrase needed).
 *  Used when this device renames its own seat: the on-device `myName` must follow the roster so the
 *  UI keeps recognizing which member "you" are. A no-op if the vault or IndexedDB is unavailable.
 *
 *  `address` is here for the same reason and a different cause: records written before the create
 *  screen recorded it hold `''` forever, and the device cannot re-derive one - `zcash-sign` mints it
 *  from a random `sk` it discards. So it is backfilled from the helper on first sight (#501), which
 *  is the only other place it exists. */
/**
 * Pin the vault's internal (change) receiver, once (#281).
 *
 * The money gate decides on recipient BYTES, so it has to tell the vault's own change output from a
 * stranger's. It cannot work that out: `zcash-sign generate` derives the full viewing key from a
 * random `sk` it then throws away, so the internal address is not a function of any public material
 * the device holds. The helper knows it and publishes it; this records it.
 *
 * WRITE-ONCE, and that is the security property rather than a storage nicety. Capturing it trusts
 * the helper at that one moment - the same trust the external `address` already gets. Refusing every
 * later write is what buys something: a helper that turns hostile AFTER capture cannot re-answer
 * `/api/vault` with the attacker's receiver and have the gate wave its output through as change.
 * Without the refusal the gate would only ever trust whatever the helper said most recently, which
 * is the hole #281 exists to close.
 *
 * An empty or blank value is REFUSED rather than stored: the helper answers `""` for registrations
 * written before the field existed, and storing that would burn the one slot on a value meaning
 * "unknown", after which the real receiver could never be captured.
 *
 * @returns true if this call wrote it; false if one was already pinned, the value was unusable, or
 *          the vault is not on this device. Callers must not read a `false` as a success.
 */
export async function recordChangeReceiver(id: string, receiver: unknown): Promise<boolean> {
  if (!storageAvailable()) return false
  const value = addressText(receiver) // a coordinator's answer that is not text is no receiver
  if (!value) return false
  try {
    // One transaction, not a read and then a write: a write built from an earlier read puts back
    // whatever it read, so a passphrase change landing in between would be undone (#599).
    return await updateRecord(id, (rec) => (rec.changeReceiver || (rec.cp ?? 0) >= 3 ? undefined : { ...rec, changeReceiver: value })) // already pinned - never overwrite
  } catch {
    return false
  }
}

// A backup's creation time bounds the scan floor a later backup of the restored record may carry (`boundedFloor`), so it is read
// as a time: a missing, non-numeric or future one (more than a day past this device's clock) becomes 0,
// which bounds nothing and says so, instead of "now", which would pass as a real creation time. How
// early is too early is decided once, in the module (`floorCeiling` answers -1 before Orchard).
function importedCreatedAt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= Date.now() + 86_400_000
    ? value
    : 0
}

/**
 * The scan floor a vault may carry: never above the height of its own creation, as the one rule
 * (`floorCeiling`, in the wasm) reads it from the record's `createdAt`. A floor above it would make a
 * restored wallet start scanning after the vault's notes and show none of them; one below only costs
 * scan time. A record with no usable creation time has no ceiling: the floor passes, with a warning,
 * and `unchecked` says so, so a backup carrying it is not called complete. The wasm must be ready
 * (`ensureWasm`).
 */
function boundedFloor(id: string, birthday: number | undefined, createdAt: number): { floor?: number; unchecked?: true } {
  if (birthday === undefined) return {}
  if (floorVerdict(birthday, createdAt) === 'unchecked') {
    console.warn(`vault ${id.slice(0, 8)}: no usable creation time, its scan floor is not bounded`)
    return { floor: birthday, unchecked: true }
  }
  return { floor: Math.min(birthday, floorCeiling(createdAt)) }
}

/** The same rule as a verdict on a floor a file already carries (#584's check): `ok` is what a backup
 *  built here would carry as it is, `above` one it would lower, `unchecked` one it would carry and not
 *  call complete. The wasm must be ready. */
export function floorVerdict(birthday: number, createdAt: number): 'ok' | 'above' | 'unchecked' {
  const ceiling = floorCeiling(createdAt)
  return ceiling < 0 ? 'unchecked' : birthday > ceiling ? 'above' : 'ok'
}

/** The receivers of a protocol-3 vault, from `adoptVaultReceivers` alone. */
export async function recordVerifiedReceivers(
  id: string,
  address: string,
  changeReceiver: string,
  viewingFingerprint: string,
  readAs?: { address: string; change: string },
  birthday?: number,
): Promise<boolean> {
  if (!storageAvailable()) return false
  if (birthday !== undefined) await ensureWasm()
  return updateRecord(id, (rec) => {
    // A repair that landed since this was read wins: nothing here was checked against it.
    if (readAs && ((rec.address ?? '') !== readAs.address || (rec.changeReceiver ?? '') !== readAs.change)) return undefined
    // The scan floor is kept from the first answer: a later, higher one would bury the vault's notes.
    // It is bounded by the stored record's creation time, read here: a caller's copy may carry none.
    const bounded = rec.birthday === undefined ? boundedFloor(id, birthday, rec.createdAt).floor : undefined
    const floor = bounded !== undefined ? { birthday: bounded } : {}
    return { ...rec, ...floor, address, changeReceiver, viewingFingerprint, receiversState: 'verified' as const }
  })
}

/** `viewingFingerprint` stays what this device verified, and the served one is shown beside it. */
export async function recordReceiversRefused(id: string, servedFingerprint: string): Promise<void> {
  if (!storageAvailable()) return
  await updateRecord(id, (rec) => ({ ...rec, servedFingerprint, receiversState: 'refused' }))
}

/** A member's repair: the agreed key's receivers replace the pin in one write, only if it is still
 *  refused. Only `repairVaultReceivers` calls this. */
export async function replaceRefusedReceivers(id: string, address: string, changeReceiver: string, viewingFingerprint: string): Promise<boolean> {
  if (!storageAvailable()) return false
  return updateRecord(id, (rec) => {
    if (rec.receiversState !== 'refused') return undefined
    // The sealed key is the old one: a backup must not pair it with the new address.
    const { servedFingerprint: _gone, ufvkIv: _iv, ufvkCipher: _cipher, ufvk: _clear, codeCompared: _compared, ...rest } = rec
    return { ...rest, address, changeReceiver, viewingFingerprint, receiversState: 'verified' as const }
  })
}

/** What a finished creation needs to register, and the fact that it finished, in one write: a card
 *  that resumes on `allSaved` must find the bundle beside it. */
export async function recordPinBundle(id: string, pinBundle: string, coordinator: string): Promise<void> {
  if (!storageAvailable()) return
  await updateRecord(id, (rec) => ({ ...rec, allSaved: true, coordinator, pinBundle }))
}

export async function updateVaultMeta(
  id: string,
  patch: Partial<Pick<VaultRecord, 'abandoned' | 'codeCompared' | 'roster' | 'name' | 'myName' | 'creatorName' | 'address' | 'pending' | 'allSaved' | 'coordinator'>>,
): Promise<void> {
  if (!storageAvailable()) return
  // A protocol-3 vault's address comes from one writer (`recordVerifiedReceivers`), and only that.
  await updateRecord(id, (rec) => {
    const { address, ...rest } = patch
    return { ...rec, ...rest, ...(address !== undefined && (rec.cp ?? 0) < 3 ? { address } : {}) }
  })
}

/** Remove a saved vault (and its encrypted share) from this device. */
/**
 * Drop this device's copy of a vault - the record, and with it the sealed share (#426).
 *
 * Returns whether the record is ACTUALLY gone. `deleteVault` no-ops when storage is unavailable,
 * and telling a member their share is off the device while it is still there is worse than an
 * error: they would hand the machine on believing it holds nothing.
 */
export async function forgetVault(id: string): Promise<boolean> {
  await deleteVault(id)
  const left = await listVaults()
  return !left.some((v) => v.id === id)
}

export async function deleteVault(id: string): Promise<void> {
  clearPayrollDraft(id) // the vault's typed payroll goes with it, whatever the store says next
  if (!storageAvailable()) return
  const db = await openDb()
  try {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).delete(id)
    await txDone(tx)
  } finally {
    db.close()
  }
}
