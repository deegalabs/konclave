import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'

// The seat record's values are public, so the danger is someone handing the operators the WRONG
// values. The screen and procedure F must both say a pasted message does not show who gave them.
const doc = readFileSync(new URL('../../docs/RECOVERY.md', import.meta.url), 'utf8')
const f = doc.slice(doc.indexOf('### F.'), doc.indexOf('### G.'))
const step = (body: string, n: number) => {
  const m = body.match(new RegExp(`\\n${n}\\. ([\\s\\S]*?)(?=\\n\\d+\\. |\\n#|$)`))
  return m ? m[1] : ''
}

describe('handing over the seat record', () => {
  it('the screen says a pasted message is not proof and that no passphrase is ever needed', () => {
    expect(en['seatRecord.note']).toMatch(/pasted message alone is not proof/)
    expect(en['seatRecord.note']).toMatch(/never need your passphrase/)
    expect(ptBR['seatRecord.note']).toMatch(/mensagem colada sozinha não prova/)
    expect(ptBR['seatRecord.note']).toMatch(/nunca precisa/)
  })
  it('procedure F step 3 holds the founders to values the member themselves gave', () => {
    const s3 = step(f, 3)
    expect(s3).toMatch(/message/)
    expect(s3).toMatch(/stop/)
  })
  it('the variant does not forbid the only way the values can arrive', () => {
    const v = f.slice(f.indexOf('Do not go past this step'))
    expect(v.slice(0, 700)).not.toMatch(/cannot be told apart/)
    expect(v.slice(0, 700)).toMatch(/pasted message/)
  })
})
