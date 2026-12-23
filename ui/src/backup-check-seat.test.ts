import 'fake-indexeddb/auto'
import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { checkBackup, type BackupHere } from './backup-check'
import { loadWasmForTest } from './test-wasm'
vi.setConfig({ testTimeout: 30_000 })

// The seat check with the real wasm (#584 review): backup-check.test.ts stubs it for its stand-in
// shares, so this file shows that a check refuses a share from another seat, as the import does
// (share-import-check.test.ts), on the shared fixture: seat 3 of the published test vault.
beforeAll(loadWasmForTest)
const fixture = JSON.parse(readFileSync(new URL('../../scripts/fixtures/backup-check-v2.json', import.meta.url), 'utf8'))
const crossing = JSON.parse(readFileSync(new URL('../../orchestrator/tests/fixtures/creation-crossing.json', import.meta.url), 'utf8'))
const PASS: string = fixture.passphrase
const ID: string = fixture.expected.vaultId
const here: BackupHere = { vaultIds: async () => [ID], unlockedShare: () => undefined, readSecret: () => undefined }
const unhex = (h: string) => Uint8Array.from(h.match(/../g)!, (x) => parseInt(x, 16))
const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('')

/** The fixture with its share replaced, sealed again at the same count. */
async function withShare(share: object): Promise<string> {
  const f = fixture.file as { salt: string; iv: string; cipher: string; kdfIters: number }
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: unhex(f.salt), iterations: f.kdfIters, hash: 'SHA-256' },
    await crypto.subtle.importKey('raw', new TextEncoder().encode(PASS), 'PBKDF2', false, ['deriveKey']),
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const p = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unhex(f.iv) }, key, unhex(f.cipher))))
  p.share = hex(new TextEncoder().encode(JSON.stringify(share)))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(p))))
  return JSON.stringify({ ...fixture.file, iv: hex(iv), cipher: hex(cipher) })
}

describe('a backup check runs the real seat check', () => {
  it('the fixture passes it', async () => {
    expect(await checkBackup(JSON.stringify(fixture.file), PASS, ID, here)).toMatchObject({ opens: true, seat: 3, problems: [] })
  })

  it('another seat\'s key package under seat 3 is refused, as the import refuses it', async () => {
    const s1 = crossing.seats[0]
    const raw = await withShare({ kp: s1.kp, pubkeys: s1.pubkeys, seat: 3, n: 3, t: 2 })
    expect(await checkBackup(raw, PASS, ID, here)).toEqual({ opens: false, refusal: 'wrong-seat' })
  })
})
