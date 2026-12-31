/** The bytes a shielded memo holds. The coordinator refuses a longer one (`validate_memo`). */
export const MEMO_MAX = 512

/** The length of a memo as the network counts it: UTF-8 bytes, so an accented letter is two. */
export function memoBytes(s: string): number {
  return new TextEncoder().encode(s).length
}

/** The coordinator's code for a memo longer than that (#294). */
export const MEMO_TOO_LONG = 'memo_too_long'
