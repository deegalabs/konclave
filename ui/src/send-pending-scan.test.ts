import { describe, expect, it } from 'vitest'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { codeAt } from './source-scan'
import { mapNetProposal } from './api'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'

// The bridge says a send of a payment is on record and unsettled in one field. Only desk.ts reads it
// (`sendPendingOf`), so the Dashboard, the list, the ledger's state and the proposal screen cannot
// disagree about whether such a payment may be sent.
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const f = join(dir, n)
    if (statSync(f).isDirectory()) return n === 'node_modules' ? [] : walk(f)
    return /\.(ts|tsx)$/.test(n) && !/\.test\.tsx?$/.test(n) ? [f] : []
  })

describe('one reader of send_pending', () => {
  it('only desk.ts reads the field', () => {
    const readers = walk(join(__dirname)).filter((f) => /\.send_pending\b|\['send_pending'\]|\bsend_pending\s*[,}]/.test(codeAt(f)) && !f.endsWith('desk.ts'))
    expect(readers.map((f) => f.slice(__dirname.length + 1))).toEqual([])
  })
  it('the screens that show a state import sendPendingOf or the band from desk.ts', () => {
    expect(codeAt(join(__dirname, 'screens/Proposal.tsx'))).toMatch(/import \{[^}]*\bsendPendingOf\b[^}]*\} from '\.\.\/desk'/)
    expect(codeAt(join(__dirname, 'since-last.ts'))).toMatch(/sendPendingOf/)
    expect(codeAt(join(__dirname, 'useUnusual.ts'))).toMatch(/sendPendingOf/)
    // The ledger's row and its export word a state through the same function, never state.<state>.
    const ledger = codeAt(join(__dirname, 'screens/Ledger.tsx'))
    expect(ledger).toMatch(/stateKeyOf/)
    expect(ledger).not.toMatch(/t\('state\.' \+ p\.state\)/)
    // So does the Dashboard's movements table: a held send is never worded as its state's name.
    const dash = codeAt(join(__dirname, 'screens/Dashboard.tsx'))
    expect(dash).toMatch(/stateKeyOf/)
    expect(dash).not.toMatch(/`state\.\$\{m\.movement\.state\}`/)
    // The list and the proposal screen read the same word, with the clock rule in one function.
    expect(codeAt(join(__dirname, 'screens/Proposals.tsx'))).toMatch(/stateKeyOf/)
    const screenSrc = codeAt(join(__dirname, 'screens/Proposal.tsx'))
    expect(screenSrc).toMatch(/proposalStampKeyOf/)
    expect(screenSrc).not.toMatch(/'stamp\.' \+ p\.state/)
  })
  it('the web path never invents the field', () => {
    const net = { id: 'p', vault_id: 'v', kind: 'payment', state: 'ready', proposer: 'a', amount_zat: 1, to: 'u1x', approvals: [], refusals: [], created_at_unix: 1, expiry_unix: 0 } as unknown as Parameters<typeof mapNetProposal>[0]
    expect('send_pending' in mapNetProposal(net)).toBe(false)
  })
  it('the copy never says Sent for a payment that may only be on the network', () => {
    for (const d of [en, ptBR] as Record<string, string>[]) {
      for (const k of ['stamp.sendPending', 'desk.band.pending', 'proposal.sendPending', 'proposal.sendPendingUnreadable']) {
        expect(d[k], k).toBeTruthy()
      }
    }
    expect(en['stamp.sendPending']).toBe('May be on the network')
    expect(en['stamp.sendPending']).not.toBe(en['stamp.sent'])
  })
})
