import { describe, expect, it, vi } from 'vitest'
import { amountAmbiguous, amountTyped, typedAmountZat, fmtZec, fmtZatExact, fmtZecExact, parseZecToZat, zatToZec, expiryLabel, fmtDate, fingerprintCode, vaultFingerprint } from './format'
import type { TFn } from './i18n'

// A fake translator: echoes the key with its vars, so we can assert which label was chosen.
const t: TFn = (key, vars) =>
  vars ? `${key}(${Object.entries(vars).map(([k, v]) => `${k}=${v}`).join(',')})` : key

describe('parseZecToZat (mirrors money.rs::from_zec_str, no floating point)', () => {
  it('parses integers, decimals, and typing-friendly forms', () => {
    expect(parseZecToZat('1')).toBe(100_000_000)
    expect(parseZecToZat('1.5')).toBe(150_000_000)
    expect(parseZecToZat('0.00000001')).toBe(1) // one zatoshi
    expect(parseZecToZat('.5')).toBe(50_000_000)
    expect(parseZecToZat('5.')).toBe(500_000_000)
    expect(parseZecToZat('  0.001  ')).toBe(100_000) // trimmed
  })

  it('rejects invalid input rather than guessing', () => {
    expect(parseZecToZat('')).toBeNull()
    expect(parseZecToZat('.')).toBeNull()
    expect(parseZecToZat('abc')).toBeNull()
    expect(parseZecToZat('-1')).toBeNull()
    expect(parseZecToZat('1.234567890')).toBeNull() // > 8 fractional digits
    expect(parseZecToZat('1,5')).toBeNull() // comma is not a decimal point
  })

  it('round-trips with zatToZec', () => {
    for (const zec of ['0.00000001', '1.23456789', '21000000']) {
      const zat = parseZecToZat(zec)
      expect(zat).not.toBeNull()
      expect(zatToZec(zat as number)).toBe(Number(zec).toFixed(8))
    }
  })
})

describe('fmtZec', () => {
  it('formats to 4 decimals from string or number', () => {
    expect(fmtZec('0.0005')).toBe('0.0005')
    expect(fmtZec(1.23456)).toBe('1.2346')
    expect(fmtZec('12')).toBe('12.0000')
  })
  it('falls back on empty / non-finite', () => {
    expect(fmtZec('')).toBe('-')
    expect(fmtZec(undefined)).toBe('-')
    expect(fmtZec('abc')).toBe('-')
    expect(fmtZec('', 'n/a')).toBe('n/a')
  })
})

describe('expiryLabel', () => {
  it('is empty when there is no real expiry (missing or the "never" sentinel)', () => {
    expect(expiryLabel(undefined, t)).toBe('')
    expect(expiryLabel(0, t)).toBe('')
    expect(expiryLabel(Number.MAX_SAFE_INTEGER, t)).toBe('') // beyond the sane horizon
  })
  it('reports expired when the moment has passed', () => {
    const past = Math.floor(Date.now() / 1000) - 3600
    expect(expiryLabel(past, t)).toBe('expiry.expired')
  })
  it('reads the deadline second as the coordinator does: open through it, expired after it', () => {
    const e = 1_800_000_000
    vi.useFakeTimers()
    try {
      vi.setSystemTime(e * 1000 + 999)
      expect(expiryLabel(e, t)).not.toBe('expiry.expired')
      vi.setSystemTime((e + 1) * 1000)
      expect(expiryLabel(e, t)).toBe('expiry.expired')
    } finally {
      vi.useRealTimers()
    }
  })
  it('uses hours under 48h and days beyond', () => {
    const inTenHours = Math.floor(Date.now() / 1000) + 10 * 3600
    expect(expiryLabel(inTenHours, t)).toMatch(/^expiry\.hours\(h=\d+\)$/)
    const inThreeDays = Math.floor(Date.now() / 1000) + 3 * 24 * 3600
    expect(expiryLabel(inThreeDays, t)).toMatch(/^expiry\.days\(d=\d+\)$/)
  })
})

describe('fmtDate', () => {
  it('renders DD/MM/YYYY from a real unix timestamp', () => {
    // Build in LOCAL time so format (which reads local getDate/getMonth) is tz-independent.
    const unix = Math.floor(new Date(2026, 4, 4, 12, 0, 0).getTime() / 1000) // 2026-05-04
    expect(fmtDate(unix)).toBe('04/05/2026') // default (pt-BR)
    expect(fmtDate(unix, 'pt-BR')).toBe('04/05/2026')
    expect(fmtDate(unix, 'en')).toBe('05/04/2026') // en -> MM/DD/YYYY
  })
  it('returns - for absent/invalid, never NaN', () => {
    expect(fmtDate(undefined)).toBe('-')
    expect(fmtDate(0)).toBe('-')
    expect(fmtDate(Number.MAX_SAFE_INTEGER)).toBe('-')
  })
})

