// @vitest-environment jsdom
// #1048: once an amount is revealed its bar leaves the tab order and the accessibility tree (#904,
// #1046), so a screen with no Hide control of its own left a keyboard or screen-reader member no way
// to hide the amounts again. The shell carries the control for every screen inside it, the vault list
// (outside the shell) carries its own, and the tip on a card's free amount stays reachable after
// reveal. The real Layout and the real list; the rest stood in.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

const h = vi.hoisted(() => ({ list: vi.fn() }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  getVault: async () => null, health: async () => true, getSelectedVault: () => 'v1', isVaultUnlocked: () => true,
  getVaults: async () => [], setSelectedVault: () => {},
}))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: h.list, readVaults: h.list }))
vi.mock('./vault-lock', async (orig) => ({ ...(await orig<typeof import('./vault-lock')>()), needsUnlock: () => false, securedLocally: async () => false }))
vi.mock('./seat-registration', async (orig) => ({ ...(await orig<typeof import('./seat-registration')>()), useSeatRefusalCode: () => undefined }))
vi.mock('./usePoll', async (orig) => ({ ...(await orig<typeof import('./usePoll')>()), startVisiblePoll: () => () => {} }))
vi.mock('./VaultSigner', () => ({ VaultSignerProvider: ({ children }: { children: React.ReactNode }) => children }))
vi.mock('./screens/SigningPanel', () => ({ default: () => null }))
vi.mock('./screens/NetVault', () => ({ default: () => null }))
vi.mock('./UpdatePrompt', () => ({ VersionBadge: () => null }))
vi.mock('./LockOverlay', () => ({ default: () => null }))
vi.mock('./helper', async (orig) => ({ ...(await orig<typeof import('./helper')>()), helperConfigured: () => true }))
vi.mock('./session', async (orig) => ({ ...(await orig<typeof import('./session')>()), unlockedHere: () => false }))

const { default: Layout } = await import('./Layout')
const { default: Vaults } = await import('./screens/Vaults')
const { Secret } = await import('./components')
const { RevealProvider } = await import('./reveal')
const { I18nProvider } = await import('./i18n')
const { ToastProvider } = await import('./toast')
const { en } = await import('./i18n/en')

const FIGURE = '0.12345678'
// A screen inside the shell with an amount and no Hide control of its own, as Proposal is.
function Bare() { return <p>Fee <Secret>{FIGURE}</Secret></p> }
const shell = async () => {
  h.list.mockResolvedValue([])
  render(
  <MemoryRouter initialEntries={['/proposal']}><I18nProvider><RevealProvider>
    <Routes><Route element={<Layout />}><Route path="/proposal" element={<Bare />} /></Route></Routes>
  </RevealProvider></I18nProvider></MemoryRouter>,
  )
  await screen.findByText(/Fee/)
}
const shown = () => document.body.textContent!.includes(FIGURE)
// Reachable: a control a keyboard can land on and a screen reader can find.
const reachable = (el: Element) => el.getAttribute('tabindex') !== '-1' && !el.closest('[aria-hidden="true"]')

beforeEach(() => { localStorage.clear(); localStorage.setItem('konclave.locale', 'en') })
afterEach(() => { cleanup() })

describe('the shell hides again what a screen revealed (#1048)', () => {
  it('a screen with no control of its own: reveal by its bar, hide again from the shell', async () => {
    await shell()
    // Away from any figure, the frame's control names what it acts on, and its name alone carries the
    // state: a "Hide" that also said "pressed" told it twice.
    const control = within(document.querySelector('.rail-foot')!).getByRole('button', { name: en['common.showAmounts'] })
    expect(control.hasAttribute('aria-pressed')).toBe(false)
    fireEvent.click(document.querySelector('.railcontent .bar')!)
    expect(shown()).toBe(true)
    // The bar is gone from the keyboard and the tree; the shell's control is still there.
    expect(reachable(document.querySelector('.railcontent .bar')!)).toBe(false)
    expect(reachable(control)).toBe(true)
    expect(control.textContent).toBe(en['common.hideAmounts'])
    fireEvent.click(control)
    expect(shown()).toBe(false)
  })
  it('on a phone the control is in the More sheet, and it hides the same figures', async () => {
    await shell()
    fireEvent.click(document.querySelector('.railcontent .bar')!)
    fireEvent.click(screen.getByRole('button', { name: en['nav.more'] }))
    const sheet = document.querySelector('.nav-more-sheet') as HTMLElement
    const control = within(sheet).getByRole('button', { name: en['common.hideAmounts'] })
    expect(reachable(control)).toBe(true)
    fireEvent.click(control)
    expect(shown()).toBe(false)
  })
})

