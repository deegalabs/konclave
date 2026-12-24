import { fmtZatExact } from './format'
import type { TFn } from './i18n'

/** The coordinator's code for a payment the vault cannot fund (`insufficient_funds_resp` in
 *  `helper-server`, which `shortfall.test.ts` reads, so the two cannot drift apart). */
export const INSUFFICIENT_FUNDS = 'insufficient funds'

/** What the vault can spend and what the payment needs, in zatoshi (#1016). `feeIncluded` is false when
 *  the amount alone is above the balance, so the coordinator refused it before it knew the fee. */
export interface Shortfall { availableZat: number; requiredZat: number; feeIncluded: boolean }

/** The refusal, read from a coordinator answer, or undefined. The two figures are what the message is
 *  made of, so an answer without both, or whose figures are not a shortfall, is not one. A coordinator
 *  from before `fee_included` does not send it: read as counting the fee, as the wording always did. */
export function shortfallOf(body: unknown): Shortfall | undefined {
  if (!body || typeof body !== 'object') return undefined
  const b = body as { error?: unknown; available_zat?: unknown; required_zat?: unknown; fee_included?: unknown }
  if (b.error !== INSUFFICIENT_FUNDS) return undefined
  const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
  if (!whole(b.available_zat) || !whole(b.required_zat) || b.required_zat <= b.available_zat) return undefined
  return { availableZat: b.available_zat, requiredZat: b.required_zat, feeIncluded: b.fee_included !== false }
}

/** The sentence with both figures, every zatoshi kept: the gap between them is the point of it, and it
 *  is usually the fee. ONE wording for a refused proposal, a refused send and a raw engine error. */
export function shortfallText(t: TFn, s: Shortfall): string {
  const vars = { have: fmtZatExact(s.availableZat), need: fmtZatExact(s.requiredZat) }
  return t(s.feeIncluded ? 'error.insufficientExact' : 'error.insufficientBeforeFee', vars)
}
