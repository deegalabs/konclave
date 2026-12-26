// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { codeOf } from './source-scan'
import { TestAmountsNotice, TEST_AMOUNTS_WHY, isTestnetVault, vaultNetwork } from './TestAmounts'
import { SECTIONS } from './docs/content'

vi.setConfig({ testTimeout: 30_000 })
// New vaults are closed in this build (creation-closed.dom.test.tsx). These tests stand below that rule:
// they check the creation screens the app still carries.
vi.mock('./create-rule', async (orig) => ({ ...(await orig<typeof import('./create-rule')>()), creationClosed: () => false }))
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
const createVaultDkg = vi.fn(async () => ({ ok: false, error: 'x' }))
// the notice asks which mode the app runs in: the web (records on this device) or the local bridge
const mode = { net: false }
vi.mock('./api', async (orig) => ({ ...(await orig<typeof import('./api')>()), get IS_NET() { return mode.net }, createVaultDkg: (...a: unknown[]) => createVaultDkg(...(a as [])) }))

vi.mock('./storage', async (orig) => { const m = await orig<typeof import('./storage')>(); return { ...m, readVaults: vi.fn(m.readVaults) } })

const { default: NetVault } = await import('./screens/NetVault')
const { default: Ceremony } = await import('./screens/Ceremony')

afterEach(() => cleanup())