describe('the vault list hides again too, and keeps its tip (#1048)', () => {
  const A = 'aa'.repeat(32)
  const NOW = Math.floor(Date.now() / 1000)
  const list = async (revealed: boolean) => {
    h.list.mockResolvedValue([{ id: A, name: 'Alpha', governance: 'quorum', myName: 'A', creatorName: 'A', groupKey: A, address: 'u1aaaa', roster: ['A', 'B'], createdAt: 1, threshold: 2, total: 2 }])
    localStorage.setItem(`konclave.status.${A}`, JSON.stringify({ totalZat: 80_000, spendableZat: 80_000, heldZat: 0, balanceAt: NOW - 600, proposalsAt: NOW - 60, openCount: 0, lastActivity: NOW - 2 * 86_400 }))
    render(<MemoryRouter><I18nProvider><ToastProvider><RevealProvider initial={revealed}><Vaults /></RevealProvider></ToastProvider></I18nProvider></MemoryRouter>)
    return (await screen.findByRole('heading', { name: 'Alpha', level: 3 })).closest('.rd-card') as HTMLElement
  }
  const free = (card: HTMLElement) => [...card.querySelectorAll('.rd-badges .rd-badge')].pop() as HTMLElement
  const tipText = (el: Element) => (el.getAttribute('aria-describedby') ?? '').split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '').join(' ')

  it('has a control that hides the revealed amounts again', async () => {
    const card = await list(true)
    expect(free(card).textContent).toContain('0.0008')
    const control = screen.getByRole('button', { name: en['common.hideAmounts'] })
    expect(reachable(control)).toBe(true)
    fireEvent.click(control)
    expect(free(card).textContent).not.toContain('0.0008')
  })
  it('after reveal, the free amount still explains itself to a keyboard and a screen reader', async () => {
    const card = await list(true)
    const described = [...free(card).querySelectorAll('[aria-describedby]'), free(card)]
      .filter((el) => tipText(el).includes(en['vaults.tipFree']!))
    expect(described.some(reachable)).toBe(true)
  })
  it('revealing from a card keeps the focus on that card, on its free amount', async () => {
    const card = await list(false)
    const bar = free(card).querySelector('.bar') as HTMLElement
    bar.focus()
    fireEvent.click(bar)
    expect(free(card).textContent).toContain('0.0008')
    expect(document.activeElement).not.toBe(document.body)
    expect(free(card).contains(document.activeElement)).toBe(true)
  })
  it('a card that revealed once does not take the focus from the list control later', async () => {
    const card = await list(false)
    fireEvent.click(free(card).querySelector('.bar')!)
    const control = screen.getByRole('button', { name: en['common.hideAmounts'] })
    control.focus(); fireEvent.click(control)
    const again = screen.getByRole('button', { name: en['common.showAmounts'] })
    again.focus(); fireEvent.click(again)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: en['common.hideAmounts'] }))
  })
  it('hidden, the free amount is nowhere in the list', async () => {
    await list(false)
    expect(document.body.innerHTML).not.toContain('0.0008')
  })
  it('a vault list with no amount on it has no reveal control', async () => {
    h.list.mockResolvedValue([{ id: A, name: 'Alpha', governance: 'quorum', myName: 'A', creatorName: 'A', groupKey: A, address: 'u1aaaa', roster: ['A', 'B'], createdAt: 1, threshold: 2, total: 2 }])
    render(<MemoryRouter><I18nProvider><ToastProvider><RevealProvider><Vaults /></RevealProvider></ToastProvider></I18nProvider></MemoryRouter>)
    await screen.findByRole('heading', { name: 'Alpha', level: 3 })
    expect(screen.queryByRole('button', { name: en['common.showAmounts'] })).toBeNull()
  })
})
