// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en } from './i18n/en'
import { ptBR } from './i18n/pt-BR'
import { codeOf } from './source-scan'
import { TestAmountsNotice, TEST_AMOUNTS_WHY, isTestnetVault, vaultNetwork } from './TestAmounts'
import { SECTIONS } from './docs/content'

vi.setConfig({ testTimeout: 30_000 })
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
const createVaultDkg = vi.fn(async () => ({ ok: false, error: 'x' }))
vi.mock('./api', async (orig) => ({ ...(await orig<typeof import('./api')>()), createVaultDkg: (...a: unknown[]) => createVaultDkg(...(a as [])) }))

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
    expect(codeOf('screens/Dashboard.tsx')).toMatch(/\{!isTestnetVault\(vault\) && <TestAmountsNotice \/>\}/)
  })

  it('the Dashboard shows it first, above the open-vault warning, and the Receive page shows it too', () => {
    const dash = codeOf('screens/Dashboard.tsx')
    const notice = dash.indexOf('<TestAmountsNotice />')
    expect(notice).toBeGreaterThan(dash.indexOf('<PageHeader'))
    expect(notice).toBeLessThan(dash.indexOf("t('dashboard.openBanner')"))
    // whoever funds the vault may never have ticked the box
    expect(codeOf('screens/Receive.tsx')).toMatch(/\{!isTestnetVault\(vault\) && <TestAmountsNotice \/>\}/)
  })
})

describe('the notice by the balance', () => {
  it('is not contradicted by the open-vault banner under it, which used to say to re-create the vault', () => {
    expect(en['dashboard.openBanner']).not.toMatch(/re-?creat|new vault/i)
    expect(ptBR['dashboard.openBanner']).not.toMatch(/re-?cri|cofre novo|novo cofre/i)
    // the warning itself stays
    expect(en['dashboard.openBanner']).toMatch(/anyone with the link can read this vault/)
    expect(ptBR['dashboard.openBanner']).toMatch(/quem tiver o link lê este cofre/)
  })

  it('carries its own tag, links to the reason in this build, and cannot be closed', () => {
    const { container } = wrap(<TestAmountsNotice />)
    const note = screen.getByRole('note')
    expect(note.textContent).toContain(en['testAmounts.tag']!)
    expect(note.textContent).toContain(en['testAmounts.notice']!)
    expect(note.querySelector('.testonly-tag')?.textContent).toBe(en['testAmounts.tag'])
    expect(screen.getByRole('link', { name: en['testAmounts.why']! }).getAttribute('href')).toBe(TEST_AMOUNTS_WHY)
    expect(TEST_AMOUNTS_WHY).toBe('/docs/security')
    expect(container.querySelector('button')).toBeNull()
  })

  it('names both cases daira named, the upgrade and an emergency freeze, no more, in both languages', () => {
    for (const k of ['testAmounts.notice', 'testAmounts.confirmDetail'] as const) {
      // scoped to the funds still in the vault, and never "earlier": daira gave the freeze as an
      // alternative, not a date
      expect(en[k]).toMatch(/^Funds still in /)
      expect(ptBR[k]).toMatch(/^Os fundos que ainda estiverem /)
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

  it('names the way out, in daira\'s terms, in both languages', () => {
    // out now, by a normal payment, to an ordinary single-signature shielded wallet: not another vault
    expect(en['testAmounts.notice']).toMatch(/move the rest out now with a normal payment to an ordinary single-signature shielded wallet\.$/)
    expect(ptBR['testAmounts.notice']).toMatch(/tire o resto agora com um pagamento normal para uma carteira blindada comum, de uma só assinatura\.$/)
    const { container } = wrap(<TestAmountsNotice />)
    expect(container.textContent).toContain('to an ordinary single-signature shielded wallet')
    for (const k of [en, ptBR]) expect(k['testAmounts.notice']).not.toMatch(/Konclave|cofre Konclave/)
  })

  // The notice says to move the funds out to an ordinary wallet. No other text may send them to a new
  // Konclave vault: it would be frozen with the rest.
  // (The roadmap is left out: it says what is planned, not what to do.)
  it.each([['the help', JSON.stringify(SECTIONS.filter((d) => d.id !== 'roadmap'))], ['en', JSON.stringify(en)], ['pt-BR', JSON.stringify(ptBR)]])('%s never sends a vault\u2019s funds to a new vault', (_n, text) => {
    expect(text.match(/.{0,80}(new (vault|one)[^.]{0,80}\bmov(e|ing) the (funds|money)|(cofre novo|um novo)[^.]{0,80}\bmov(er|am) (os fundos|o dinheiro)|re-?creat|recriad).{0,40}/gi) ?? []).toEqual([])
  })

  it('the help page it links to holds the reason, with the source', () => {
    const sec = SECTIONS.find((d) => d.id === 'security')!
    const text = JSON.stringify(sec)
    expect(text).toContain('**Test amounts only.**')
    expect(text).toContain('**Só valores de teste.**')
    expect(text).toContain('pqzcash/issues/49#issuecomment-7879162707')
    expect(text).toMatch(/frozen in an emergency/)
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
    expect(item).toContain('So every mainnet vault shows this notice')
    expect(item).toContain('Por isso cada cofre de mainnet mostra esse aviso')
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
