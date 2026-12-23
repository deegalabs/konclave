// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { ToastProvider } from './toast'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { SECTIONS } from './docs/content'
import { codeOf } from './source-scan'
import { creationClosed } from './create-rule'

// New vaults are closed. The rule is one function (create-rule.ts); this file runs it as shipped, with
// no mock of it. What stays open for the vaults that exist is tested here too.
vi.setConfig({ testTimeout: 30_000 })
const h = vi.hoisted(() => ({
  list: vi.fn(async (): Promise<unknown[]> => []),
  createVaultDkg: vi.fn(async () => ({ ok: false, error: 'x' })),
  creationMin: vi.fn(async () => 4),
}))
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./helper', async (orig) => ({ ...(await orig<typeof import('./helper')>()), helperConfigured: () => true, coordinatorCreationMin: h.creationMin }))
vi.mock('./api', async (orig) => ({ ...(await orig<typeof import('./api')>()), health: async () => false, getVaults: async () => [], createVaultDkg: h.createVaultDkg }))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: h.list, readVaults: h.list }))
const { default: Vaults } = await import('./screens/Vaults')
const { default: NetVault } = await import('./screens/NetVault')
const { default: Ceremony } = await import('./screens/Ceremony')
const { default: Intro } = await import('./screens/Intro')

const GK = 'ab'.repeat(32)
const rec = (over: object) => ({ id: GK, name: 'Fund', governance: 'quorum', myName: 'A', creatorName: 'A', groupKey: GK, address: '', roster: ['A', 'B'], createdAt: 1, threshold: 2, total: 2, cp: 4, ...over })
const INVITE = '0123456789ABCDEFGHJKMNPQRS'
const show = (ui: React.ReactNode, at = '/') => render(<MemoryRouter initialEntries={[at]}><I18nProvider><ToastProvider>{ui}</ToastProvider></I18nProvider></MemoryRouter>)
const title = () => en['creation.closed.title']!
const noForm = () => {
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.queryByRole('button', { name: /generate invite|join the vault|join with the code|continue|create vault now|invite the people/i })).toBeNull()
}

beforeEach(() => { h.list.mockResolvedValue([]); window.location.hash = '' })
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('new vaults are closed on every screen', () => {
  it('the rule says closed, with nothing that reopens it', () => {
    expect(creationClosed()).toBe(true)
    expect(creationClosed.length).toBe(0)
    expect(codeOf('create-rule.ts')).not.toMatch(/import\.meta|localStorage|process\.env/)
  })

  it('the vault list offers neither creating nor joining, says why, and keeps the import door', async () => {
    show(<Vaults />)
    expect(screen.getByRole('heading', { name: title() })).toBeTruthy()
    expect(screen.getByText(en['creation.closed.existing']!)).toBeTruthy()
    expect(screen.queryByText(en['vaults.doorCreate']!)).toBeNull()
    expect(screen.queryByText(en['vaults.doorJoin']!)).toBeNull()
    expect(document.body.textContent).not.toMatch(/create a new one|creating the first one/i)
    expect(await screen.findByText(en['vaults.emptyClosed']!)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: new RegExp(en['vaults.doorImport']!) }))
    expect(await screen.findByRole('dialog')).toBeTruthy()
  })

  it('an invite link opens the closed state, says nothing was created, and leaves the address bar', async () => {
    window.location.hash = `#/vaults?join=${INVITE}`
    show(<Vaults />, `/vaults?join=${INVITE}`)
    const dialog = await screen.findByRole('dialog', { name: title() })
    expect(dialog.textContent).toContain(en['creation.closed.invited']!)
    noForm()
    await waitFor(() => expect(window.location.hash).not.toContain('join='))
    fireEvent.click(screen.getByRole('button', { name: en['creation.closed.close']! }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('an invite is read out as the dialog opens, and focus goes to the page when it closes', async () => {
    window.location.hash = `#/vaults?join=${INVITE}`
    show(<Vaults />, `/vaults?join=${INVITE}`)
    const dialog = await screen.findByRole('dialog', { name: title() })
    expect(document.activeElement).toBe(dialog)
    const said = (dialog.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '')
    expect(said.join(' ')).toContain(en['creation.closed.invited']!)
    expect(said.join(' ')).toContain(location.host)
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement?.id).toBe('vaults-shell'))
  })

  it('the dialog shows it for a creation too, without the words for someone invited', () => {
    show(<NetVault embedded />)
    expect(screen.getByRole('heading', { name: title() })).toBeTruthy()
    expect(screen.queryByText(en['creation.closed.invited']!)).toBeNull()
    noForm()
  })

  it('/net shows it, and still lists the saved vaults to restore', async () => {
    h.list.mockResolvedValue([rec({})])
    show(<NetVault />)
    expect(screen.getByRole('heading', { name: title() })).toBeTruthy()
    noForm()
    expect(await screen.findByRole('button', { name: en['net.persist.unlockBtn']! })).toBeTruthy()
  })

  it('/create shows it and never asks the local bridge for a vault', () => {
    show(<Ceremony />)
    expect(screen.getByRole('heading', { name: title() })).toBeTruthy()
    noForm()
    expect(h.createVaultDkg).not.toHaveBeenCalled()
  })

  it('the home page does not offer to create one', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
    show(<Intro />)
    expect(screen.queryByText(en['lv.create']!)).toBeNull()
    expect(screen.getByRole('link', { name: en['landing.ctaVaults']! }).getAttribute('href')).toContain('/vaults')
  })
})

