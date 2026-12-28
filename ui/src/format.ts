// Shared formatting helpers - single source of truth for money, dates, and expiry,
// so screens don't each reimplement (and diverge on) the same logic.
//
// Money mirrors the backend's Zatoshis (orchestrator/src/money.rs): 8 fractional digits,
// integer zatoshis, no floating-point drift.

import type { TFn } from './i18n'

const ZAT_PER_ZEC = 100_000_000

/** Far-future unix (seconds) horizon. The backend uses i64::MAX to mean "never expires";
 *  anything at/beyond a sane horizon (≈ year 5000) is treated as "no real timestamp" so the
 *  sentinel and any overflow never render as an absurd "…d" or an Invalid Date. */
const MAX_SANE_UNIX = 95_617_584_000

function isRealUnix(unix?: number): unix is number {
  return typeof unix === 'number' && Number.isFinite(unix) && unix > 0 && unix < MAX_SANE_UNIX
}

/**
 * Format a ZEC amount (string or number) with 4 decimals. Falls back when not finite.
 *
 * A non-zero amount is NEVER shown as zero. Four decimals is the right measure for ordinary sums,
 * but ZEC divides into 100 million, so a real payment can be smaller than the last digit shown -
 * and rendering 2500 zatoshi as "0.0000" tells the reader the opposite of the truth on a screen
 * about money. Below that floor the figure keeps enough decimals to be itself (up to all 8),
 * trailing zeros trimmed so ordinary amounts are unaffected.
 */
export function fmtZec(zec?: string | number, fallback = '-'): string {
  if (zec === undefined || zec === null || zec === '') return fallback
  const n = typeof zec === 'number' ? zec : Number(zec)
  if (!Number.isFinite(n)) return fallback
  const at4 = n.toFixed(4)
  if (n === 0 || Number(at4) !== 0) return at4
  // Smaller than the 4-decimal floor: show it truthfully rather than as zero.
  const sign = n < 0 ? '-' : ''
  const full = Math.abs(n).toFixed(8).replace(/0+$/, '')
  return sign + full
}

/**
 * A ZEC figure that must be EXACT, because a difference decides the outcome. `fmtZec` rounds to four
 * decimals, which is right for reading but wrong for comparing: 0.0002 and 0.00024 both print as
 * "0.0002", so an error saying "the vault has X and this needs Y" would name the same number twice.
 * Keeps every significant decimal (up to 8), never fewer than four, so it still reads as money.
 */
export function fmtZecExact(zec: number): string {
  if (!Number.isFinite(zec)) return '-'
  let s = zec.toFixed(8)
  const minLen = s.indexOf('.') + 5 // the fourth decimal
  while (s.length > minLen && s.endsWith('0')) s = s.slice(0, -1)
  return s
}

/** A whole number of zatoshi as fmtZecExact writes it: at least four decimals, every zatoshi kept. */
export function fmtZatExact(zat: number): string {
  return fmtZecExact(Number(zatToZec(zat)))
}

/** Parse a ZEC decimal string into integer zatoshis, mirroring money.rs::from_zec_str,
 *  without floating point. Accepts `12`, `1.5`, `.5`, `5.` (typing-friendly); rejects empty,
 *  a lone dot, non-numeric, negative, or > 8 fractional digits. Returns null when invalid. */
export function parseZecToZat(zec: string): number | null {
  const s = (zec ?? '').trim()
  if (!/^(\d+\.?\d{0,8}|\.\d{1,8})$/.test(s)) return null
  const [w = '', f = ''] = s.split('.')
  const whole = w === '' ? 0 : parseInt(w, 10)
  const frac = parseInt((f + '00000000').slice(0, 8) || '0', 10)
  const zat = whole * ZAT_PER_ZEC + frac
  return Number.isSafeInteger(zat) ? zat : null
}

