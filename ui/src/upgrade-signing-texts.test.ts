import { describe, expect, it } from 'vitest'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'

// A refusal that a network upgrade is behind ends the send as `not-sent`, and `not-sent` withdraws the
// signatures (`applyPlan` calls `unarmActive`): the vote on the proposal stays, but each member has to
// give their signature again. "Your approval stands" said only half of that, so a member read it as
// "nothing to do". The strings that say it about signing keep the two halves together, in both languages.
// (The busy answer is different: there the signatures DO stand, and its own texts say so.)
const KEYS = ['error.upgradeHold', 'error.coordinatorNotUpdated', 'error.needsNewSignature'] as const
// What each refusal promises after the vote, checked per key so one key's wording cannot pass for
// another's: the two pause refusals tell the member to send again from the proposal; needsNewSignature
// says the signature is asked again. Read only the part after the vote, so a word in the first sentence
// (the fact) cannot stand in for the promise.
const AGAIN_EN: Record<(typeof KEYS)[number], RegExp> = {
  'error.upgradeHold': /\bsend\b.*\bagain\b/i,
  'error.coordinatorNotUpdated': /\bsend\b.*\bagain\b/i,
  'error.needsNewSignature': /\bsign\b.*\bagain\b/i,
}
const AGAIN_PT: Record<(typeof KEYS)[number], RegExp> = {
  'error.upgradeHold': /\benvie\b.* de novo/i,
  'error.coordinatorNotUpdated': /\benvie\b.* de novo/i,
  'error.needsNewSignature': /\bassin\w* de novo/i,
}
const afterVote = (s: string, word: RegExp) => s.slice(s.search(word))

describe('the upgrade refusals say the vote stands and what the member does again', () => {
  it.each(KEYS)('%s, in English', (k) => {
    const s = en[k] ?? ''
    expect(s, `${k} lost its English text`).toBeTruthy()
    expect(s, `${k} still says only that the approval stands`).not.toMatch(/approvals? (stands?|stay valid)/i)
    expect(s, `${k} must say the vote stands`).toMatch(/\bvote\b/i)
    expect(afterVote(s, /\bvote\b/i), `${k} must say what happens again`).toMatch(AGAIN_EN[k])
  })

  it.each(KEYS)('%s, in Portuguese', (k) => {
    const s = ptBR[k] ?? ''
    expect(s, `${k} lost its Portuguese text`).toBeTruthy()
    expect(s, `${k} still says only that the approval stands`).not.toMatch(/aprova[çc][ãa]o (continua|valem)|aprova[çc][õo]es (continuam|valem)/i)
    expect(s, `${k} must say the vote stands`).toMatch(/\bvoto\b/i)
    expect(afterVote(s, /\bvoto\b/i), `${k} must say what happens again`).toMatch(AGAIN_PT[k])
  })

  // The founder's sentence (approved 2026-12-16): the pause ends one block before the upgrade block, and
  // what the member does then is send again from the proposal, which takes a quorum signing again.
  it('the hold text is the founder\'s sentence', () => {
    expect(en['error.upgradeHold']).toBe('The network is about to upgrade, so payments are paused until just before the upgrade block. Nothing was built. Your vote stands; send the payment again from the proposal when the pause ends.')
    expect(ptBR['error.upgradeHold']).toBe('A rede vai ser atualizada em breve, e os pagamentos ficam em pausa até pouco antes do bloco da atualização. Nada foi montado. Seu voto continua valendo; envie o pagamento de novo pela proposta quando a pausa terminar.')
  })
})
