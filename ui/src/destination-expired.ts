import type { TFn } from './i18n'

/** The reason the coordinator and the local bridge give when the wallet library refused a
 *  destination for its ZIP 316 expiry (#1053). The seal's `DESTINATION_EXPIRED_REASON`. */
export const DESTINATION_EXPIRED = 'destination_expired'

/** Which way the address expired, and for a payroll the line (counted from 1, as the screen numbers
 *  lines). The library decides the expiry; the app only words its answer, and never re-checks it. */
export interface DestinationExpired {
  expiry: 'expired' | 'expires_too_soon'
  line?: number
}

/** The refusal, read from a coordinator or bridge answer, or undefined. An answer without a known
 *  `expiry` is not one: the words are made of it. */
export function destinationExpiredOf(body: unknown): DestinationExpired | undefined {
  if (!body || typeof body !== 'object') return undefined
  const b = body as { reason?: unknown; expiry?: unknown; line?: unknown }
  if (b.reason !== DESTINATION_EXPIRED) return undefined
  if (b.expiry !== 'expired' && b.expiry !== 'expires_too_soon') return undefined
  if (b.line === undefined) return { expiry: b.expiry }
  if (typeof b.line !== 'number' || !Number.isInteger(b.line) || b.line < 1) return undefined
  return { expiry: b.expiry, line: b.line }
}

/** The sentence for an expired destination. `lines` is how many lines the request had (0 for a
 *  payment), and the bound is applied here, so no caller can word a line the request did not have.
 *  `labelOf` names a payroll line when the screen holds the lines; a line with no label is named by
 *  its number alone. */
export function destinationExpiredText(t: TFn, refusal: DestinationExpired, lines: number, labelOf?: (line: number) => string | undefined): string {
  const e = expiredWithin(refusal, lines)
  const soon = e.expiry === 'expires_too_soon'
  if (e.line === undefined) return t(soon ? 'error.destinationExpiresSoon' : 'error.destinationExpired')
  const label = labelOf?.(e.line)?.trim()
  if (label) return t(soon ? 'error.destinationExpiresSoonLineNamed' : 'error.destinationExpiredLineNamed', { n: e.line, label })
  return t(soon ? 'error.destinationExpiresSoonLine' : 'error.destinationExpiredLine', { n: e.line })
}

/** The line of a refusal is the coordinator's word, so it is kept only where it can name a line
 *  this request had: a payment (`lines` 0) has none, and a line past the last one sent names
 *  nothing. Without it the words say the address expired, which is still true. */
export function expiredWithin(e: DestinationExpired, lines: number): DestinationExpired {
  if (e.line === undefined || e.line <= lines) return e
  return { expiry: e.expiry }
}

/** The coordinator counts the lines it was SENT; the screen numbers every row it shows, blank ones
 *  included. So a line is mapped back to the row on screen before it is named, or the member would be
 *  sent to the wrong row. A line that is not on screen any more is not named. */
export function expiredOnScreen<R>(e: DestinationExpired, sent: readonly R[], shown: readonly R[]): DestinationExpired {
  const w = expiredWithin(e, sent.length)
  if (w.line === undefined) return w
  const at = shown.indexOf(sent[w.line - 1] as R)
  return at < 0 ? { expiry: w.expiry } : { ...w, line: at + 1 }
}
