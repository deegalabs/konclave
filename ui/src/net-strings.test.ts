import { describe, expect, it } from 'vitest'
import { codeOf } from './source-scan'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'

// #318: /net's words move from inline pt/en pairs (`pe(pt, en)`) into the dictionary, in slices, so
// the parity test sees them and a copy fix lands once. This is a ratchet: the count only goes down,
// and the last slice removes `pe` altogether.
describe('/net reads its words from the dictionary (#318)', () => {
  // Slice 5, the last: no screen picks a language by hand. NetVault's `pe`, the signer demo's `L` and
  // the PIN messages' pt/en pairs in net.ts are gone, so the ratchet ends at none.
  it('NetVault and the signer demo choose no language by hand', () => {
    for (const f of ['screens/NetVault.tsx', 'screens/WasmSigner.tsx']) {
      const src = codeOf(f)
      expect(src.match(/(?<![A-Za-z0-9_.])(pe|L)\(/g) ?? [], f).toEqual([])
      expect(src, f).not.toMatch(/locale === 'pt-BR'/)
    }
  })
  it('the PIN messages are dictionary keys, not pt/en pairs', () => {
    expect(codeOf('net.ts')).not.toMatch(/\bpt:\s*'/)
    for (const k of ['net.pin.check', 'net.pin.digits', 'net.pin.own13', 'net.pin.error', 'net.pin.copyApart', 'net.pin.new', 'net.pin.newSaid']) {
      expect(en[k], k).toBeTruthy()
      expect(ptBR[k], k).toBeTruthy()
    }
    expect(en['net.pin.check']).toBe('Check the PIN: a digit looks wrong.')
    expect(ptBR['net.pin.check']).toBe('Confira o PIN: um dígito parece errado.')
  })
  it('the signer demo words are in both languages', () => {
    const keys = Object.keys(en).filter((k) => k.startsWith('signer.real.'))
    expect(keys.length).toBeGreaterThanOrEqual(11)
    for (const k of keys) expect(ptBR[k], k).toBeTruthy()
    expect(en['signer.real.pays']).toBe('Pays')
    expect(ptBR['signer.real.pays']).toBe('Paga')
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
