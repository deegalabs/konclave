// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const toast = vi.hoisted(() => ({ ok: vi.fn(), warn: vi.fn(), err: vi.fn(), info: vi.fn() }))
vi.mock('./toast', () => ({ useToast: () => toast }))
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en as dict } from './i18n/en'
const en = (k: string): string => dict[k] ?? k

// When this device keeps saved people it cannot open, trying again never brings them back. The
// member may let them go, after a confirmation that says what is lost and what is not.

const readPeople = vi.hoisted(() => vi.fn())
const discardUnreadablePeople = vi.hoisted(() => vi.fn())
const getVault = vi.hoisted(() => vi.fn())
vi.mock('./api', async (orig) => ({ ...(await orig<typeof import('./api')>()), readPeople, discardUnreadablePeople, getVault, IS_NET: false }))
vi.mock('./storage', async (orig) => ({ ...(await orig<typeof import('./storage')>()), listVaults: async () => [] }))

const { default: People } = await import('./screens/People')
const show = () => render(<MemoryRouter><I18nProvider><People /></I18nProvider></MemoryRouter>)

describe('saved people this device cannot open are let go only at the member\'s word', () => {
  beforeEach(() => {
    localStorage.setItem('konclave.locale', 'en')
    getVault.mockResolvedValue({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [], group_pubkey: 'v', orchard_address: 'u1x' })
  })
  afterEach(() => { cleanup(); localStorage.clear(); vi.clearAllMocks() })

  it('offers the discard, asks first, and a cancel removes nothing', async () => {
    readPeople.mockResolvedValue({ unavailable: 'unreadable' })
    show()
    fireEvent.click(await screen.findByRole('button', { name: en('people.discardOffer') }))
    expect(screen.getByRole('heading', { name: en('people.discardTitle') })).toBeTruthy()
    expect(discardUnreadablePeople).not.toHaveBeenCalled() // the offer alone removes nothing
    fireEvent.click(screen.getByRole('button', { name: en('common.cancel') }))
    expect(screen.queryByRole('heading', { name: en('people.discardTitle') })).toBeNull()
    expect(discardUnreadablePeople).not.toHaveBeenCalled()
  })

  it('a confirmed discard says so and reads the list again', async () => {
    readPeople.mockResolvedValueOnce({ unavailable: 'unreadable' }).mockResolvedValue({ list: [] })
    discardUnreadablePeople.mockResolvedValue({ ok: true, discarded: true })
    show()
    fireEvent.click(await screen.findByRole('button', { name: en('people.discardOffer') }))
    fireEvent.click(screen.getByRole('button', { name: en('people.discardAction') }))
    await screen.findByText(en('people.empty'))
    expect(discardUnreadablePeople).toHaveBeenCalledTimes(1)
    expect(toast.ok).toHaveBeenCalledWith(en('toast.peopleDiscarded'))
  })

  it('a discard that found nothing to let go of reloads and does not say it discarded', async () => {
    readPeople.mockResolvedValueOnce({ unavailable: 'unreadable' }).mockResolvedValue({ list: [{ id: 'p', name: 'Ana', address: 'u1x', memo: '', is_public: false }] })
    discardUnreadablePeople.mockResolvedValue({ ok: true, discarded: false })
    show()
    fireEvent.click(await screen.findByRole('button', { name: en('people.discardOffer') }))
    fireEvent.click(screen.getByRole('button', { name: en('people.discardAction') }))
    await screen.findByText('Ana')
    expect(toast.ok).not.toHaveBeenCalled()
    expect(toast.err).not.toHaveBeenCalled()
  })

  it('a discard that did not land says so and claims no success', async () => {
    readPeople.mockResolvedValue({ unavailable: 'unreadable' })
    discardUnreadablePeople.mockResolvedValue({ ok: false, error: 'storage failed' })
    show()
    fireEvent.click(await screen.findByRole('button', { name: en('people.discardOffer') }))
    fireEvent.click(screen.getByRole('button', { name: en('people.discardAction') }))
    await waitFor(() => expect(toast.err).toHaveBeenCalled())
    expect(toast.ok).not.toHaveBeenCalled()
  })

  it('a discard that put the list back says the list opened again, and discarded nothing', async () => {
    readPeople.mockResolvedValueOnce({ unavailable: 'unreadable' }).mockResolvedValue({ list: [{ id: 'p', name: 'Ana', address: 'u1x', memo: '', is_public: false }] })
    discardUnreadablePeople.mockResolvedValue({ ok: true, discarded: false, restored: true })
    show()
    fireEvent.click(await screen.findByRole('button', { name: en('people.discardOffer') }))
    fireEvent.click(screen.getByRole('button', { name: en('people.discardAction') }))
    await screen.findByText('Ana')
    expect(toast.ok).toHaveBeenCalledWith(en('toast.peopleRestored'))
    expect(toast.ok).not.toHaveBeenCalledWith(en('toast.peopleDiscarded'))
  })

  it('says why the list cannot be opened, and points the disabled register at the discard', async () => {
    readPeople.mockResolvedValue({ unavailable: 'unreadable' })
    show()
    await screen.findByRole('button', { name: en('people.discardOffer') })
    expect(screen.getByText(en('error.storageUnreadable'), { exact: false })).toBeTruthy()
    expect(screen.getByRole('button', { name: en('people.register') }).getAttribute('title')).toBe(en('people.registerDiscardFirst'))
    expect(screen.queryByText(en('people.holds'), { exact: false })).toBeNull()
    expect(screen.getByRole('button', { name: en('read.retry') }).className).toContain('ghost')
  })

  describe('for a keyboard and a screen reader', () => {
    const open = async () => {
      readPeople.mockResolvedValueOnce({ unavailable: 'unreadable' }).mockResolvedValue({ list: [] })
      show()
      const offer = await screen.findByRole('button', { name: en('people.discardOffer') })
      offer.focus()
      fireEvent.click(offer)
      return offer
    }
    it('the offer is described by its lead', async () => {
      readPeople.mockResolvedValue({ unavailable: 'unreadable' })
      show()
      const offer = await screen.findByRole('button', { name: en('people.discardOffer') })
      expect(document.getElementById(offer.getAttribute('aria-describedby')!)?.textContent).toBe(en('people.discardLead'))
    })
    it('the dialog is described by its body, and opens on Cancel', async () => {
      await open()
      const dialog = screen.getByRole('dialog', { name: en('people.discardTitle') })
      expect(dialog.getAttribute('aria-modal')).toBe('true')
      expect(document.getElementById(dialog.getAttribute('aria-describedby')!)?.textContent).toBe(en('people.discardBody'))
      expect(document.activeElement).toBe(screen.getByRole('button', { name: en('common.cancel') }))
    })
    it('Escape closes it and focus goes back to the offer', async () => {
      const offer = await open()
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(document.activeElement).toBe(offer)
    })
    it('after a confirmed discard focus is not left on the page', async () => {
      discardUnreadablePeople.mockResolvedValue({ ok: true, discarded: true })
      await open()
      fireEvent.click(screen.getByRole('button', { name: en('people.discardAction') }))
      await screen.findByText(en('people.empty'))
      await waitFor(() => expect(document.activeElement).not.toBe(document.body))
      expect(document.activeElement?.getAttribute('placeholder')).toBe(en('people.namePlaceholder'))
    })
    it('the offer is disabled while the discard runs', async () => {
      let done!: (v: unknown) => void
      discardUnreadablePeople.mockReturnValue(new Promise((r) => { done = r }))
      const offer = await open()
      fireEvent.click(screen.getByRole('button', { name: en('people.discardAction') }))
      await waitFor(() => expect((offer as HTMLButtonElement).disabled).toBe(true))
      done({ ok: false, error: 'storage failed' })
      await waitFor(() => expect((offer as HTMLButtonElement).disabled).toBe(false))
    })
    it('a failed discard leaves focus on the offer', async () => {
      discardUnreadablePeople.mockResolvedValue({ ok: false, error: 'storage failed' })
      const offer = await open()
      fireEvent.click(screen.getByRole('button', { name: en('people.discardAction') }))
      await waitFor(() => expect(toast.err).toHaveBeenCalled())
      await waitFor(() => expect(document.activeElement).toBe(offer))
    })
  })

  it('a read that only failed, or a locked vault, offers no discard', async () => {
    for (const unavailable of ['failed', 'locked'] as const) {
      readPeople.mockResolvedValue({ unavailable })
      show()
      await screen.findByText(en('people.unreadTitle'))
      expect(screen.queryByRole('button', { name: en('people.discardOffer') })).toBeNull()
      cleanup()
    }
  })
})
