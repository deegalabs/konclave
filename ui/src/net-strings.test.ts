import { describe, expect, it } from 'vitest'
import { codeOf } from './source-scan'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'

// #318: /net's words move from inline pt/en pairs (`pe(pt, en)`) into the dictionary, in slices, so
// the parity test sees them and a copy fix lands once. This is a ratchet: the count only goes down,
// and the last slice removes `pe` altogether.
describe('/net reads its words from the dictionary (#318)', () => {
  it('has no more inline pt/en pairs than the slices so far have left', () => {
    const calls = codeOf('screens/NetVault.tsx').match(/(?<![A-Za-z0-9_.])pe\(/g) ?? []
    expect(calls.length).toBeLessThanOrEqual(9)
  })
  // Slice 4: the invite card, the code check, the stop panel and the two sentences the creation
  // screens share (the save wait and the no-margin warning) read the dictionary, not a `pe` prop.
  it('the invite, the code check, the stop panel and the creation rule have no inline pairs', () => {
    for (const f of ['screens/CeremonyParts.tsx', 'create-rule.ts']) {
      const src = codeOf(f)
      expect(src.match(/(?<![A-Za-z0-9_.])pe\(/g) ?? [], f).toEqual([])
      expect(src, f).not.toMatch(/\bPe\b/)
    }
  })
  it('their words are in both languages', () => {
    const keys = Object.keys(en).filter((k) => /^net\.(invite|check|stop|wait|rule)\./.test(k))
    expect(keys.length).toBeGreaterThanOrEqual(40)
    for (const k of keys) expect(ptBR[k], k).toBeTruthy()
    expect(en['net.check.title']).toBe('Compare the check code with each other')
    expect(ptBR['net.check.title']).toBe('Comparem o código de conferência uns com os outros')
  })
  it('the joining, creating and restored-vault words are in both languages', () => {
    for (const k of Object.keys(en).filter((k) => /^net\.(join|create|restore|leave|gather|dkg|backup|save|done)\./.test(k) || k === 'net.yourNameLabel')) {
      expect(ptBR[k], k).toBeTruthy()
    }
    expect(en['net.join.joinWithAnInvite']).toBe('Join with an invite')
    expect(ptBR['net.join.joinWithAnInvite']).toBe('Entrar com um convite')
  })
})
