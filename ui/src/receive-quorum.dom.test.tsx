// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom'
import { I18nProvider } from './i18n'
import { codeOf } from './source-scan'
vi.mock('./toast', () => ({ useToast: () => ({ ok() {}, warn() {}, err() {}, info() {} }) }))

// #1282: Add funds says the vault quorum on the compare card, from the vault it already loaded.
const getVault = vi.hoisted(() => vi.fn())
vi.mock('./api', async (orig) => ({ ...(await orig<typeof import('./api')>()), getVault, getSelectedVault: () => 'v', IS_NET: false }))

const { default: Receive } = await import('./screens/Receive')

describe('the compare card on Add funds', () => {
  beforeEach(() => { localStorage.setItem('konclave.locale', 'en') })
  afterEach(() => { cleanup(); localStorage.clear() })

  it('says the quorum of the vault it shows', async () => {
    getVault.mockResolvedValue({ id: 'v', name: 'Caixa', threshold: 2, total: 3, members: 3, member_list: [], group_pubkey: 'v', address_gate: 'compare', viewing_code: 'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE' })
    render(<MemoryRouter><I18nProvider><Routes><Route element={<Outlet context={{ locked: false, unlockNonce: 0, live: true }} />}><Route path="/" element={<Receive />} /></Route></Routes></I18nProvider></MemoryRouter>)
    expect(await screen.findByText('Quorum 2 of 3.')).toBeTruthy()
  })
})

// The code check shows the rule the code was computed over: the ceremony's own config, kept with the
// code when it arrives, at both places the check is drawn (audit of #1282).
describe('the code check on the creation screen', () => {
  it('takes the quorum from the config the code was computed over', () => {
    const src = codeOf('./screens/NetVault.tsx')
    expect(src).toMatch(/setCode\(\{ code: c, names, quorum: cer\.config\?\.t \?\? 0, total: cer\.config\?\.n \?\? 0,/)
    expect(src.match(/<CodeCheck code=\{code\.code\} names=\{code\.names\} quorum=\{code\.quorum\} total=\{code\.total\}/g)).toHaveLength(2)
  })
})