/** What a member typed in an amount field, as the canonical decimal `parseZecToZat` reads and the
 *  proposal carries. The field keeps what was typed (a pt-BR keypad has only the comma); this is
 *  applied wherever the amount is read or sent. A lone comma is the decimal point. Two separators
 *  (`1.000,5`, `1,000.5`) are left as typed, so the parser refuses them: reading a thousands
 *  separator would be a guess about money. */
export function amountTyped(raw: string): string {
  const s = (raw ?? '').trim()
  return s.includes('.') || s.indexOf(',') !== s.lastIndexOf(',') || amountAmbiguous(s) ? s : s.replace(',', '.')
}

/** A separator (dot or comma) before exactly three digits, with an integer part other than zero
 *  (`1.500`, `1,500`, `12.345`), reads as 1.5 in one language and as 1500 in the other. It is
 *  refused with its own message, never read either way (Daniel, 2026-10-21). `0.001` and `0,500`
 *  are not ambiguous: no thousands separator follows a zero. */
export function amountAmbiguous(raw: string): boolean {
  const m = /^(\d+)[.,]\d{3}$/.exec((raw ?? '').trim())
  return !!m && /[1-9]/.test(m[1]!)
}

/** The one reader of an amount a member typed, in zatoshis, or `null` when it cannot be paid as
 *  typed: ambiguous (`amountAmbiguous`), or refused by the strict parser. Every screen with an
 *  amount field reads it here; none calls `parseZecToZat` on a typed field, which alone would read
 *  `1.500` as 1.5. */
export function typedAmountZat(raw: string): number | null {
  return amountAmbiguous(raw) ? null : parseZecToZat(amountTyped(raw))
}

/**
 * Sum amounts in integer zatoshi (#303). A ledger total is the sum of its rows to the last digit;
 * adding the decimal strings as floating-point numbers drifts over dozens of 8-place entries. The
 * Ledger's totals go through here and are formatted once, with `zatToZec`.
 */
export function sumZat(items: ReadonlyArray<{ value_zat: number }>): number {
  return items.reduce((acc, i) => acc + (Number.isSafeInteger(i.value_zat) ? i.value_zat : 0), 0)
}

/** Format integer zatoshis as a full ZEC decimal string (8 places). */
export function zatToZec(zat: number): string {
  return (zat / ZAT_PER_ZEC).toFixed(8)
}

/** The same date with the hour (HH:MM, 24h), for facts that are hour-scale, like a deadline. */
export function fmtDateTime(unix?: number, locale: 'pt-BR' | 'en' = 'pt-BR'): string {
  const day = fmtDate(unix, locale)
  if (day === '-') return day
  const d = new Date((unix as number) * 1000)
  return `${day} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** Whether a deadline (unix seconds) has passed at `nowMs`: the screen's one reading of the deadline
 *  second, the coordinator's (`past_deadline`, orchestrator/src/proposal.rs). Whole seconds, still
 *  open during the second the deadline names, expired after it. */
export function deadlinePassed(expiryUnix: number, nowMs: number): boolean {
  return expiryUnix < Math.floor(nowMs / 1000)
}

/** Human expiry label from an expiry unix (seconds). Empty string when there is no expiry
 *  (missing, or the "never expires" sentinel). */
export function expiryLabel(unix: number | undefined, t: TFn): string {
  if (!isRealUnix(unix)) return ''
  const now = Date.now()
  if (deadlinePassed(unix, now)) return t('expiry.expired')
  const ms = Math.max(0, unix * 1000 - now)
  const h = Math.floor(ms / 3_600_000)
  return h < 48 ? t('expiry.hours', { h }) : t('expiry.days', { d: Math.floor(h / 24) })
}

/** Locale-aware numeric date from a real unix timestamp (seconds): DD/MM/YYYY in pt-BR,
 *  MM/DD/YYYY in en (each locale's convention). '-' when absent/invalid, never NaN.
 *  Year-qualified: a ledger handed to an accountant must distinguish 2026 from 2027.
 *  Defaults to pt-BR so existing callers/tests are unchanged. */
export function fmtDate(unix?: number, locale: 'pt-BR' | 'en' = 'pt-BR'): string {
  if (!isRealUnix(unix)) return '-'
  const d = new Date(unix * 1000)
  if (Number.isNaN(d.getTime())) return '-'
  const dd = String(d.getDate()).padStart(2, '0')
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const yyyy = d.getFullYear()
  return locale === 'en' ? `${mm}/${dd}/${yyyy}` : `${dd}/${mm}/${yyyy}`
}

/** Abbreviate a long address/hex for display: head…tail. */
export function shortAddr(addr: string, head = 6, tail = 6): string {
  if (addr.length <= head + tail + 1) return addr
  return `${addr.slice(0, head)}…${addr.slice(-tail)}`
}

// Crockford base32 (no I/L/O/U) - unambiguous when read aloud or copied by hand.
/** The public explorer's page for a mainnet transaction. The one place the app writes that URL,
 *  so the book, its export and the screens open the same page (#302). */
export function explorerTxUrl(txid: string): string {
  return `https://mainnet.zcashexplorer.app/transactions/${txid}`
}

