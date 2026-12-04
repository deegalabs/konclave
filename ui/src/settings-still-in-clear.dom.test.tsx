// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { ToastProvider } from './toast'
import { en as dict } from './i18n/en'
const en = (k: string): string => dict[k] ?? k

// Settings over a private vault: when this session's sealing pass could not seal a list (a full
// browser storage), the trust section says so and what to do, instead of the failure staying silent.
const h = vi.hoisted(() => ({ left: [] as string[], after: [] as string[] | null, retryGate: null as Promise<void> | null, hang: false, secured: true, gate: null as Promise<void> | null, again: 0, live: true, read: 0, listed: 0, throws: false }))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  health: () => (h.hang ? new Promise<boolean>(() => {}) : Promise.resolve(h.live)),
  getVault: async () => ({ id: 'v', name: 'Treasury', threshold: 2, total: 2, member_list: [] }),
  getSelectedVault: () => 'v',
}))
vi.mock('./storage', async (orig) => ({
  ...(await orig<typeof import('./storage')>()),
  listVaults: async () => { h.listed++; return [{ id: 'v', name: 'Treasury', governance: 'quorum', myName: 'Ana', groupKey: 'ab'.repeat(32), roster: ['Ana', 'Bia'], secured: h.secured }] },
}))
vi.mock('./vault-local', async (orig) => ({
  ...(await orig<typeof import('./vault-local')>()),
  stillInClear: async () => { h.read++; if (h.gate) await h.gate; return h.left },
  sealAgain: async () => { h.again++; if (h.retryGate) await h.retryGate; if (h.throws) throw new Error('quota'); return h.after },
}))
const { default: Settings } = await import('./screens/Settings')

const show = async () => {
  render(<MemoryRouter><I18nProvider><ToastProvider><Settings /></ToastProvider></I18nProvider></MemoryRouter>)
  await screen.findByRole('heading', { name: en('set.secTrust') })
}

