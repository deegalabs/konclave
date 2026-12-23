import { test, expect, type Page } from '@playwright/test'

// The test amounts notice on the two screens where a member meets the vault's money: the Dashboard
// and the Receive page, rendered for real in both languages. Shown for a vault whose record carries
// no network (every web vault) and for a mainnet one; a testnet vault shows none.

const VAULT_ID = 'a'.repeat(64)

async function open(page: Page, route: string, locale: string, network?: string) {
  await page.addInitScript(([id, loc]) => {
    localStorage.setItem('konclave.locale', loc!)
    localStorage.setItem('konclave.selectedVault', id!)
  }, [VAULT_ID, locale])
  await page.route('**/api/**', (r) => r.fulfill({ json: {} }))
  await page.route('**/api/health**', (r) => r.fulfill({ json: { status: 'ok', name: 'k', version: 'e2e' } }))
  await page.route(/\/api\/vault(\?|$)/, (r) =>
    r.fulfill({
      json: {
        vault: {
          id: VAULT_ID, name: 'V', threshold: 2, total: 3, members: 1, member_list: [{ name: 'A' }],
          group_pubkey: 'ab'.repeat(32), orchard_address: 'u1demo', ...(network ? { network } : {}),
        },
      },
    }),
  )
  const read = page.waitForResponse(/\/api\/vault(\?|$)/)
  await page.goto(`/#${route}`)
  await read
}

for (const route of ['/dashboard', '/receive']) {
  for (const [locale, text] of [
    ['en', 'move the rest out now with a normal payment to an ordinary single-signature shielded wallet'],
    ['pt-BR', 'tire o resto agora com um pagamento normal para uma carteira blindada comum'],
  ] as const) {
    test(`${route} shows the notice in ${locale}`, async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 800 })
      await open(page, route, locale)
      const note = page.locator('.dash-testonly')
      await expect(note).toHaveCount(1)
      await expect(note).toContainText(text)
      await expect(note.getByRole('button')).toHaveCount(0)
      if (route === '/receive') {
        // It does not touch the address card under it.
        const a = (await note.boundingBox())!
        const b = (await page.locator('.rcv-grid').boundingBox())!
        expect(b.y - (a.y + a.height)).toBeGreaterThanOrEqual(12)
      }
    })
  }
  test(`${route} shows it on a mainnet vault and not on a testnet one`, async ({ page, context }) => {
    await open(page, route, 'en', 'main')
    await expect(page.locator('.dash-testonly')).toHaveCount(1)
    const other = await context.newPage()
    await open(other, route, 'en', 'test')
    // The screen rendered for this vault, so the absence below is not a page that never loaded.
    await expect(other.locator(route === '/receive' ? '.rcv-grid' : 'h1').first()).toBeVisible()
    await expect(other.locator('.dash-testonly')).toHaveCount(0)
  })
}