describe('what stays open', () => {
  it('a vault whose keys exist can still finish its registration, and an existing one can be entered', async () => {
    h.list.mockResolvedValue([rec({ pending: true })])
    show(<Vaults />)
    expect(await screen.findByText(en['vaults.pendingConfirm']!)).toBeTruthy()
    cleanup()
    h.list.mockResolvedValue([rec({ address: 'u1aaa', receiversState: 'verified', codeCompared: true, viewingFingerprint: 'CODEX' })])
    show(<Vaults />)
    expect(await screen.findByRole('button', { name: new RegExp(en['vaults.enter']!) })).toBeTruthy()
  })

  it('nothing but the screens that start a vault reads the rule', () => {
    const files: string[] = []
    const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (/\.tsx?$/.test(f) && !/\.test\./.test(f)) files.push(p) } }
    walk('src')
    const users = files.filter((f) => /creationClosed\(/.test(readFileSync(f, 'utf8'))).map((f) => f.replace(/^src\//, '')).sort()
    expect(users).toEqual(['create-rule.ts', 'screens/Ceremony.tsx', 'screens/Intro.tsx', 'screens/NetVault.tsx', 'screens/Vaults.tsx'])
    // The two calls that make a vault each live in one place, behind the rule.
    const callers = (re: RegExp) => files.filter((f) => re.test(readFileSync(f, 'utf8'))).map((f) => f.replace(/^src\//, ''))
    expect(callers(/new DkgCeremony\(/)).toEqual(['screens/NetVault.tsx'])
    expect(callers(/await createVaultDkg\(/)).toEqual(['screens/Ceremony.tsx'])
  })
})

describe('the words', () => {
  const keys = ['title', 'body', 'existing', 'invited', 'close', 'why'].map((k) => `creation.closed.${k}`)
  it('exist in both languages, name nobody, and promise no next kind and no date', () => {
    for (const d of [en, ptBR]) for (const k of keys) {
      expect(d[k], k).toBeTruthy()
      expect(d[k]!).not.toMatch(/foundation|no longer|deixou de|for now|por enquanto|soon|em breve|—/i)
    }
    expect(en['creation.closed.body']).toMatch(/^Konclave is not creating new vaults of this kind\./)
    expect(ptBR['creation.closed.body']).toMatch(/^O Konclave não está criando novos cofres deste tipo\./)
  })

  it('the words about existing vaults promise no payment from an Open one', () => {
    expect(en['creation.closed.existing']).toMatch(/marked Open is the exception: this version of the app cannot sign a payment from it\./)
    expect(ptBR['creation.closed.existing']).toMatch(/marcado Aberto é a exceção: esta versão do app não consegue assinar um pagamento dele\./)
  })

  it('no message sends a member to make a new vault', () => {
    for (const k of ['vaults.pendingConfirmAsk', 'registration.old', 'registration.updateOlder', 'registration.secretSplit', 'registration.readKeyNeedsProof', 'vaults.resumeOldFlow', 'net.err.registrationMismatch', 'vaults.unreadHolds']) {
      expect(en[k], k).not.toMatch(/new vault|new one|new invite|create/i)
      expect(ptBR[k], k).not.toMatch(/cofre novo|novo cofre|um novo|novo convite|\bcri(e|em)\b/i)
    }
  })

  it('the help says new vaults are closed and does not send anyone to create one', () => {
    const text = (l: 'en' | 'pt-BR') => JSON.stringify(SECTIONS, (k, v) => (k === (l === 'en' ? 'pt-BR' : 'en') ? undefined : v))
    expect(text('en')).toContain('Creating new vaults is closed')
    expect(text('pt-BR')).toContain('A criação de cofres está fechada')
    expect(text('en')).not.toMatch(/\[create a vault\]|create a vault with other people|create a real vault|create a new vault with the|create and sign with|a new vault asks for|the create, join/i)
    expect(text('pt-BR')).not.toMatch(/\[crie um cofre\]|crie um cofre com outras pessoas|crie um cofre de verdade|criem um cofre novo|criar e assinar com|um cofre novo pede|telas de criar/i)
  })
})
