import { describe, expect, it, vi } from 'vitest'
import { codeOf } from './source-scan'

// An outdated cached app still runs the pre-v0.12.0 creation flow. The coordinator will refuse a
// registration that does not name the creation protocol it was made with; this is the client half:
// every registration carries it, the number exists once, and a client the coordinator calls outdated
// says so instead of sitting on "Registering the vault...".
const sent: { url: string; body: unknown }[] = []
let healthBody: unknown = { status: 'ok' }
let registerAnswer: () => Response = () => new Response(JSON.stringify({ vault: { id: 'x', address: 'u1x', threshold: 2, total: 2 } }), { status: 200 })

const mem = new Map<string, string>()
if (typeof globalThis.localStorage === 'undefined' || !globalThis.localStorage?.setItem) {
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    clear: () => mem.clear(),
  })
}
localStorage.setItem('konclave.coord.mode', 'custom')
localStorage.setItem('konclave.coord.url', 'https://coordinator.invalid')
vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
  sent.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null })
  if (String(url).endsWith('/api/health')) return new Response(JSON.stringify(healthBody), { status: 200 })
  if (String(url).endsWith('/api/vault')) return registerAnswer()
  return new Response(JSON.stringify({ vault: { id: 'x', address: 'u1x' } }), { status: 200 })
})
const helper = await import('./helper')
const { CREATION_PROTOCOL, creationAllowed, creationVerdict, isUpdateRequired, resumable, protocolOfRecord, verifiedAddress } = await import('./creation-protocol')
const { DKG_VERSION } = await import('./dkg-ceremony')

describe('every registration names its creation protocol', () => {
  it('the number is 4, the one canonical room PIN, and the ceremony speaks the same one', () => {
    expect(CREATION_PROTOCOL).toBe(4)
    expect(DKG_VERSION).toBe(CREATION_PROTOCOL)
    expect(codeOf('./dkg-ceremony.ts')).toMatch(/export const DKG_VERSION = CREATION_PROTOCOL/)
    expect(codeOf('./net.ts')).toMatch(/`konclave-room-v\$\{CREATION_PROTOCOL\}\\u0000\$\{code\}\\u0000\$\{p\}`/)
  })
  it('registerVaultResult sends cp itself', async () => {
    sent.length = 0
    await helper.registerVaultResult('aa'.repeat(32), 'v', 2, 2, CREATION_PROTOCOL)
    const reg = sent.find((s) => s.url.endsWith('/api/vault'))
    expect(reg?.body).toMatchObject({ cp: CREATION_PROTOCOL })
    expect(reg?.body).not.toHaveProperty('cv')
  })
  it('the vault read names no protocol', async () => {
    sent.length = 0
    await helper.getVault('aa'.repeat(32))
    expect(sent[0]?.url).toMatch(/\/api\/vault\?vault=a+$/)
    // And a creation records it when it saves the vault.
    expect(codeOf('./screens/NetVault.tsx')).toMatch(/saveVault\(vaultId, \{[^}]*cp: CREATION_PROTOCOL[^}]*\}, savePass\)/)
  })
  // The single-caller pin moved to conclude-registration.test.ts, where the one caller now lives.
  it('registerVaultResult sends the protocol it is GIVEN, not the app\'s', async () => {
    sent.length = 0
    await helper.registerVaultResult('dd'.repeat(32), 'v', 2, 2, 1)
    expect(sent.find((s) => s.url.endsWith('/api/vault'))?.body).toMatchObject({ cp: 1 })
  })
})

