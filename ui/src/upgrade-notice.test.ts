import { describe, expect, it } from 'vitest'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { UPGRADE_NOTICE_AFTER, UPGRADE_NOTICE_BEFORE, upgradeNotice } from './upgrade-notice'

// The rule for when a notice of a network upgrade applies, driven by what the app already reads (the
// chain tip in the balance answer) and by the upgrade height WASM carries from the epoch table, so
// there is no height typed here: the same number the device and the coordinator use. No screen shows
// it since NU7 (2026-11-07); the rule stays for the next upgrade.
const A = 3_543_405

describe('the upgrade notice', () => {
  it('shows nothing far from the upgrade, or when the tip is unknown', () => {
    expect(upgradeNotice(undefined, A)).toBeNull()
    expect(upgradeNotice(A - UPGRADE_NOTICE_BEFORE - 1, A)).toBeNull()
    expect(upgradeNotice(A + UPGRADE_NOTICE_AFTER, A)).toBeNull()
    expect(upgradeNotice(A + 50_000, A)).toBeNull()
  })

  it('tells of the upgrade from 300 blocks before it, and of what follows until 2,000 blocks after', () => {
    expect(UPGRADE_NOTICE_BEFORE).toBe(300)
    expect(UPGRADE_NOTICE_AFTER).toBe(2_000)
    expect(upgradeNotice(A - 300, A)).toBe('before')
    expect(upgradeNotice(A - 1, A)).toBe('before')
    expect(upgradeNotice(A, A)).toBe('after')
    expect(upgradeNotice(A + 1_999, A)).toBe('after')
  })

  it('does nothing without an upgrade height (WASM not ready, or no upgrade ahead)', () => {
    expect(upgradeNotice(A - 10, undefined)).toBeNull()
    expect(upgradeNotice(A - 10, 0)).toBeNull()
  })
})

describe('the errors a member reads around the upgrade', () => {
  it('say the same in both languages, and neither promises a send the coordinator may not deliver', () => {
    for (const d of [en, ptBR]) {
      expect(d['error.upgradeHold']).toBeTruthy()
      expect(d['error.coordinatorNotUpdated']).toBeTruthy()
    }
    // H2: the pause, the approval that stands, no promise of a time.
    expect(en['error.upgradeHold']).toMatch(/paused until just before the upgrade block/)
    expect(en['error.upgradeHold']).not.toMatch(/can be sent once the upgrade block is mined/)
    expect(ptBR['error.upgradeHold']).toMatch(/em pausa até pouco antes do bloco da atualização/)
    // N2: the approvals last as long as the proposal does.
    expect(en['error.coordinatorNotUpdated']).toMatch(/72 hours/)
    expect(ptBR['error.coordinatorNotUpdated']).toMatch(/72 horas/)
  })

  it('do not say a crossing was not built: it is refused after the build, before anyone signs', () => {
    expect(en['error.upgradeHoldCrossing']).not.toMatch(/nothing was built/)
    expect(ptBR['error.upgradeHoldCrossing']).not.toMatch(/nada foi montado/)
    expect(en['error.upgradeHoldCrossing']).toMatch(/nothing was signed or sent/)
    expect(ptBR['error.upgradeHoldCrossing']).toMatch(/nada foi assinado nem enviado/)
  })

  it('end the pause where it ends, and tie the not-updated refusal to the coordinator', () => {
    // The pause (hold) ends one block before the upgrade block: from there a coordinator that knows the
    // upgrade builds again, and one that does not answers not_updated, whose text names the coordinator.
    // Neither promises that the app will ask by itself: the member sends again from the proposal.
    expect(en['error.upgradeHold']).not.toMatch(/after the upgrade/)
    expect(ptBR['error.upgradeHold']).not.toMatch(/depois da atualização/)
    expect(en['error.upgradeHold']).not.toMatch(/coordinator/)
    expect(ptBR['error.upgradeHold']).not.toMatch(/coordenador/)
    expect(en['error.upgradeHold']).toMatch(/send the payment again from the proposal when the pause ends/)
    expect(ptBR['error.upgradeHold']).toMatch(/envie o pagamento de novo pela proposta quando a pausa terminar/)
    expect(en['error.coordinatorNotUpdated']).toMatch(/send the payment again from the proposal once the coordinator is updated/)
    expect(ptBR['error.coordinatorNotUpdated']).toMatch(/envie o pagamento de novo pela proposta quando o coordenador estiver atualizado/)
    for (const d of [en, ptBR]) {
      expect(d['error.upgradeHold']).not.toMatch(/will be asked|vai precisar/)
      expect(d['error.coordinatorNotUpdated']).not.toMatch(/will be asked|vai precisar/)
    }
  })
})