describe('fingerprintCode (pure - vault fingerprint encoding, #65 I4)', () => {
  it('is deterministic and formatted as three groups of three Crockford chars', () => {
    const d = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7])
    const code = fingerprintCode(d)
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{3}-[0-9A-HJKMNP-TV-Z]{3}-[0-9A-HJKMNP-TV-Z]{3}$/)
    expect(fingerprintCode(d)).toBe(code) // same bytes -> same code
  })
  it('excludes the ambiguous letters I, L, O, U', () => {
    // exercise many byte patterns; none of the ambiguous glyphs may appear
    for (let i = 0; i < 64; i++) {
      const code = fingerprintCode(new Uint8Array([i, i * 3, i * 7, i * 11, i * 13, i * 17]))
      expect(code).not.toMatch(/[ILOU]/)
    }
  })
  it('different digests yield different codes (uses the top 45 bits)', () => {
    const a = fingerprintCode(new Uint8Array([9, 9, 9, 9, 9, 9]))
    const b = fingerprintCode(new Uint8Array([8, 9, 9, 9, 9, 9]))
    expect(a).not.toBe(b)
  })
})

describe('vaultFingerprint (SHA-256 of the public group identity)', () => {
  it('same group key -> same code; case/whitespace-insensitive', async () => {
    const gk = 'a25c53f7bf9a6f68b8b105503b23e6e22dd4033b00f5f9e6bb35b4bcd709a73a'
    const a = await vaultFingerprint(gk)
    expect(a).toMatch(/^[0-9A-Z]{3}-[0-9A-Z]{3}-[0-9A-Z]{3}$/)
    expect(await vaultFingerprint('  ' + gk.toUpperCase() + '  ')).toBe(a)
  })
  it('a different group (impostor/separate DKG) -> a different code', async () => {
    const a = await vaultFingerprint('a25c53f7bf9a6f68b8b105503b23e6e22dd4033b00f5f9e6bb35b4bcd709a73a')
    const b = await vaultFingerprint('6b207009592233c7ab835765f35093ed357380589a4380a4d0cfd3c9d0c00c0b')
    expect(a).not.toBe(b)
  })
})

// A screen about money must not tell you an amount is zero when it is not. ZEC divides into 100
// million, so a real payment can sit below the fourth decimal - which is exactly where a nearly
// empty vault operates.
describe('fmtZec - a real amount is never shown as zero', () => {
  it('keeps four decimals for ordinary amounts', () => {
    expect(fmtZec('1.5')).toBe('1.5000')
    expect(fmtZec(0.1234)).toBe('0.1234')
    expect(fmtZec('0.00012345')).toBe('0.0001')
  })

  it('shows an amount smaller than the four-decimal floor as itself', () => {
    expect(fmtZec('0.000025')).toBe('0.000025') // 2500 zatoshi
    expect(fmtZec('0.000015')).toBe('0.000015') // 1500 zatoshi
    expect(fmtZec('0.00000001')).toBe('0.00000001') // one zatoshi
  })

  it('still shows a true zero as zero', () => {
    expect(fmtZec(0)).toBe('0.0000')
    expect(fmtZec('0')).toBe('0.0000')
  })

  it('keeps the sign on a small negative', () => {
    expect(fmtZec(-0.000025)).toBe('-0.000025')
  })

  it('falls back on nothing and on nonsense', () => {
    expect(fmtZec(undefined)).toBe('-')
    expect(fmtZec('abc')).toBe('-')
  })
})

// Rounding is right for reading and wrong for comparing. An error that says "the vault has X and
// this needs Y" must not print the same number twice.
describe('fmtZecExact - a figure that decides something is never rounded away', () => {
  it('keeps the decimals that tell two close figures apart', () => {
    expect(fmtZecExact(0.0002)).toBe('0.0002')
    expect(fmtZecExact(0.00024)).toBe('0.00024')
    expect(fmtZecExact(0.0002)).not.toBe(fmtZecExact(0.00024))
  })

  it('never shows fewer than four decimals, so it still reads as money', () => {
    expect(fmtZecExact(1.5)).toBe('1.5000')
    expect(fmtZecExact(12)).toBe('12.0000')
    expect(fmtZecExact(0)).toBe('0.0000')
  })

  it('goes all the way to one zatoshi', () => {
    expect(fmtZecExact(0.00000001)).toBe('0.00000001')
  })

  it('falls back on nonsense', () => {
    expect(fmtZecExact(NaN)).toBe('-')
  })
})

