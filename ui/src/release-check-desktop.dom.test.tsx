// @vitest-environment jsdom
// #605 step 3 on the desktop shell: the check the copy describes is the web one (VERIFY-WEB.md says the
// desktop is checked against SHA256SUMS instead), so neither the Settings section nor the unlock line
// shows there, the same way the host notice does not.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { I18nProvider } from './i18n'

vi.mock('./platform', async (orig) => ({ ...(await orig<typeof import('./platform')>()), isDesktop: true }))
const { ReleaseCheck, ReleaseLine } = await import('./release-check')
afterEach(cleanup)

describe('the release check on the desktop shell (#605)', () => {
  it('shows neither the section nor the unlock line', () => {
    const { container } = render(<I18nProvider><ReleaseCheck /><ReleaseLine /></I18nProvider>)
    expect(container.innerHTML).toBe('')
  })
})
