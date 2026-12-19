import { describe, expect, it } from 'vitest'
import type { BackupCheck } from './backup-check'
import { backupVerdict } from './backup-checked'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'

// Each condition of the verdict held by its own case (#584): a file good in every way but one.
const good: Extract<BackupCheck, { opens: true }> = {
  opens: true, version: 2, vaultId: 'v', thisVault: true, onThisDevice: true, seat: 3, threshold: 2, total: 3, members: 3,
  viewingKey: true, scanFloor: 3459814, readSecret: true, oldDerivation: false, share: 'same', problems: [],
}

describe('backupVerdict: one condition at a time (#584)', () => {
  it('a good file passes', () => expect(backupVerdict(good, true)).toBe('passed'))
  it('sealed at the old count: make a new one', () => expect(backupVerdict({ ...good, oldDerivation: true }, true)).toBe('make-new'))
  it('no scan floor: make a new one', () => expect(backupVerdict({ ...good, scanFloor: undefined }, true)).toBe('make-new'))
  it('no viewing key: make a new one', () => expect(backupVerdict({ ...good, viewingKey: false }, true)).toBe('make-new'))
  it('a problem: make a new one', () => expect(backupVerdict({ ...good, problems: ['roster-count'] }, true)).toBe('make-new'))
  it('no read secret for a Private vault: make a new one', () => expect(backupVerdict({ ...good, readSecret: false }, true)).toBe('make-new'))
})

describe('the verdict sentences say what was checked, and no more (#584)', () => {
  it('"make a new one" asks to check the new file before keeping it', () => {
    expect(en['bcheck.makeNew']).toContain('check it here')
    expect(ptBR['bcheck.makeNew']).toContain('confira-a aqui')
  })
  it('"passed" names what the check proved', () => {
    expect(en['bcheck.good']).toContain('holds the same share as this device')
    expect(ptBR['bcheck.good']).toContain('guarda o mesmo pedaço da chave que este aparelho')
  })
})

describe('the docs send a member to the check in Settings first, the script second (#584)', () => {
  it('first-day and recovery name the check before open-export, in both languages', async () => {
    const { SECTIONS } = await import('./docs/content')
    const text = (id: string, lang: 'en' | 'pt-BR') => SECTIONS.find((s) => s.id === id)!.blocks
      .map((b) => ('t' in b ? (typeof b.t === 'string' ? b.t : b.t[lang]) : '')).join('\n')
    for (const id of ['first-day', 'recovery']) {
      for (const [lang, title] of [['en', en['bcheck.title']], ['pt-BR', ptBR['bcheck.title']]] as const) {
        const s = text(id, lang)
        expect(s.indexOf(title!), `${id} ${lang} names the check`).toBeGreaterThanOrEqual(0)
        expect(s.indexOf(title!), `${id} ${lang}: the check before the script`).toBeLessThan(s.indexOf('open-export'))
      }
    }
  })
})
