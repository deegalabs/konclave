/// <reference types="node" />
// Every key in the dictionaries is read by the app, and every key the app builds at run time exists
// (#319). The parity test in `locales.test.ts` compares the two dictionaries with each other, so it
// cannot see a key nobody reads (a stale copy of live text, where a copy fix lands and changes
// nothing) or a key built from a prefix and a value (`t('state.' + p.state)`), where a new value
// renders the raw key.
//
// A key is read when it appears as a string in the app's code, comments removed, or when it is one
// of the keys a prefix below builds. Each prefix lists its values against the type the code builds
// them from, so a new value that has no key fails `tsc` here or the existence check below.
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { en } from './en'
import { ptBR } from './pt-BR'
import { codeAt, codeOf } from '../source-scan'
import type { Band } from '../desk'
import type { DkgCeremony } from '../dkg-ceremony'
import type { PassLabel } from '../passphrase'
import type { ReadFailure, ReadSource } from '../read-failure'
import type { ServiceUrlRefusal } from '../service-url'
import type { FailureCode } from '../background-session'
import type { ChangeKind } from '../since-last'
import type { Cell, Party, TrustRow } from '../trust-facts'

/** Lists every member of `T` exactly: a value the type gains and the list lacks fails `tsc`. */
const all = <T extends string>() => <const L extends readonly T[]>(list: L & ([T] extends [L[number]] ? unknown : never)) => list

type LogWhat = Parameters<NonNullable<DkgCeremony['onLog']>>[0]
// A proposal's state is a plain string on the wire (`api.ts`); these are the states the store has.
const STATES = ['awaiting', 'ready', 'sent', 'confirmed', 'rejected', 'expired', 'cancelled', 'superseded'] as const

/** Each prefix the app builds a key from, with every value it builds it with, and where. */
const DYNAMIC: Record<string, readonly string[]> = {
  // Activity.tsx, its `Tab` type
  'activity.tab.': ['proposals', 'since', 'evidence'],
  // desk.ts, `bandOf`
  'desk.band.': all<Band>()(['sign', 'vote', 'wait', 'voted']),
  'desk.line.': all<Band>()(['sign', 'vote', 'wait', 'voted']),
  // NetVault.tsx, the ceremony's `onLog`
  'net.log.': all<LogWhat>()(['r2From', 'cantOpen', 'anomaly']),
  // components.tsx, the meter, shown only once something is typed (so never `empty`)
  'pass.': all<Exclude<PassLabel, 'empty'>>()(['weak', 'fair', 'good', 'strong']),
  // ReadState.tsx
  'read.': all<ReadFailure>()(['offline', 'timeout', 'denied', 'missing', 'unavailable', 'malformed']),
  'read.who.': all<ReadSource>()(['bridge', 'coordinator', 'device']),
  // Settings.tsx and Vaults.tsx
  'serviceUrl.': all<ServiceUrlRefusal>()(['empty', 'tooLong', 'character', 'credentials', 'query', 'fragment', 'scheme', 'insecure', 'path', 'malformed']),
  // SigningPanel.tsx
  'signing.peerFailed.': all<FailureCode>()(['funds', 'ceremony', 'coordinator', 'unknown']),
  // since-last.ts, `labelKey`: two kinds have their own words, the others say the state they reached
  'since.kind.': ['arrived', 'new'] satisfies readonly ChangeKind[],
  // Ledger, NewPayroll, Proposal, Proposals, SinceLast, Dashboard, send-preflight
  'stamp.': STATES,
  'state.': STATES,
  // Settings.tsx, the trust table (trust-facts.ts)
  'trust.cell.': all<Cell>()(['yes', 'no', 'metadata', 'quorum', 'builds', 'keeps', 'sealedWhenRegistered', 'untilUnlock', 'writes']),
  'trust.party.': all<Party>()(['members', 'server', 'relay', 'link']),
  'trust.row.': all<TrustRow['what']>()(['books', 'memos', 'payment', 'move', 'propose']),
}

// shown-vault.ts, `refusalKey`: a screen's name and a refusal, both from values in that function.
const REFUSAL = ['settings.vaultGone', 'settings.vaultChanged', 'payment.vaultGone', 'payment.vaultChanged']

// Strings the code builds the same way that are not dictionary keys: localStorage names.
const NOT_KEYS = new Set(['konclave.signed.', 'konclave.unreadable.'])

const SRC = join(__dirname, '..')
const appFiles = (readdirSync(SRC, { recursive: true }) as string[])
  .map((f) => f.replace(/\\/g, '/'))
  .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && !/\.d\.ts$/.test(f))
  .filter((f) => f !== 'i18n/en.ts' && f !== 'i18n/pt-BR.ts' && f !== 'source-scan.ts' && !f.startsWith('test-setup/'))
const code = appFiles.map((f) => codeAt(join(SRC, f)))
const strings = new Set(code.flatMap((c) => [...c.matchAll(/['"`]([a-zA-Z][\w.-]*)['"`]/g)].map((m) => m[1] ?? '')))
const built = new Set([...Object.entries(DYNAMIC).flatMap(([p, vs]) => vs.map((v) => p + v)), ...REFUSAL])

describe('the dictionaries hold only keys the app reads (#319)', () => {
  it('every key is read: as a string in the code, or built from a prefix listed here', () => {
    const dead = Object.keys(en).filter((k) => !strings.has(k) && !built.has(k))
    expect(dead, `keys no code reads: ${dead.join(', ')}`).toEqual([])
  })

  for (const [lang, dict] of [['en', en], ['pt-BR', ptBR]] as const) {
    it(`${lang}: every key a prefix builds exists`, () => {
      const missing = [...built].filter((k) => !(k in dict))
      expect(missing, `built keys missing in ${lang}: ${missing.join(', ')}`).toEqual([])
    })
  }

  it('every prefix the code builds a key from is listed here', () => {
    const prefixes = new Set(code.flatMap((c) => [
      ...[...c.matchAll(/['"`]([a-z][\w.]*\.)['"`]\s*\+/g)].map((m) => m[1] ?? ''),
      ...[...c.matchAll(/`([a-z][\w.]*\.)\$\{/g)].map((m) => m[1] ?? ''),
    ]))
    const unlisted = [...prefixes].filter((p) => !(p in DYNAMIC) && !NOT_KEYS.has(p))
    expect(unlisted, `prefixes built in the code and not listed: ${unlisted.join(', ')}`).toEqual([])
  })

  it("shown-vault.ts still builds the refusal keys listed here, from the two screens' names", () => {
    const sv = codeOf('./shown-vault.ts')
    expect(sv).toContain("where: 'settings' | 'payment'")
    expect(sv).toContain("`${where}.${r.gone ? 'vaultGone' : 'vaultChanged'}`")
  })
})
