// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { I18nProvider } from './i18n'
import Hint from './Hint'

// An open explanation must not stay over the control a member moves to next (WCAG 2.4.11), and a
// native <details> neither closes on Escape nor when focus leaves it.
async function setup() {
  const r = render(<I18nProvider><Hint>Some text <a href="#x">a link inside</a></Hint><button>Next</button></I18nProvider>)
  const details = r.container.querySelector('details')!
  const summary = details.querySelector('summary')!
  // jsdom fires the toggle event a task later, as browsers do.
  await act(async () => { details.open = true; await new Promise((r) => setTimeout(r, 0)) })
  return { details, summary, link: details.querySelector('a')!, next: r.getByText('Next') }
}

describe('closing an open explanation', () => {
  afterEach(() => { cleanup(); document.querySelectorAll('[data-test-dialog]').forEach((n) => n.remove()) })
  it('closes on Escape from inside it, and hands focus back to its ?', async () => {
    const { details, summary, link } = await setup()
    link.focus()
    expect(fireEvent.keyDown(link, { key: 'Escape' })).toBe(false) // marked handled
    expect(details.open).toBe(false)
    expect(document.activeElement).toBe(summary)
  })
  it('closes on Escape from elsewhere (a click in Safari does not focus the ?) and leaves focus there', async () => {
    const { details, next } = await setup()
    next.focus()
    fireEvent.keyDown(next, { key: 'Escape' })
    expect(details.open).toBe(false)
    expect(document.activeElement).toBe(next)
  })
  it('closes when focus moves to a control outside it', async () => {
    const { details, summary, next } = await setup()
    fireEvent.blur(summary, { relatedTarget: next })
    expect(details.open).toBe(false)
  })
  it('stays open when focus moves inside it, or nowhere (a click on its own text)', async () => {
    const { details, summary, link } = await setup()
    fireEvent.blur(summary, { relatedTarget: link })
    expect(details.open).toBe(true)
    fireEvent.blur(summary, { relatedTarget: null })
    expect(details.open).toBe(true)
  })
  it('leaves other keys alone, and an Escape something else already handled', async () => {
    const { details, summary } = await setup()
    fireEvent.keyDown(summary, { key: 'Tab' })
    expect(details.open).toBe(true)
    summary.addEventListener('keydown', (e) => e.preventDefault())
    fireEvent.keyDown(summary, { key: 'Escape' })
    expect(details.open).toBe(true)
  })
  it('leaves an Escape to a dialog opened over it, and takes it inside one', async () => {
    const { details } = await setup()
    const dialog = document.body.appendChild(document.createElement('div'))
    dialog.setAttribute('role', 'dialog'); dialog.setAttribute('data-test-dialog', '')
    const field = dialog.appendChild(document.createElement('input'))
    field.focus()
    expect(fireEvent.keyDown(field, { key: 'Escape' })).toBe(true) // not taken
    expect(details.open).toBe(true)
    expect(document.activeElement).toBe(field)
    dialog.appendChild(document.body.firstElementChild!); fireEvent.keyDown(field, { key: 'Escape' })
    expect(details.open).toBe(false)
  })
})
