import { test, expect, type Page } from '@playwright/test'

// The `?` explanations in Settings, on a phone: an open one stays inside the screen. Each opens to
// the right of its `?`, so a `?` far enough right used to push the box past the right edge, where its
// text was cut off and the page scrolled sideways.

const VAULT = { id: 'demo', name: 'Tesouraria Comum', threshold: 2, total: 2, members: 2, member_list: [], locked: false }

async function seed(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('konclave.locale', 'en')
    localStorage.setItem('konclave.vault', 'demo')
    const req = indexedDB.open('konclave', 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('vaults')) db.createObjectStore('vaults', { keyPath: 'id' })
    }
    req.onsuccess = () => {
      const tx = req.result.transaction('vaults', 'readwrite')
      tx.objectStore('vaults').put({
        id: 'demo', name: 'Tesouraria Comum', governance: 'quorum', myName: 'Ana', roster: ['Ana', 'Bia'],
        groupKey: 'ab'.repeat(32), address: 'u1demo', createdAt: Date.now(), threshold: 2, total: 2,
      })
    }
  })
  const json = (body: unknown) => (r: { fulfill: (o: { json: unknown }) => unknown }) => r.fulfill({ json: body })
  // Most general first: Playwright gives precedence to the last matching route.
  await page.route('**/api/**', json({}))
  await page.route('**/api/health**', json({ status: 'ok', name: 'konclave', version: 'e2e' }))
  await page.route('**/api/vault**', json({ vault: VAULT }))
  await page.route('**/api/vaults**', json({ vaults: [VAULT] }))
}

test.describe('an open explanation on a phone', () => {
  test.use({ hasTouch: true, isMobile: true })
  for (const width of [320, 360]) {
    test(`stays inside the screen at ${width}px, for every one in Settings`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 })
      await seed(page)
      await page.goto('/#/settings')
      const hints = page.locator('details.hintbox')
      await expect(hints.first()).toBeVisible()
      const n = await hints.count()
      expect(n).toBeGreaterThanOrEqual(2)
      const firstX: number[] = []
      for (let i = 0; i < n; i++) {
        const hint = hints.nth(i)
        await hint.locator('summary').scrollIntoViewIfNeeded()
        await hint.locator('summary').tap()
        const body = hint.locator('.hintbox-body')
        await expect(body).toBeVisible()
        // Polled: the box is placed when the browser reports it open, a moment after the tap.
        await expect.poll(async () => { const b = (await body.boundingBox())!; return b.x + b.width }, { message: `hint ${i} right edge` })
          .toBeLessThanOrEqual(width - 8 + 0.5)
        expect((await body.boundingBox())!.x, `hint ${i} left edge`).toBeGreaterThanOrEqual(8 - 0.5)
        firstX.push((await body.boundingBox())!.x)
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `hint ${i} page width`).toBe(true)
        await hint.locator('summary').tap()
        await expect(body).toBeHidden()
      }
      // Opened a second time, a box that had to move lands in the same place, not moved twice.
      const last = hints.nth(n - 1)
      const lastBody = last.locator('.hintbox-body')
      await last.locator('summary').tap()
      // Let the toggle event and its re-render land before reading, or a box that jumps back over the
      // edge a moment later would still pass.
      await page.evaluate(() => new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(r)), 50)))
      await expect.poll(async () => { const b = (await lastBody.boundingBox())!; return b.x + b.width }, { message: 'reopened right edge' })
        .toBeLessThanOrEqual(width - 8 + 0.5)
      expect((await lastBody.boundingBox())!.x, 'reopened in the same place').toBeCloseTo(firstX[n - 1], 0)
    })
  }
})

// With the keyboard, an open explanation used to stay over the control after its `?` (on a phone,
// the Export button sits right under it), so Tab moved focus to something nobody could see.
test.describe('an open explanation and the keyboard', () => {
  for (const width of [320, 768]) {
    test(`gets out of the way of the next control at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 })
      await seed(page)
      await page.goto('/#/settings')
      const hints = page.locator('details.hintbox')
      await expect(hints.first()).toBeVisible()
      const n = await hints.count()
      for (let i = 0; i < n; i++) {
        const hint = hints.nth(i)
        await hint.locator('summary').focus()
        await page.keyboard.press('Enter')
        await expect(hint.locator('.hintbox-body')).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(hint.locator('.hintbox-body'), `hint ${i} Escape`).toBeHidden()
        await expect(hint.locator('summary'), `hint ${i} focus back`).toBeFocused()
        await page.keyboard.press('Enter')
        await expect(hint.locator('.hintbox-body')).toBeVisible()
        await page.keyboard.press('Tab')
        await expect(hint.locator('.hintbox-body'), `hint ${i} Tab away`).toBeHidden()
      }
    })
  }
})
