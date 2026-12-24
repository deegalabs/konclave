import { describe, expect, it } from 'vitest'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'

/* Seven sentences promised more than the code does, on the landing pages, in Settings, on the
 * signing panel and on the in-browser signing demo (/signer). A member's key share does leave the
 * device: sealed under the passphrase, inside the backup the member exports (#214). And the relay does not see only public material: a signing
 * request is sealed to the vault's devices only once every seat has registered its device key, and
 * until then it crosses the relay unsealed, for a send a seat signed (`request_recipients` in
 * orchestrator/src/helper.rs, #63). The sentences now say what the code does. */

// Three of the seven (`landing.env`, `landing.finalDesc`, `settings.relayHint`) were text no screen
// showed any more, and went with the dead keys in #319.
const KEYS = ['lv.trust1', 'lv.getSub', 'signing.reassure', 'signer.lead'] as const
const OVERCLAIM = /never leaves|only public material|\bblind\b|nunca sai|só vê material|\bcego\b/i

describe('the sentences promise only what the code does', () => {
  for (const k of KEYS) {
    it(`${k} no longer says the share never leaves the device, or that the relay sees only public material`, () => {
      expect(en[k], k).toBeTruthy()
      expect(ptBR[k], k).toBeTruthy()
      expect(en[k]).not.toMatch(OVERCLAIM)
      expect(ptBR[k]).not.toMatch(OVERCLAIM)
    })
  }
})
