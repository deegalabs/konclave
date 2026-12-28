import { readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { blockchairTxUrl, explorerTxUrl } from './format'
import { codeOf } from './source-scan'

// #1201: the explorer's address was written by hand in five screens beside the helper, so a change
// of explorer had six places to change together and a missed one left a dead link on a screen a
// member checks a payment from. Every link now builds its address in format.ts, and this scan keeps
// it there: no explorer address in the app's code anywhere else (comments and tests excluded).

const EXPLORER = /zcashexplorer\.app|blockchair\.com/

function sources(dir: string, rel = '.'): string[] {
  return readdirSync(new URL(`${dir}/`, import.meta.url), { withFileTypes: true }).flatMap((e) => {
    const path = `${rel}/${e.name}`
    if (e.isDirectory()) return sources(`${dir}/${e.name}`, path)
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts') ? [path] : []
  })
}

describe('one place writes the block explorer address (#1201)', () => {
  it('the helpers give the addresses the screens linked to', () => {
    expect(explorerTxUrl('ab12')).toBe('https://mainnet.zcashexplorer.app/transactions/ab12')
    expect(blockchairTxUrl('ab12')).toBe('https://blockchair.com/zcash/transaction/ab12')
  })

  it('no file but format.ts writes an explorer address', () => {
    const all = sources('.')
    expect(all.length).toBeGreaterThan(50)
    const writers = all.filter((f) => f !== './format.ts' && EXPLORER.test(codeOf(f)))
    expect(writers).toEqual([])
  })

  it('the five screens link through the helper', () => {
    for (const f of ['./screens/Proposal.tsx', './screens/SigningPanel.tsx', './screens/Ceremonies.tsx', './screens/Receive.tsx', './screens/Proof.tsx']) {
      expect(codeOf(f), f).toMatch(/\bexplorerTxUrl\(/)
    }
    expect(codeOf('./screens/Proof.tsx')).toMatch(/\bblockchairTxUrl\(/)
  })
})
