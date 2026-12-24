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
    for (const k of ['error.insufficientReserve', 'error.insufficientExact']) {
      expect(en[k]).toMatch(/The vault can spend \{have\} ZEC,? and this payment needs \{need\} ZEC/)
      expect(ptBR[k]).toMatch(/O cofre pode gastar \{have\} ZEC,? e este pagamento (exige uma reserva|precisa) de \{need\} ZEC/)
    }
    expect(text('en')).toMatch(/saying the vault can spend X and the payment needs Y, lower the amount by Y minus X/)
    expect(text('pt-BR')).toMatch(/o cofre pode gastar X e o pagamento exige uma reserva de Y, diminua o valor em Y menos X/)
  })

  it('never sends a member back round a loop for a remainder that cannot leave', () => {
    // A send built at the lower fee keeps the fee difference, 4,000 x max(n, 2) for n notes spent:
    // 8,000 / 8,000 / 20,000 for one, two and five notes, the numbers konclave-signer's
    // exit_on_the_lower_fee_keeps_the_fee_difference_as_change pins on the builder. A later send from
    // that one note is checked at 10,000 and built at 2,000, so it leaves 8,000 again: those stay.
    for (const l of ['en', 'pt-BR'] as const) expect(text(l)).not.toMatch(/repeat from step|repita a partir do passo/)
    expect(text('en')).toMatch(/stays in the vault as a remainder: 8,000 zatoshis \(0\.00008 ZEC\) when the send spends one or two notes, and 4,000 more for each note after that, so 20,000 \(0\.0002 ZEC\) for five/)
    expect(text('pt-BR')).toMatch(/fica no cofre como resto: 8,000 zatoshis \(0\.00008 ZEC\) quando o envio gasta uma ou duas notas, e 4,000 a mais para cada nota além disso, ou seja 20,000 \(0\.0002 ZEC\) para cinco/)
    expect(text('en')).toMatch(/so 8,000 zatoshis of that remainder cannot be moved out afterwards\. A larger remainder can be sent out with a second payment, down to those 8,000\./)
    expect(text('pt-BR')).toMatch(/então 8,000 zatoshis desse resto não podem ser retirados depois\. Um resto maior pode sair num segundo pagamento, até sobrarem esses 8,000\./)
    // the limit says what replaces it and that it is not built
    expect(text('en')).toMatch(/An action that moves everything out is planned and not built yet \(#1355\)/)
    expect(text('pt-BR')).toMatch(/Uma ação que tira tudo do cofre está planejada e ainda não existe \(#1355\)/)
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