/** The second, independent explorer's page for a transaction, which the proof page offers beside the
 *  first (#1201). Kept here with it, so the app writes no explorer address anywhere else. */
export function blockchairTxUrl(txid: string): string {
  return `https://blockchair.com/zcash/transaction/${txid}`
}

export const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** Pure: encode the first bytes of a digest as a 9-char code grouped 3-3-3 (≈45 bits).
 *  Deterministic and side-effect free so it can be unit-tested without WebCrypto. */
export function fingerprintCode(digest: Uint8Array): string {
  let bits = 0
  let value = 0
  let out = ''
  for (let i = 0; i < digest.length && out.length < 9; i++) {
    value = (value << 8) | (digest[i] ?? 0)
    bits += 8
    while (bits >= 5 && out.length < 9) {
      bits -= 5
      out += CROCKFORD[(value >>> bits) & 31]
    }
  }
  return `${out.slice(0, 3)}-${out.slice(3, 6)}-${out.slice(6, 9)}`
}

/** The code of what a vault's viewing key derives: its group key and its two receivers, the things a
 *  device pins and that land on chain. 125 bits, in groups of 5, since a coordinator can grind for a
 *  shorter one: it says two devices agree, not that the key is the one the members meant. */
export async function receiversFingerprint(groupKeyHex: string, externalHex: string, internalHex: string): Promise<string> {
  const bytes = (hex: string) => {
    if (hex.length % 2 || /[^0-9a-f]/i.test(hex)) throw new Error('not hex')
    return Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16))
  }
  const parts = [new TextEncoder().encode('konclave-vfp-v2\0'), bytes(groupKeyHex.toLowerCase()), bytes(externalHex), bytes(internalHex)]
  const data = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) { data.set(p, at); at += p.length }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of digest) {
    value = ((value << 8) | byte) & 0xffff
    bits += 8
    while (bits >= 5 && out.length < 25) {
      bits -= 5
      out += CROCKFORD[(value >>> bits) & 31]
    }
  }
  return (out.match(/.{5}/g) ?? []).join('-')
}

/** A short, human-comparable fingerprint of a vault's PUBLIC group identity (its group verifying
 *  key hex). In FROST DKG the group key is a function of every participant's contribution, so every
 *  device that ran the SAME ceremony derives the SAME code, and a separate/impostor DKG derives a
 *  DIFFERENT one. Members read it aloud out of band to confirm one shared vault + roster - the
 *  detection half of authenticated admission (#65 / ADR-0007 I4; the PIN is the prevention half). */
export async function vaultFingerprint(identity: string): Promise<string> {
  const data = new TextEncoder().encode(identity.trim().toLowerCase())
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  return fingerprintCode(digest)
}
