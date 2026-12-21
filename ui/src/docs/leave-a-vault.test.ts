import { describe, expect, it } from 'vitest'
import { LEAVE_A_VAULT, LEAVE_A_VAULT_PUBLISHED, SECTIONS } from './content'
import { en } from '../i18n/en'
import { ptBR } from '../i18n/pt-BR'

const text = (l: 'en' | 'pt-BR') => JSON.stringify([LEAVE_A_VAULT.lead[l], ...LEAVE_A_VAULT.blocks.flatMap((b) => (b.k === 'ul' ? b.items.map((i) => i[l]) : 't' in b && typeof b.t === 'object' ? [b.t[l]] : []))])

describe('the guide to leaving a vault', () => {
  it('is held from the help until it is published, and joins it after Security', () => {
    const ids = SECTIONS.map((s) => s.id)
    if (LEAVE_A_VAULT_PUBLISHED) expect(ids.indexOf('leave-a-vault')).toBe(ids.indexOf('security') + 1)
    else expect(ids).not.toContain('leave-a-vault')
  })

  it('names the buttons as the screens label them', () => {
    expect(en['dashboard.proposePayment']).toBe('Propose payment')
    expect(ptBR['dashboard.proposePayment']).toBe('Propor pagamento')
    expect(en['payment.max']).toMatch(/^Max\b/)
    expect(ptBR['payment.max']).toMatch(/^Máx\b/)
    expect(en['proposal.refuse']).toBe('Refuse')
    expect(ptBR['proposal.refuse']).toBe('Recusar')
    expect(text('en')).toMatch(/In Propose payment, paste the address and tap Max/)
    expect(text('pt-BR')).toMatch(/Em Propor pagamento, cole o endereço e toque em Máx/)
    expect(text('en')).toMatch(/Refuse the ones/)
    expect(text('pt-BR')).toMatch(/Recuse as que/)
  })

  it('reads the gap from the refusal a member actually sees', () => {
    // step 3 tells the member to lower the amount by "Y minus X" from a refusal that names both figures
    expect(en['error.insufficientExact']).toMatch(/The vault holds \{have\} ZEC and this payment needs \{need\} ZEC/)
    expect(text('en')).toMatch(/saying the vault holds X and the payment needs Y, lower the amount by Y minus X/)
    expect(text('pt-BR')).toMatch(/o cofre tem X e o pagamento precisa de Y, diminua o valor em Y menos X/)
  })

  it('never sends a member back round a loop for a remainder that cannot leave', () => {
    // A vault on the lower fee keeps 4,000 per note, which no send can move (the check is at the old fee).
    for (const l of ['en', 'pt-BR'] as const) expect(text(l)).not.toMatch(/repeat from step|repita a partir do passo/)
    expect(text('en')).toMatch(/remainder of 4,000 zatoshis per note spent, and at least 8,000/)
    expect(text('pt-BR')).toMatch(/resto de 4,000 zatoshis por nota gasta, e pelo menos 8,000/)
  })

  it('sends the funds to an ordinary wallet, never another vault, and through the quorum', () => {
    for (const l of ['en', 'pt-BR'] as const) {
      expect(text(l)).not.toMatch(/FROST|DKG|ZIP|nonce/)
    }
    expect(text('en')).toMatch(/ordinary single-signature shielded wallet/)
    expect(text('en')).toMatch(/Moving them to another Konclave vault does not help/)
    expect(text('en')).toMatch(/approve up to the quorum/)
    expect(text('en')).toMatch(/with the usual confirmation/)
  })
})