const wrap = (ui: React.ReactNode) => render(<MemoryRouter><I18nProvider>{ui}</I18nProvider></MemoryRouter>)
const box = () => screen.getByRole('checkbox', { name: /test amounts only/i }) as HTMLInputElement
const btn = (name: RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement

// pqzcash#49 (2026-12-20): funds still in this kind of vault when Zcash deploys its interim post-quantum protocol, or
// when the Ironwood pool is frozen in an emergency, will likely be frozen. Every vault says so, and every way to
// start or join one asks first.
describe('which vaults are testnet', () => {
  it('only a record that says "test"; one that says nothing is a mainnet vault', () => {
    expect(isTestnetVault({ network: 'test' })).toBe(true)
    for (const v of [{ network: 'main' }, {}, null, undefined, { network: '' }, { network: 7 }]) expect(isTestnetVault(v)).toBe(false)
    expect(vaultNetwork({ network: 'main' })).toBe('main')
    expect(vaultNetwork({})).toBeUndefined()
  })

  it('Settings and the Dashboard ask the one reader', () => {
    expect(codeOf('screens/Settings.tsx')).toMatch(/const network = vaultNetwork\(vault\)/)
    expect(codeOf('screens/Settings.tsx')).not.toMatch(/\{ network\?: string \}/)
    // the coordinator's answer, or the selected vault until it answers: Layout mounts this screen for an
    // Open vault without waiting for it
    expect(codeOf('screens/Dashboard.tsx')).toMatch(/\{!isTestnetVault\(vault\) && <TestAmountsNotice vaultId=\{vault\?\.id \?\? getSelectedVault\(\) \?\? undefined\} \/>\}/)
  })

  it('the Dashboard shows it first, above the open-vault warning, and the Receive page shows it too', () => {
    const dash = codeOf('screens/Dashboard.tsx')
    const notice = dash.indexOf('<TestAmountsNotice ')
    expect(notice).toBeGreaterThan(dash.indexOf('<PageHeader'))
    expect(notice).toBeLessThan(dash.indexOf("t('dashboard.openBanner')"))
    // whoever funds the vault may never have ticked the box
    expect(codeOf('screens/Receive.tsx')).toMatch(/\{!isTestnetVault\(vault\) && <TestAmountsNotice vaultId=\{vault\??\.id\} \/>\}/)
  })
})

describe('the notice by the balance', () => {
  beforeEach(() => { mode.net = true })
  afterEach(() => { mode.net = false })
  /** The next read answers a protected vault, the ordinary case. */
  const protectedVault = async () => vi.mocked((await import('./storage')).readVaults).mockResolvedValueOnce([{ id: 'v1', secured: true }] as never)

  it('is not contradicted by the open-vault banner under it, which used to say to re-create the vault', () => {
    expect(en['dashboard.openBanner']).not.toMatch(/re-?creat|new vault/i)
    expect(ptBR['dashboard.openBanner']).not.toMatch(/re-?cri|cofre novo|novo cofre/i)
    // the warning itself stays
    expect(en['dashboard.openBanner']).toMatch(/anyone with the link can read this vault/)
    expect(ptBR['dashboard.openBanner']).toMatch(/quem tiver o link lê este cofre/)
  })

  it('carries its own tag, links to the reason in this build, and cannot be closed', async () => {
    await protectedVault()
    const { container } = wrap(<TestAmountsNotice vaultId="v1" />)
    const note = screen.getByRole('note')
    await vi.waitFor(() => expect(note.textContent).toContain(en['testAmounts.notice']!))
    expect(note.textContent).toContain(en['testAmounts.tag']!)
    expect(note.textContent).toContain(en['testAmounts.notice']!)
    expect(note.querySelector('.testonly-tag')?.textContent).toBe(en['testAmounts.tag'])
    expect(screen.getByRole('link', { name: en['testAmounts.why']! }).getAttribute('href')).toBe(TEST_AMOUNTS_WHY)
    expect(TEST_AMOUNTS_WHY).toBe('/docs/security')
    expect(container.querySelector('button')).toBeNull()
  })

  it('opens with the request of the Zcash Foundation, in both languages, and only on a Private vault', () => {
    expect(en['testAmounts.notice']).toMatch(/^The Zcash Foundation asks anyone who holds ZEC in this kind of vault to move it out now\. /)
    expect(ptBR['testAmounts.notice']).toMatch(/^A Zcash Foundation pede que quem tem ZEC num cofre deste tipo retire os fundos agora\. /)
    // An Open vault cannot pay from this version, so its notice does not ask for what it cannot do.
    for (const k of [en, ptBR]) for (const n of ['testAmounts.noticeOpen', 'testAmounts.noticeUnread'] as const) expect(k[n]).not.toMatch(/Foundation/)
  })

  it('names both cases daira named, the upgrade and an emergency freeze, no more, in both languages', () => {
    for (const k of ['testAmounts.notice', 'testAmounts.confirmDetail'] as const) {
      // scoped to the funds still in the vault, and never "earlier": daira gave the freeze as an
      // alternative, not a date
      expect(en[k]).toMatch(k === 'testAmounts.notice' ? /\. Funds still in / : /^Funds still in /)
      expect(ptBR[k]).toMatch(k === 'testAmounts.notice' ? /\. Os fundos que ainda estiverem / : /^Os fundos que ainda estiverem /)
      expect(en[k]).not.toMatch(/earlier/)
      expect(ptBR[k]).not.toMatch(/\bantes\b/)
      expect(en[k]).toMatch(/when Zcash deploys its interim post-quantum protocol/)
      expect(ptBR[k]).toMatch(/quando o Zcash implantar/)
      expect(en[k]).not.toMatch(/\bif Zcash\b/)
      expect(ptBR[k]).not.toMatch(/\bse o Zcash\b/)
      expect(en[k]).toMatch(/emergency freeze/)
      expect(en[k]).toMatch(/will likely be frozen/)
      expect(ptBR[k]).toMatch(/protocolo pós-quântico provisório/)
      expect(ptBR[k]).toMatch(/congelamento de emergência/)
      expect(ptBR[k]).toMatch(/provavelmente serão congelados/)
      for (const word of [/FROST/, /DKG/, /ZIP/]) { expect(en[k]).not.toMatch(word); expect(ptBR[k]).not.toMatch(word) }
    }
  })

  it('names the way out, in daira\'s terms, in both languages', async () => {
    await protectedVault()
    // out now, by a normal payment, to an ordinary single-signature shielded wallet: not another vault
    expect(en['testAmounts.notice']).toMatch(/Move everything out with a normal payment to an ordinary single-signature shielded wallet\.$/)
    expect(ptBR['testAmounts.notice']).toMatch(/Retire tudo com um pagamento normal para uma carteira blindada comum, de uma só assinatura\.$/)
    const { container } = wrap(<TestAmountsNotice vaultId="v1" />)
    await vi.waitFor(() => expect(container.textContent).toContain('to an ordinary single-signature shielded wallet'))
    for (const k of [en, ptBR]) expect(k['testAmounts.notice']).not.toMatch(/Konclave|cofre Konclave/)
  })

  // The notice says to move the funds out to an ordinary wallet. No other text may send them to a new
  // Konclave vault: it would be frozen with the rest.
  it.each([['the help', JSON.stringify(SECTIONS)], ['en', JSON.stringify(en)], ['pt-BR', JSON.stringify(ptBR)]])('%s never sends a vault\u2019s funds to a new vault', (_n, text) => {
    expect(text.match(/.{0,80}(new (vault|one)[^.]{0,80}\bmov(e|ing) the (funds|money)|(cofre novo|um novo)[^.]{0,80}\bmov(er|am) (os fundos|o dinheiro)|\bmov(e|ing) the (funds|money)[^.]{0,80}new (vault|one)|\bmov(er|am) (os fundos|o dinheiro)[^.]{0,80}(cofre novo|novo cofre|um novo)|re-?creat|recriad).{0,40}/gi) ?? []).toEqual([])
  })

  // The signer refuses an Open vault (OpenVaultError, vault-receivers.ts), so no text may send its
  // members to a payment: every device would refuse it after the quorum approved. One wording everywhere.
  const OPEN = {
    en: 'this version of the app cannot sign a payment from it. Do not add funds to it. If it holds funds, write to security@deegalabs.com.',
    pt: 'esta versão do app não consegue assinar um pagamento dele. Não coloque fundos nele. Se ele tiver fundos, escreva para security@deegalabs.com.',
  }
  it('every text for an Open vault says it cannot sign, in the same words, and none sends its funds to a payment', () => {
    for (const k of ['registration.readKeyNeedsProof', 'net.err.viewingKeyOpenVault', 'testAmounts.noticeOpen']) {
      expect(en[k], k).toContain(OPEN.en)
      expect(ptBR[k], k).toContain(OPEN.pt)
    }
    const wayOut = /normal payment|ordinary (approved )?payment|pagamento (normal|comum)|protected first|protegido primeiro/
    for (const k of ['registration.readKeyNeedsProof', 'net.err.viewingKeyOpenVault', 'testAmounts.noticeOpen', 'dashboard.openBanner']) {
      expect(`${en[k]} ${ptBR[k]}`, k).not.toMatch(wayOut)
    }
    const texts: string[] = []
    JSON.stringify(SECTIONS, (_k, v) => { if (typeof v === 'string') texts.push(v); return v })
    // the help entries that speak of an Open vault's funds, or of what to do with one
    const enOpen = texts.filter((s) => /(marked \*{0,2}Open|says Open)/.test(s) && /funds|the money/.test(s) && !/The viewing key comes only/.test(s))
    const ptOpen = texts.filter((s) => /(marcado \*{0,2}Aberto|diz Aberto)/.test(s) && /fundos|o dinheiro/.test(s) && !/só vem num/.test(s))
    expect(enOpen.length).toBe(7)
    expect(ptOpen.length).toBe(7)
    // and every entry that tells a vault to pay its funds out says so too
    const enOut = texts.filter((s) => /(move|moving) (the (money|funds)|them) out/.test(s))
    const ptOut = texts.filter((s) => /(tirem (o dinheiro|os fundos)|tirá-los agora)/.test(s))
    expect(enOut.length).toBeGreaterThanOrEqual(3)
    expect(ptOut.length).toBe(enOut.length)
    for (const s of enOut) expect(s).toContain(OPEN.en)
    for (const s of ptOut) expect(s).toContain(OPEN.pt)
    for (const s of enOpen) expect(s).toContain(OPEN.en)
    for (const s of ptOpen) expect(s).toContain(OPEN.pt)
  })

  it('an Open vault gets its own words; every other vault keeps the notice', async () => {
    const { readVaults } = await import('./storage')
    const mock = vi.mocked(readVaults)
    for (const [secured, key] of [[false, 'testAmounts.noticeOpen'], [true, 'testAmounts.notice'], [undefined, 'testAmounts.notice']] as const) {
      mock.mockResolvedValueOnce([{ id: 'other', secured: !secured }, { id: 'v1', secured }] as never)
      wrap(<TestAmountsNotice vaultId="v1" />)
      await vi.waitFor(() => expect(mock).toHaveBeenCalled())
      await act(async () => { await mock.mock.results[0]!.value })
      await vi.waitFor(() => expect(screen.getByRole('note').textContent).toContain(en[key]!))
      const other = key === 'testAmounts.notice' ? 'testAmounts.noticeOpen' : 'testAmounts.notice'
      expect(screen.getByRole('note').textContent).not.toContain(en[other]!)
      cleanup()
      mock.mockClear()
    }
  })

  // While the app does not know whether the vault is Open, it says the limit and no way out.
  it('says only the limit until it has read the vault, when it cannot read it, and with no vault', async () => {
    const { readVaults } = await import('./storage')
    const mock = vi.mocked(readVaults)
    for (const k of [en, ptBR]) {
      expect(k['testAmounts.notice']).toContain(` ${k['testAmounts.noticeUnread']} `)
      expect(k['testAmounts.noticeOpen']!.startsWith(`${k['testAmounts.noticeUnread']} `)).toBe(true)
    }
    const limitOnly = () => {
      const text = screen.getByRole('note').textContent!
      expect(text).toContain(en['testAmounts.noticeUnread']!)
      expect(text).not.toMatch(/Move everything out|marked Open/)
    }
    mock.mockReturnValueOnce(new Promise(() => {}) as never)
    wrap(<TestAmountsNotice vaultId="v1" />)
    limitOnly()
    cleanup()
    mock.mockRejectedValueOnce(new Error('storage'))
    wrap(<TestAmountsNotice vaultId="v1" />)
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    limitOnly()
    cleanup()
    wrap(<TestAmountsNotice vaultId={undefined} />)
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    limitOnly()
    cleanup()
    // the database opened, and holds no record of this vault
    mock.mockResolvedValueOnce([{ id: 'other', secured: true }] as never)
    wrap(<TestAmountsNotice vaultId="v1" />)
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    limitOnly()
  })

  it('says only the limit when the real database will not open', async () => {
    const open = vi.spyOn(indexedDB, 'open').mockImplementation(() => { throw new Error('storage') })
    try {
      wrap(<TestAmountsNotice vaultId="v1" />)
      await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
      expect(open).toHaveBeenCalled()
      expect(screen.getByRole('note').textContent).toContain(en['testAmounts.noticeUnread']!)
      expect(screen.getByRole('note').textContent).not.toMatch(/Move everything out|marked Open/)
    } finally { open.mockRestore() }
  })

  // The local bridge keeps its vaults outside this browser, so no record here is the ordinary case.
  it('on the local bridge, a vault with no record in this browser keeps the notice', async () => {
    mode.net = false
    wrap(<TestAmountsNotice vaultId="v1" />)
    await vi.waitFor(() => expect(screen.getByRole('note').textContent).toContain(en['testAmounts.notice']!))
    cleanup()
    // and so when this browser's database will not open: the bridge's vaults were never in it
    const { readVaults } = await import('./storage')
    vi.mocked(readVaults).mockRejectedValueOnce(new Error('storage'))
    wrap(<TestAmountsNotice vaultId="v1" />)
    await vi.waitFor(() => expect(screen.getByRole('note').textContent).toContain(en['testAmounts.notice']!))
  })

  it('a read of the last vault that answers late does not change the words of the one on screen', async () => {
    const { readVaults } = await import('./storage')
    const mock = vi.mocked(readVaults)
    const list = [{ id: 'open', secured: false }, { id: 'private', secured: true }]
    const ui = (id: string) => <MemoryRouter><I18nProvider><TestAmountsNotice vaultId={id} /></I18nProvider></MemoryRouter>
    let late!: (v: unknown) => void
    mock.mockReturnValueOnce(new Promise((r) => { late = r }) as never)
    const { rerender } = render(ui('private'))
    mock.mockResolvedValueOnce(list as never)
    rerender(ui('open'))
    await vi.waitFor(() => expect(screen.getByRole('note').textContent).toMatch(/marked Open/))
    await act(async () => { late(list); await new Promise((r) => setTimeout(r, 0)) })
    expect(screen.getByRole('note').textContent).toMatch(/marked Open/)
    expect(screen.getByRole('note').textContent).not.toMatch(/Move everything out/)
  })

  it('drops the last vault\u2019s words the moment the vault changes, before the new one is read', async () => {
    const { readVaults } = await import('./storage')
    const mock = vi.mocked(readVaults)
    const list = [{ id: 'open', secured: false }, { id: 'private', secured: true }]
    const ui = (id: string) => <MemoryRouter><I18nProvider><TestAmountsNotice vaultId={id} /></I18nProvider></MemoryRouter>
    const text = () => screen.getByRole('note').textContent!
    for (const [from, to, words] of [['open', 'private', /marked Open/], ['private', 'open', /Move everything out/]] as const) {
      mock.mockResolvedValueOnce(list as never)
      const { rerender } = render(ui(from))
      await vi.waitFor(() => expect(text()).toMatch(words))
      mock.mockReturnValueOnce(new Promise(() => {}) as never)
      rerender(ui(to))
      expect(text()).not.toMatch(words)
      cleanup()
    }
  })

  it('the help page it links to holds the reason, with the source', () => {
    const sec = SECTIONS.find((d) => d.id === 'security')!
    const text = JSON.stringify(sec)
    expect(text).toContain('**Test amounts only.**')
    expect(text).toContain('**Só valores de teste.**')
    expect(text).toContain('pqzcash/issues/49#issuecomment-7879162707')
    expect(text).toMatch(/frozen in an emergency/)
    // the Foundation's own words, with the link to its post, in both languages
    expect(text).toContain('recommends against building anything new for Zcash on FROST, and asks anyone who holds ZEC in a FROST multisig to move it out now')
    expect(text).toContain('recomenda não construir nada novo para o Zcash com FROST')
    expect(text.split('move-funds-out-of-frost-multisigs/60479')).toHaveLength(3)
    // as strong as the source, and no hint that these vaults will be supported later
    expect(text).toContain('strongly recommends against any further deployment')
    expect(text).toContain('recomenda fortemente')
    expect(text).not.toMatch(/interim protocol initially|protocolo provisório no início/)
    expect(text).not.toMatch(/or earlier if|ou antes, se/)
    // what to do, in daira's terms: out to an ordinary single-signature wallet, not another vault,
    // with no promise that any wallet is recoverable and no wallet named
    expect(text).toContain('To keep funds, Daira-Emma Hopwood advises moving them out now, with a normal payment, to an ordinary single-signature shielded wallet.')
    expect(text).toContain('Para manter os fundos, Daira-Emma Hopwood recomenda tirá-los agora, com um pagamento normal, para uma carteira blindada comum, de uma só assinatura.')
    expect(text).toContain('para uma carteira blindada comum, de uma só assinatura')
    expect(text).toContain('Moving them to another Konclave vault does not help.')
    // An older copy of the app asks nothing, so the help speaks for this version only.
    expect(text).not.toMatch(/nobody creates or joins/)
    expect(text).toContain('Mandá-los para outro cofre Konclave não adianta.')
    // daira's pronoun is ze (ZIP 0): the text names hir and uses no pronoun
    const item = (text.match(/\*\*Test amounts only\.\*\*[^"]*/) ?? [''])[0] + (text.match(/\*\*Só valores de teste\.\*\*[^"]*/) ?? [''])[0]
    expect(item).toContain('Daira-Emma Hopwood')
    // the notice is on mainnet vaults only, and the pt names no gender
    expect(item).toContain('every mainnet vault that exists shows this notice')
    expect(item).toContain('cada cofre de mainnet que já existe mostra esse aviso')
    expect(item).toContain('uma das pessoas que escreveram a especificação')
    expect(item).not.toMatch(/autoras|autora\b/)
    expect(item).not.toMatch(/\b(she|her|hers)\b/i)
    expect(item).not.toMatch(/\b(ela|dela)\b/i)
    expect(text).not.toMatch(/supports ZIP 2005|suporte a recuperação|planned change|mudança planejada/)
  })
})

describe('creating a vault on the web', () => {
  function openStep2() {
    wrap(<NetVault embedded />)
    fireEvent.change(screen.getByLabelText(/your name/i), { target: { value: 'Alice' } })
    fireEvent.click(btn(/continue/i))
  }

  it('"Generate invite" stays off until the box is ticked, and says why', () => {
    openStep2()
    expect(box().checked).toBe(false)
    expect(btn(/generate invite/i).disabled).toBe(true)
    expect(screen.getByText(en['testAmounts.tickToStart']!)).toBeTruthy()
    fireEvent.click(box())
    expect(btn(/generate invite/i).disabled).toBe(false)
    expect(screen.queryByText(en['testAmounts.tickToStart']!)).toBeNull()
  })

  it('is unticked again after going back a step', () => {
    openStep2()
    fireEvent.click(box())
    fireEvent.click(btn(/back/i))
    fireEvent.click(btn(/continue/i))
    expect(box().checked).toBe(false)
    expect(btn(/generate invite/i).disabled).toBe(true)
  })
})

describe('joining a vault on the web', () => {
  it('"Join the vault" stays off until the box is ticked, and the missing list names it', () => {
    wrap(<NetVault embedded initialJoin />)
    fireEvent.change(screen.getByLabelText(/your name/i), { target: { value: 'Bob' } })
    expect(screen.getByText(new RegExp(en['testAmounts.missingItem']!))).toBeTruthy()
    expect(btn(/join the vault/i).disabled).toBe(true)
    fireEvent.click(box())
    expect(screen.queryByText(new RegExp(en['testAmounts.missingItem']!))).toBeNull()
  })

  it('is unticked again after leaving the join form for the create form and coming back', () => {
    wrap(<NetVault embedded initialJoin />)
    fireEvent.click(box())
    expect(box().checked).toBe(true)
    fireEvent.click(btn(/create a new vault/i))
    fireEvent.click(screen.getByRole('button', { name: en['net.create.haveInvite']! }))
    expect(box().checked).toBe(false)
  })
})

describe('the /net page', () => {
  it('both create and join stay off until the one box is ticked', () => {
    wrap(<NetVault />)
    expect(btn(/^generate invite$/i).disabled).toBe(true)
    fireEvent.click(box())
    expect(btn(/^generate invite$/i).disabled).toBe(false)
    expect(codeOf('screens/NetVault.tsx')).toMatch(/disabled=\{!parseInvite\(joinCode\) \|\| !pinIsLongEnough\(pin\) \|\| joinProblem !== null \|\| !testOk\}/)
  })

  it('says why the buttons are off, and both buttons point at it', () => {
    wrap(<NetVault />)
    const why = document.getElementById('net-testonly-why')!
    expect(why.getAttribute('role')).toBe('status')
    expect(why.textContent).toBe(en['testAmounts.tickToStart'])
    expect(btn(/^generate invite$/i).getAttribute('aria-describedby')).toContain('net-testonly-why')
    expect(btn(/join with the code/i).getAttribute('aria-describedby')).toContain('net-testonly-why')
    fireEvent.click(box())
    expect(why.textContent).toBe('')
  })
})

describe('the box', () => {
  it('names the limit and points at its detail', () => {
    wrap(<NetVault />)
    expect(box().getAttribute('aria-describedby')).toBe('net-testonly-detail')
    expect(document.getElementById('net-testonly-detail')!.textContent).toBe(en['testAmounts.confirmDetail'])
  })

  it('lives in one hook, which both screens use, so neither keeps its own copy', () => {
    for (const f of ['screens/NetVault.tsx', 'screens/Ceremony.tsx']) {
      const src = codeOf(f)
      expect(src).toMatch(/useTestAmountsGate\(/)
      expect(src).not.toMatch(/\[testOk, setTestOk\] = useState/)
    }
  })
})

describe('no path into a vault skips the box', () => {
  it('begin() itself refuses while it is unticked, so no button can start a vault without it', () => {
    const src = codeOf('screens/NetVault.tsx')
    expect(src).toMatch(/if \(startGuardRef\.current\) return\s*if \(!testOkRef\.current\) return/)
    // every form that calls begin shows the same box
    expect(src.match(/<TestAmountsConfirm /g)?.length).toBe(3)
    expect(src.match(/void begin\(/g)?.length).toBe(4)
  })
})

describe('creating a vault on the desktop (/create)', () => {
  it('"Create vault now" stays off until the box is ticked, and create() refuses without it', () => {
    wrap(<Ceremony />)
    const names = screen.getAllByPlaceholderText(en['ceremony.personNamePlaceholder']!)
    names.forEach((el, i) => fireEvent.change(el, { target: { value: ['Ana', 'Bia', 'Cid'][i] } }))
    fireEvent.click(btn(/invite the people/i))
    const go = btn(/create vault now/i)
    expect(go.disabled).toBe(true)
    fireEvent.click(go)
    expect(createVaultDkg).not.toHaveBeenCalled()
    fireEvent.click(box())
    expect(go.disabled).toBe(false)
    expect(codeOf('screens/Ceremony.tsx')).toMatch(/if \(!testOk\) return\s*setCreating\(true\)/)
  })

  it('is unticked again after going back a step', () => {
    wrap(<Ceremony />)
    const names = screen.getAllByPlaceholderText(en['ceremony.personNamePlaceholder']!)
    names.forEach((el, i) => fireEvent.change(el, { target: { value: ['Ana', 'Bia', 'Cid'][i] } }))
    fireEvent.click(btn(/invite the people/i))
    fireEvent.click(box())
    expect(btn(/create vault now/i).disabled).toBe(false)
    fireEvent.click(btn(/back/i))
    fireEvent.click(btn(/invite the people/i))
    expect(box().checked).toBe(false)
    expect(btn(/create vault now/i).disabled).toBe(true)
  })
})