describe('Settings says when this device could not seal a private vault\'s lists', () => {
  beforeEach(() => { localStorage.clear(); localStorage.setItem('konclave.locale', 'en'); localStorage.setItem('konclave.selectedVault', 'v'); h.left = []; h.after = []; h.retryGate = null; h.hang = false; h.secured = true; h.gate = null; h.again = 0; h.live = true; h.read = 0; h.listed = 0; h.throws = false })
  afterEach(() => cleanup())

  it('a list left in the clear: the region that was there before says the title, and the card beside it is a note outside the closed panel', async () => {
    h.left = ['benef']
    let open!: () => void
    h.gate = new Promise((r) => { open = r })
    await show()
    // Every live region on screen before the warning exists, and what each one says.
    const before = new Map([...document.querySelectorAll('[role="status"]')].map((el) => [el, el.textContent]))
    open()
    const card = await screen.findByRole('note', { name: en('set.stillInClearTitle') })
    const region = [...before.keys()].find((el) => el.textContent === en('set.stillInClearTitle')) as HTMLElement
    expect(region).toBeDefined() // the same node, there before the text
    expect(before.get(region)).toBe('')
    expect(region.contains(card)).toBe(false) // the region carries words, not the card and its button
    expect(card.textContent).toContain(en('set.stillInClearLead'))
    expect(card.classList.contains('plain-key')).toBe(true)
    expect(card.closest('details')).toBeNull()
  })

  it('"Try again" that encrypts them: the warning goes and the focus lands on the line that says so', async () => {
    h.left = ['benef']
    await show()
    const retry = await screen.findByRole('button', { name: en('set.stillInClearRetry') })
    retry.focus()
    fireEvent.click(retry)
    const done = await screen.findByText(en('set.stillInClearDone'))
    expect(screen.queryByText(en('set.stillInClearTitle'), { selector: 'strong' })).toBeNull()
    expect(document.activeElement).toBe(done)
    expect(h.again).toBe(1)
  })

  it('"Try again" while it runs: the button says so, stays focused and does not start a second pass', async () => {
    h.left = ['benef']
    let open!: () => void
    h.retryGate = new Promise((r) => { open = r })
    await show()
    const retry = await screen.findByRole('button', { name: en('set.stillInClearRetry') })
    retry.focus()
    fireEvent.click(retry)
    const busy = await screen.findByRole('button', { name: en('set.stillInClearBusy') })
    expect(busy).toBe(retry)
    expect(busy.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(busy)
    fireEvent.click(busy)
    open()
    await screen.findByText(en('set.stillInClearDone'))
    expect(h.again).toBe(1)
  })

  it('"Try again" that still cannot encrypt: the warning stays, says so, and the focus stays on the button', async () => {
    h.left = ['benef']; h.after = ['benef']
    await show()
    const retry = await screen.findByRole('button', { name: en('set.stillInClearRetry') })
    retry.focus()
    fireEvent.click(retry)
    const region = await waitFor(() => {
      const r = [...document.querySelectorAll('[role="status"]')].find((el) => el.textContent === en('set.stillInClearStill'))
      expect(r).toBeDefined(); return r!
    })
    expect(region.closest('[role="note"]')).toBeNull()
    expect(screen.getByRole('note', { name: en('set.stillInClearTitle') }).textContent).toContain(en('set.stillInClearStill'))
    expect(document.activeElement).toBe(retry)
    expect(retry.getAttribute('aria-disabled')).toBeNull()
  })

  it('"Try again" that could not try (the vault locked meanwhile) is not taken for success, and says to unlock', async () => {
    h.left = ['benef']; h.after = null
    await show()
    fireEvent.click(await screen.findByRole('button', { name: en('set.stillInClearRetry') }))
    expect(await screen.findByText(en('set.stillInClearLocked'), { selector: 'p:not([role])' })).not.toBeNull()
    expect(screen.queryByText(en('set.stillInClearStill'))).toBeNull()
    expect(screen.queryByText(en('set.stillInClearDone'))).toBeNull()
  })

  it('"Try again" whose pass throws is said as still in the clear, never as done or locked', async () => {
    h.left = ['benef']; h.after = []; h.throws = true
    await show()
    fireEvent.click(await screen.findByRole('button', { name: en('set.stillInClearRetry') }))
    expect(await screen.findByText(en('set.stillInClearStill'), { selector: 'p:not([role])' })).not.toBeNull()
    expect(screen.queryByText(en('set.stillInClearDone'))).toBeNull()
    expect(screen.queryByText(en('set.stillInClearLocked'))).toBeNull()
  })

  it('the busy look belongs to this card, so other aria-disabled buttons keep theirs', () => {
    const css = readFileSync('src/redesign.css', 'utf8')
    expect(css).not.toMatch(/^\.btn\[aria-disabled="true"\]/m)
    expect(css).toMatch(/\.still-in-clear \.btn\[aria-disabled="true"\]/)
  })

  it('a second "Try again" empties the region first, so the same answer is announced again', async () => {
    h.left = ['benef']; h.after = ['benef']
    await show()
    const retry = await screen.findByRole('button', { name: en('set.stillInClearRetry') })
    fireEvent.click(retry)
    const region = await waitFor(() => {
      const r = [...document.querySelectorAll('[role="status"]')].find((el) => el.textContent === en('set.stillInClearStill'))
      expect(r).toBeDefined(); return r!
    })
    let open!: () => void
    h.retryGate = new Promise((r) => { open = r })
    fireEvent.click(retry)
    await waitFor(() => expect(region.textContent).toBe(''))
    expect(screen.queryByText(en('set.stillInClearStill'), { selector: 'p:not([role])' })).toBeNull()
    open()
    await waitFor(() => expect(region.textContent).toBe(en('set.stillInClearStill')))
    expect(h.again).toBe(2)
  })

  it('the warning does not wait for the coordinator: it shows with the coordinator unreachable', async () => {
    h.left = ['benef']; h.live = false
    render(<MemoryRouter><I18nProvider><ToastProvider><Settings /></ToastProvider></I18nProvider></MemoryRouter>)
    expect(await screen.findByRole('note', { name: en('set.stillInClearTitle') })).not.toBeNull()
  })

  it('the warning does not wait for the coordinator: it shows while the coordinator never answers', async () => {
    h.left = ['benef']; h.hang = true
    render(<MemoryRouter><I18nProvider><ToastProvider><Settings /></ToastProvider></I18nProvider></MemoryRouter>)
    expect(await screen.findByRole('note', { name: en('set.stillInClearTitle') })).not.toBeNull()
  })

  it('everything sealed: no notice', async () => {
    await show()
    await waitFor(() => expect(h.read).toBe(1))
    await act(async () => {}) // the answer has landed
    expect(screen.queryByText(en('set.stillInClearTitle'))).toBeNull()
  })

  // An open vault has no session key, so stillInClear answers no list for it (vault-local.dom.test.ts, "an open vault (no S) unlocked by its passphrase").
})
