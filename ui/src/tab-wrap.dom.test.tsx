// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { codeOf } from './source-scan'
import * as components from './components'

// #1293: what Tab does from an element the trap's list leaves out (a message focused by script,
// tabIndex={-1}) with nothing tabbable beyond it, decided once. Dialog and the signing sheet both
// asked it, each in its own words, so a change could reach only one of them.
const wrapTab = (components as Record<string, unknown>).wrapTab as
  ((e: KeyboardEvent, list: HTMLElement[], node: HTMLElement) => boolean) | undefined

function trap(html: string) {
  const node = document.createElement('div')
  node.tabIndex = -1
  node.innerHTML = html
  document.body.append(node)
  const list = Array.from(node.querySelectorAll<HTMLElement>(components.FOCUSABLE))
  return { node, list, el: (id: string) => node.querySelector<HTMLElement>('#' + id)! }
}
const tab = (shiftKey = false) => new KeyboardEvent('keydown', { key: 'Tab', shiftKey, cancelable: true })

afterEach(() => { document.body.innerHTML = '' })

describe('one rule for Tab past an untabbable element (#1293)', () => {
  it('is a function of components.tsx', () => {
    expect(wrapTab).toBeTypeOf('function')
  })

  it('Tab from a message after the last control wraps to the first', () => {
    const { node, list, el } = trap('<button id="a">A</button><button id="b">B</button><p id="m" tabindex="-1">Done</p>')
    el('m').focus()
    const e = tab()
    expect(wrapTab!(e, list, node)).toBe(true)
    expect(e.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(el('a'))
  })

  it('Shift+Tab from a message before the first control wraps to the last', () => {
    const { node, list, el } = trap('<p id="m" tabindex="-1">Read this</p><button id="a">A</button><button id="b">B</button>')
    el('m').focus()
    expect(wrapTab!(tab(true), list, node)).toBe(true)
    expect(document.activeElement).toBe(el('b'))
  })

  it('leaves the browser to move focus when a control lies beyond, in the direction of travel', () => {
    const { node, list, el } = trap('<button id="a">A</button><p id="m" tabindex="-1">Done</p><button id="b">B</button>')
    for (const shift of [false, true]) {
      el('m').focus()
      const e = tab(shift)
      expect(wrapTab!(e, list, node)).toBe(false)
      expect(e.defaultPrevented).toBe(false)
      expect(document.activeElement).toBe(el('m'))
    }
  })

  it('does not decide for a control in the list, or for the trap itself', () => {
    const { node, list, el } = trap('<button id="a">A</button><button id="b">B</button>')
    el('b').focus()
    expect(wrapTab!(tab(), list, node)).toBe(false)
    node.focus()
    expect(wrapTab!(tab(true), list, node)).toBe(false)
  })

  it('Dialog and the signing sheet both call it, and neither writes the rule itself', () => {
    for (const f of ['./components.tsx', './screens/SigningPanel.tsx']) {
      expect(codeOf(f), f).toMatch(/\bwrapTab\(e, f, node\)/)
    }
    expect(codeOf('./screens/SigningPanel.tsx')).not.toMatch(/compareDocumentPosition/)
    expect(codeOf('./components.tsx').match(/compareDocumentPosition/g) ?? []).toHaveLength(1)
  })
})
