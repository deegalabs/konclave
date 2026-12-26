import { fmtZatExact } from './format'
import type { TFn } from './i18n'

/** The coordinator's code for a payment the vault cannot fund (`insufficient_funds_resp` in
 *  `helper-server`, which `shortfall.test.ts` reads, so the two cannot drift apart). */
export const INSUFFICIENT_FUNDS = 'insufficient funds'

/** What the vault can spend and what the payment needs, in zatoshi (#1016). `fee` is how the needed
 *  figure counts the network fee, when the coordinator says: at the highest rate (its check, whatever
 *  the send will be charged), or not at all (the amount alone is above the balance). Without it the
 *  message claims nothing about the rate. */
export interface Shortfall { availableZat: number; requiredZat: number; fee?: 'highest_rate' | 'not_counted' }

const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

/** The refusal, read from a coordinator answer, or undefined. The two figures are what the message is
 *  made of, so an answer without both, or whose figures are not a shortfall, is not one. */
export function shortfallOf(body: unknown): Shortfall | undefined {
  if (!body || typeof body !== 'object') return undefined
  const b = body as { error?: unknown; available_zat?: unknown; required_zat?: unknown; fee?: unknown }
  if (b.error !== INSUFFICIENT_FUNDS) return undefined
  if (!whole(b.available_zat) || !whole(b.required_zat) || b.required_zat <= b.available_zat) return undefined
  const s = { availableZat: b.available_zat, requiredZat: b.required_zat }
  return b.fee === 'highest_rate' || b.fee === 'not_counted' ? { ...s, fee: b.fee } : s
}

/** The two figures in a raw engine error, or undefined: a shortfall met while the transaction was being
 *  built, after the coordinator's check. The engine does not say at which rate. */
export function shortfallInText(raw: string): Shortfall | undefined {
  const m = /available:\s*Zatoshis\((\d+)\)[\s\S]*?required:\s*Zatoshis\((\d+)\)/i.exec(raw)
  return m ? shortfallOf({ error: INSUFFICIENT_FUNDS, available_zat: Number(m[1]), required_zat: Number(m[2]) }) : undefined
}

const KEYS = { highest_rate: 'error.insufficientReserve', not_counted: 'error.insufficientBeforeFee' } as const

/** The sentence with both figures, every zatoshi kept: the gap between them is the point of it, and it
 *  is usually the fee. ONE wording of the figures for a refused proposal, a refused send and a raw engine
 *  error. What to do about it differs (`at`): a payment refused at the send is approved and holds its
 *  amount until it expires (`reservedZatOf`), so a new proposal can only use what is left.
 *  `have` and `need` replace a figure where the screen draws it itself, under the veil. */
export function shortfallText(t: TFn, s: Shortfall, at: 'propose' | 'send', have = fmtZatExact(s.availableZat), need = fmtZatExact(s.requiredZat)): string {
  const figures = t(s.fee ? KEYS[s.fee] : 'error.insufficientExact', { have, need })
  return `${figures} ${t(at === 'send' ? 'error.shortfallAtSend' : 'error.shortfallAtPropose')}`
}