describe('the protocol a vault was made with, from the device record', () => {
  it('the recorded one, or 2 for a record that keeps the confirmed quorum (v0.12.0 made those and spoke 2)', () => {
    expect(protocolOfRecord({ cp: 2 })).toBe(2)
    expect(protocolOfRecord({ threshold: 2, total: 3 })).toBe(2)
    // The old flow kept no quorum and no protocol: it reads as before, with none.
    expect(protocolOfRecord({})).toBeUndefined()
  })
  it('the vault read names no protocol', () => {
    expect(codeOf('./api.ts')).toMatch(/const v = await netGetVault\(id\)/)
  })
  it('an imported backup cannot claim a protocol this app does not know', () => {
    // Behaviour in storage.test.ts (refused as newer, refused as corrupt); here, that the import says so.
    expect(codeOf('./storage.ts')).toMatch(/if \(p\.cp > CREATION_PROTOCOL\) \{\s*throw storageError\('unsupported-version'/)
  })
})

describe('an outdated client says so, before it starts and if it is refused', () => {
  it('creation is allowed when the coordinator asks for no more than this client speaks, or says nothing', () => {
    expect(resumable({ cp: 3, threshold: 2, total: 2, abandoned: 'secretSplit' } as never)).toBe(false)
    expect(resumable({ cp: 3, threshold: 2, total: 2, pending: true, address: 'u1x' } as never)).toBe(true)
    expect(resumable({ cp: 3, threshold: 2, total: 2, address: 'u1x' } as never)).toBe(false)
    expect(resumable({ cp: 3, threshold: 2, total: 2, pending: true, receiversState: 'refused' } as never)).toBe(true)
    expect(resumable({ cp: 3, threshold: 2, total: 2, pending: true, receiversState: 'refused', address: 'u1x' } as never)).toBe(false)
    // Protocol 3 never starts on a coordinator that has not said it pins.
    expect(creationVerdict(3, null)).toBe('blocked')
    expect(creationVerdict(3, 0)).toBe('blocked')
    expect(creationVerdict(3, 2)).toBe('blocked')
    expect(creationVerdict(3, 2.5)).toBe('blocked')
    expect(creationVerdict(3, 3)).toBe('ok')
    expect(creationVerdict(3, 4)).toBe('update')
    // A later protocol starts only on a coordinator that announces at least its own number: an app of
    // protocol 4 must not create against a coordinator that only pins protocol 3.
    expect(creationVerdict(4, 3)).toBe('blocked')
    expect(creationVerdict(4, 4)).toBe('ok')
    expect(creationAllowed(3, 3)).toBe(true)
    expect(creationAllowed(3, 0)).toBe(false)
    expect(creationAllowed(3, null)).toBe(false)
  })
  it('a coordinator that does not answer health in time does not hold a creation up', () => {
    expect(codeOf('./helper.ts')).toMatch(/coordinatorClient\(\)[\s\S]{0,600}AbortSignal\.timeout\(\d+\)/)
  })
  it('the coordinator minimum is read from health as an integer, and anything else is no minimum', async () => {
    healthBody = { status: 'ok', client: { creation: 3 } }
    expect(await helper.coordinatorCreationMin()).toBe(3)
    healthBody = { status: 'ok' }
    expect(await helper.coordinatorCreationMin()).toBeNull()
    healthBody = { status: 'ok', client: { creation: '3' } }
    expect(await helper.coordinatorCreationMin()).toBeNull()
    healthBody = { status: 'ok', client: { creation: 2.5 } }
    expect(await helper.coordinatorCreationMin()).toBeNull()
  })
  it('the text for a vault that cannot be finished never leads to a deletion', async () => {
    const { en } = await import('./i18n/en')
    const { ptBR } = await import('./i18n/pt-BR')
    const says = (text: string, parts: string[]) => {
      const at = parts.map((p) => text.indexOf(p))
      expect(at).not.toContain(-1)
      expect([...at].sort((a, b) => a - b)).toEqual(at)
    }
    const EN = en['registration.creationClosed'] ?? ''
    const PT = ptBR['registration.creationClosed'] ?? ''
    says(EN, ['updating the app will not change that', 'Do not send funds', 'do not delete it', 'do not delete your backup', 'security@deegalabs.com', 'the first 8 characters of this vault\'s id, {id}, and nothing else from it', 'Never send your backup, your passphrase or the full link', 'ask the other members', 'If your group uses the coordinator we run', 'If someone else runs your coordinator, ask them'])
    says(PT, ['atualizar o app não muda isso', 'Não envie fundos', 'não o exclua', 'não apague o seu backup', 'security@deegalabs.com', 'os primeiros 8 caracteres do id deste cofre, {id}, e nada mais dele', 'Nunca envie o seu backup, a sua senha nem o link completo', 'pergunte aos outros membros', 'Se o seu grupo usa o coordenador que nós operamos', 'Se outra pessoa opera o seu coordenador, pergunte a ela'])
    expect(EN.match(/delete/g)).toHaveLength(2)
    expect(PT.match(/exclu|apag/g)).toHaveLength(2)
  })
  it('creation is closed only when health says so in as many words', async () => {
    healthBody = { status: 'ok', client: { creation: 5, creation_closed: true } }
    expect(await helper.coordinatorCreationClosed()).toBe(true)
    for (const client of [undefined, null, {}, { creation: 5 }, { creation_closed: false }, { creation_closed: 'true' }]) {
      healthBody = { status: 'ok', client }
      expect(await helper.coordinatorCreationClosed()).toBe(false)
    }
  })
  it('a refusal that asks for an update is told apart from any other failure', () => {
    expect(isUpdateRequired({ status: 409, updateRequired: true })).toBe(true)
    expect(isUpdateRequired({ status: 409 })).toBe(false)
    expect(isUpdateRequired(null)).toBe(false)
  })
  it('the registration failure keeps the update flag', async () => {
    registerAnswer = () => new Response(JSON.stringify({ error: 'update the app', update_required: true, min_creation: 3 }), { status: 409 })
    expect(await helper.registerVaultResult('bb'.repeat(32), 'v', 2, 2, 2)).toMatchObject({ failure: { status: 409, updateRequired: true } })
    // Only a real `true` asks for an update; anything else is an ordinary failure.
    registerAnswer = () => new Response(JSON.stringify({ error: 'no', update_required: 'yes' }), { status: 409 })
    expect(await helper.registerVaultResult('cc'.repeat(32), 'v', 2, 2, 2)).toMatchObject({ failure: { updateRequired: false } })
  })
  it('creating and joining ask before starting, and a refused registration says update instead of hanging', () => {
    const src = codeOf('./screens/NetVault.tsx')
    // Before anything starts: the member stays on the screen they were on, with the message and no
    // counters of a ceremony that never began, and can try again after updating.
    expect(src).toMatch(/startGuardRef\.current = true\s*try \{\s*const verdict = creationVerdict\(CREATION_PROTOCOL, await coordinatorCreationMin\(\)\)/)
    // The refusal itself is read where the registration happens (conclude-registration.ts), once.
    expect(codeOf('./conclude-registration.ts')).toMatch(/isUpdateRequired\(failure\)/)
  })
})

describe('resumable: a record by fact, in one place', () => {
  it('reads the record, with or without pending, and needs a coordinator', async () => {
    const { resumable } = await import('./creation-protocol')
    localStorage.setItem('konclave.coord.mode', 'custom')
    localStorage.setItem('konclave.coord.url', 'https://coordinator.invalid')
    // A v2 record still pending, no address.
    expect(resumable({ cp: 2, threshold: 2, total: 2, pending: true, address: '' })).toBe(true)
    // Finished from the card with no address (the old "yes" flipped it locally): still resumable.
    expect(resumable({ cp: 2, threshold: 2, total: 2, pending: false, address: '' })).toBe(true)
    expect(resumable({ threshold: 2, total: 2, address: '' })).toBe(true) // v0.12.0 shape
    // It has an address: nothing to finish.
    expect(resumable({ cp: 2, threshold: 2, total: 2, address: 'u1abc' })).toBe(false)
    // Old flow: never.
    expect(resumable({ pending: true, address: '' })).toBe(false)
    // No coordinator configured: nothing to register with.
    localStorage.setItem('konclave.coord.mode', 'local')
    expect(resumable({ cp: 2, threshold: 2, total: 2, pending: true, address: '' })).toBe(false)
    localStorage.setItem('konclave.coord.mode', 'custom')
  })
})

describe('verifiedAddress', () => {
  it('a protocol-3 vault shows an address only verified and finished; an older one its own', () => {
    expect(verifiedAddress({ cp: 3, address: 'a', receiversState: 'verified' } as never)).toBe('a')
    expect(verifiedAddress({ cp: 3, address: 'a', receiversState: 'verified', viewingFingerprint: 'C' } as never)).toBe('')
    expect(verifiedAddress({ cp: 3, address: 'a', receiversState: 'verified', viewingFingerprint: 'C', codeCompared: true } as never)).toBe('a')
    expect(verifiedAddress({ cp: 3, address: 'a', receiversState: 'refused' } as never)).toBe('')
    expect(verifiedAddress({ cp: 3, address: 'a' } as never)).toBe('')
    expect(verifiedAddress({ cp: 3, address: 'a', receiversState: 'verified', pending: true } as never)).toBe('')
    expect(verifiedAddress({ cp: 2, address: 'a' } as never)).toBe('a')
  })
})

