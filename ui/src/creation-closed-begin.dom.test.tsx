// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { en } from './i18n/en'

// The rule is asked again where a vault starts, so a form that is somehow on screen starts nothing.
// The rule is a switch here only to get a form on screen first; in the app it has none.
const h = vi.hoisted(() => ({ closed: false, creationMin: vi.fn(async () => null), createVaultDkg: vi.fn(async () => ({ ok: false, error: 'x' })) }))
vi.mock('./create-rule', async (orig) => ({ ...(await orig<typeof import('./create-rule')>()), creationClosed: () => h.closed }))
vi.mock('./wasm-ready', () => ({ ensureWasm: async () => {} }))
vi.mock('./helper', async (orig) => ({ ...(await orig<typeof import('./helper')>()), coordinatorCreationMin: h.creationMin }))
vi.mock('./api', async (orig) => ({ ...(await orig<typeof import('./api')>()), createVaultDkg: h.createVaultDkg }))
const { default: NetVault } = await import('./screens/NetVault')
const { default: Ceremony } = await import('./screens/Ceremony')
const show = (ui: React.ReactNode) => render(<MemoryRouter><I18nProvider>{ui}</I18nProvider></MemoryRouter>)
afterEach(() => { cleanup(); vi.clearAllMocks(); h.closed = false })

for (const closed of [false, true]) {
  it(`the web start ${closed ? 'refuses while closed' : 'goes on when the rule allows it'}`, async () => {
    show(<NetVault />)
    fireEvent.click(screen.getByRole('checkbox'))
    h.closed = closed
    fireEvent.click(screen.getByRole('button', { name: /^generate invite$/i }))
    if (closed) await screen.findByText(en['creation.closed.title']!, { selector: '[role=alert]' })
    else await waitFor(() => expect(h.creationMin).toHaveBeenCalled())
    expect(h.creationMin).toHaveBeenCalledTimes(closed ? 0 : 1)
  })

  it(`the local start ${closed ? 'refuses while closed' : 'goes on when the rule allows it'}`, async () => {
    show(<Ceremony />)
    screen.getAllByPlaceholderText(en['ceremony.personNamePlaceholder']!).forEach((el, i) => fireEvent.change(el, { target: { value: ['Ana', 'Bia', 'Cid'][i] } }))
    fireEvent.click(screen.getByRole('button', { name: /invite the people/i }))
    fireEvent.click(screen.getByRole('checkbox'))
    h.closed = closed
    fireEvent.click(screen.getByRole('button', { name: /create vault now/i }))
    if (closed) await screen.findByRole('heading', { name: en['creation.closed.title']! })
    expect(h.createVaultDkg).toHaveBeenCalledTimes(closed ? 0 : 1)
  })
}
