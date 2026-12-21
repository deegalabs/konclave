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

/** The sentence for an expired destination. `labelOf` names a payroll line when the screen holds
 *  the lines; a line with no label is named by its number alone. */
export function destinationExpiredText(t: TFn, e: DestinationExpired, labelOf?: (line: number) => string | undefined): string {
  const soon = e.expiry === 'expires_too_soon'
  if (e.line === undefined) return t(soon ? 'error.destinationExpiresSoon' : 'error.destinationExpired')
  const label = labelOf?.(e.line)?.trim()
  if (label) return t(soon ? 'error.destinationExpiresSoonLineNamed' : 'error.destinationExpiredLineNamed', { n: e.line, label })
  return t(soon ? 'error.destinationExpiresSoonLine' : 'error.destinationExpiredLine', { n: e.line })
}

/** The coordinator counts the lines it was SENT; the screen numbers every row it shows, blank ones
 *  included. So a line is mapped back to the row on screen before it is named, or the member would be
 *  sent to the wrong row. A line the screen no longer holds keeps the coordinator's number. */
export function expiredOnScreen<R>(e: DestinationExpired, sent: readonly R[], shown: readonly R[]): DestinationExpired {
  if (e.line === undefined) return e
  const at = shown.indexOf(sent[e.line - 1] as R)
  return at < 0 ? e : { ...e, line: at + 1 }
}