// Caught reviewing the funding rules against a live vault: the cost box said this payment takes
// 0.0002 out of a 0.0002 balance - looking exactly affordable - while warning it was 0.00004 short.
// Both figures were real and different; four decimals printed them the same.
describe('fmtZecExact - figures shown to be compared must not collide', () => {
  it('tells the vault balance and what a payment costs apart', () => {
    const balance = 20000 / 1e8   // what the vault holds
    const cost = 24000 / 1e8      // amount + network fee
    expect(fmtZec(balance)).toBe(fmtZec(cost))            // the collision, at four decimals
    expect(fmtZecExact(balance)).not.toBe(fmtZecExact(cost))
    expect(fmtZecExact(cost)).toBe('0.00024')
  })

  it('names the shortfall as itself, not as zero', () => {
    expect(fmtZecExact(4000 / 1e8)).toBe('0.00004')
  })
})

// The pt-BR payment screen refused "0,0005": the field kept the comma and `parseZecToZat`, which
// mirrors the backend's parser, rejects it, so a member typing their own decimal separator met a
// dead button. The parser stays strict (it is also what the proposal carries to the backend); what
// a member TYPES is turned into the canonical decimal once, in `amountTyped`.
describe('amountTyped (what a member types becomes the canonical decimal)', () => {
  it('reads a comma decimal as the decimal point', () => {
    expect(amountTyped('0,0005')).toBe('0.0005')
    expect(parseZecToZat(amountTyped('0,0005'))).toBe(50_000)
    expect(amountTyped(',5')).toBe('.5')
    expect(amountTyped('5,')).toBe('5.')
    expect(amountTyped(' 0,5 ')).toBe('0.5')
  })

  it('leaves a dot decimal and anything else as typed', () => {
    expect(amountTyped('0.0005')).toBe('0.0005')
    expect(amountTyped('')).toBe('')
    expect(amountTyped('abc')).toBe('abc')
  })

  it('never guesses a thousands separator: two separators stay unreadable', () => {
    // "1.000,5" and "1,000.5" mean different amounts in pt-BR and en; reading either would be a
    // guess about money, so both stay as typed and the parser refuses them.
    expect(parseZecToZat(amountTyped('1.000,5'))).toBeNull()
    expect(parseZecToZat(amountTyped('1,000.5'))).toBeNull()
    expect(parseZecToZat(amountTyped('1,2,3'))).toBeNull()
    // Left exactly as typed, not half-converted: the parser has to see the ambiguity.
    expect(amountTyped('1.000,5')).toBe('1.000,5')
    expect(amountTyped('1,2,3')).toBe('1,2,3')
    expect(parseZecToZat(amountTyped('1 000,5'))).toBeNull()
    expect(parseZecToZat(amountTyped('0,123456789'))).toBeNull() // 9 decimals
    expect(parseZecToZat(amountTyped('0,00000001'))).toBe(1) // one zatoshi
  })
})

// Daniel, 2026-10-21: one rule everywhere. A separator (dot or comma) followed by exactly three
// digits, with an integer part other than zero, is ambiguous between a decimal and a thousands
// separator (1.500 / 1,500: 1.5 or 1500) and is refused with its own message.
describe('amountAmbiguous (a separator before exactly three digits, integer part not zero)', () => {
  it('is ambiguous on either separator', () => {
    for (const s of ['1,500', '1.500', '12,345', '12.345', '999,000', '1234.500', ' 1,500 ']) expect(amountAmbiguous(s), s).toBe(true)
  })

  it('is not ambiguous with a zero integer part or another group size', () => {
    for (const s of ['0.001', '0,0005', '0,500', '0.500', '.500', ',500', '1,5', '1.50', '1,5000', '1.5', '1000', '']) expect(amountAmbiguous(s), s).toBe(false)
  })
})

describe('typedAmountZat (the one reader of a typed amount)', () => {
  it('reads either decimal separator', () => {
    expect(typedAmountZat('0.001')).toBe(100_000)
    expect(typedAmountZat('0,0005')).toBe(50_000)
    expect(typedAmountZat('1,5')).toBe(150_000_000)
  })

  it('refuses what is ambiguous, even what the strict parser would read', () => {
    // parseZecToZat('1.500') is 1.5 ZEC; typed by a member it may mean 1500.
    expect(parseZecToZat('1.500')).toBe(150_000_000)
    expect(typedAmountZat('1.500')).toBeNull()
    expect(typedAmountZat('1,500')).toBeNull()
  })

  it('refuses what the parser refuses', () => {
    for (const s of ['1.000,5', '1,2,3', '0,123456789', 'abc', '-0,5', '']) expect(typedAmountZat(s), s).toBeNull()
  })
})

describe('fmtZatExact - whole zatoshi written as fmtZecExact writes ZEC', () => {
  it('keeps every zatoshi and at least four decimals', () => {
    expect(fmtZatExact(300_000_000)).toBe('3.0000')
    expect(fmtZatExact(123_456_789)).toBe('1.23456789')
    expect(fmtZatExact(-1)).toBe('-0.00000001')
  })
})
