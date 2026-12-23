import { test, expect, type Page } from '@playwright/test'

import { en } from '../src/i18n/en'

// New vaults are closed. Through the shipped bundle, every way in shows the closed state, no form is
// reachable, and no service is asked to start anything. The vaults that exist are covered by the
// specs that open, pay with and remove one; the last test here is a creation that stopped after its
// keys were made, whose Register button must still open the sealed share (conclude-registration.test.ts runs the
// registration itself).

const CODE = '0123456789ABCDEFGHJKMNPQRS'
const TITLE = 'Creating new vaults is closed'
let outside: string[]

test.beforeEach(async ({ page }) => {
  outside = []
  await page.addInitScript(() => localStorage.setItem('konclave.locale', 'en'))
  await page.route(/^(?!http:\/\/127\.0\.0\.1:4173)/, (r) => { outside.push(`${r.request().method()} ${r.request().url()}`); return r.abort() })
  page.on('websocket', (w) => outside.push(`WS ${w.url()}`))
})

async function noForm(page: Page) {
  await expect(page.getByRole('checkbox')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /create a vault|join by invite|generate invite|join the vault|join with the code|invite the people/i })).toHaveCount(0)
}
/** Nothing sideways: the closed state fits the narrowest phone. */
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)

for (const width of [320, 1280]) {
  for (const route of ['/vaults', '/net', '/create']) {
    test(`${route} at ${width}px says new vaults are closed and offers no form`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 })
      await page.goto(`/#${route}`)
      await expect(page.getByRole('heading', { name: TITLE })).toBeVisible()
      await expect(page.getByText(/Vaults that already exist keep working/)).toBeVisible()
      await noForm(page)
      expect(await fits(page)).toBeLessThanOrEqual(1)
      expect(outside.filter((r) => /^(POST|WS)/.test(r))).toEqual([])
    })
  }
}

for (const route of ['/#/vaults?join=', '/#/net?join=']) {
  test(`an invite link (${route}) says opening it created nothing, and closes`, async ({ page }) => {
    await page.goto(route + CODE)
    const dialog = page.getByRole('dialog', { name: TITLE })
    await expect(dialog).toContainText('Opening it created nothing on this device')
    await noForm(page)
    await expect.poll(() => page.evaluate(() => location.hash)).not.toContain('join=')
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    expect(outside.filter((r) => /^(POST|WS)/.test(r))).toEqual([])
  })
}

test('the reason opens the help at the test amounts entry', async ({ page }) => {
  await page.goto('/#/vaults')
  await page.getByRole('link', { name: 'Why new vaults are closed' }).click()
  await expect(page).toHaveURL(/#\/docs/)
  await expect(page.getByText(/Test amounts only\./).first()).toBeVisible()
})

test('importing a backup is still offered, and opens', async ({ page }) => {
  await page.goto('/#/vaults')
  await page.getByRole('button', { name: /import/i }).first().click()
  await expect(page.getByRole('dialog')).toBeVisible()
})

test('a vault whose keys were made before still offers to finish its registration', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('konclave.coord.mode', 'custom')
    localStorage.setItem('konclave.coord.url', 'https://coordinator.example')
    const req = indexedDB.open('konclave', 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('vaults')) db.createObjectStore('vaults', { keyPath: 'id' })
    }
    req.onsuccess = () => {
      const base = { governance: 'quorum', myName: 'A', creatorName: 'A', roster: ['A', 'B'], createdAt: 1, threshold: 2, total: 2, cp: 4, salt: new Uint8Array(16), iv: new Uint8Array(12), cipher: new Uint8Array(8) }
      const tx = req.result.transaction('vaults', 'readwrite')
      const s = tx.objectStore('vaults')
      s.put({ ...base, id: 'ab'.repeat(32), groupKey: 'ab'.repeat(32), name: 'Unfinished', address: '', pending: true, allSaved: true, coordinator: 'https://coordinator.example' })
    }
  })
  await page.goto('/#/vaults')
  await expect(page.getByRole('heading', { name: TITLE })).toBeVisible()
  await page.getByRole('button', { name: en['vaults.resumeButton'] }).click()
  await expect(page.getByText('This registers the vault with https://coordinator.example.')).toBeVisible()
  await page.getByPlaceholder(en['vaults.passphrase']!).fill('some passphrase')
  await page.getByRole('button', { name: en['vaults.resumeGo'], exact: true }).click()
  // the click reaches the sealed share: this record's is not real, so the answer is about the passphrase
  await expect(page.getByRole('alert').filter({ hasText: en['vaults.unlockWrong'] })).toBeVisible()
})
