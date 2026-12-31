// Story 8.1 formatPrice rows, Story 8.4 Locked panel matrix in real Chrome (Supabase mocked by route interception). `npm run check:plans`. Needs Google Chrome.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'
import { formatPrice } from '../src/domain/format.ts'

assert.equal(formatPrice(500000, 'NPR'), 'Rs 5,000')
assert.equal(formatPrice(15000000, 'NPR'), 'Rs 1,50,000')
assert.equal(formatPrice(500050, 'NPR'), 'Rs 5,000.50')
assert.equal(formatPrice(500005, 'NPR'), 'Rs 5,000.05')
assert.equal(formatPrice(99900, 'NPR'), 'Rs 999')
assert.equal(formatPrice(100000, 'NPR'), 'Rs 1,000')
assert.equal(formatPrice(1000000000, 'NPR'), 'Rs 1,00,00,000')
assert.equal(formatPrice(500000, 'USD'), 'USD 5,000')
assert.equal(formatPrice(150000000, 'USD'), 'USD 1,500,000')

// --- Elsewhere: no upgrade prompt or price anywhere but the Locked panel and Settings -> Overlay (and the custom template sheet, Settings -> Graphics).
const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]))
for (const f of walk('src/features').filter((f) => /\.tsx$/.test(f))) {
  const src = readFileSync(f, 'utf8')
  if (/Unlock for this Season/.test(src)) assert.ok(/plans\/LockedPanel\.tsx$/.test(f), `${f} shows an upgrade prompt`)
  if (/formatPrice|prices\(/.test(src)) assert.ok(/plans\/(LockedPanel|CustomTemplateSheet)\.tsx$/.test(f), `${f} shows a price`)
}

const SUPA = 'https://fake.supabase.co'
const ME = '00000000-0000-4000-8000-000000000001'
const T = '22222222-0000-4000-8000-000000000001'
const S = `${T.slice(0, -1)}9`
const P = '33333333-0000-4000-8000-000000000001'
const KEY = 'k3y-AbC_123456789012345678901234567890123'
const outDir = 'node_modules/.plans-dist'
Object.assign(process.env, { VITE_SUPABASE_URL: SUPA, VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fake' })
delete process.env.VITE_TURNSTILE_SITE_KEY
delete process.env.VITE_APP_URL
await build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } })
const server = await preview({ logLevel: 'silent', build: { outDir }, preview: { port: 4188 } })
const base = server.resolvedUrls.local[0].replace(/\/$/, '')
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const exp = Math.floor(Date.now() / 1000) + 3600
const jwt = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: ME, email: 'org@example.com', exp, role: 'authenticated', aud: 'authenticated' })}.sig`
const session = { access_token: jwt, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: 'rt',
  user: { id: ME, aud: 'authenticated', role: 'authenticated', email: 'org@example.com', email_confirmed_at: '2026-11-08T00:00:00Z', app_metadata: {}, user_metadata: {}, identities: [{ id: 'i1' }], created_at: '2026-11-08T00:00:00Z' } }
const tournament = { id: T, name: 'Gulmi Cup', brand_primary: '#0a1a3f', brand_secondary: '#f58220', logo_path: null, version: 1, season: [{ id: S, number: 7, status: 'started', setup_step: 7, version: 1 }] }
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }
const browser = await chromium.launch({ channel: 'chrome' })

async function fresh() {
  const mock = { paid: false, status: 'pending', starts: 0, posted: 0, khaltiStarts: 0, custom: 'none', lastStart: null, configured: { esewa: true, khalti: false } }
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 360, height: 740 } })
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort())
  const json = (route, data) => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(data) })
  await context.route(`${SUPA}/auth/v1/**`, (route) => (route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers: cors }) : json(route, session)))
  await context.route(`${SUPA}/functions/v1/pay-esewa/start`, (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    mock.starts++
    return json(route, { ok: true, url: 'https://esewa.test/form', fields: { amount: '5000' } })
  })
  for (const p of ['esewa', 'khalti']) {
    await context.route(`${SUPA}/functions/v1/pay-${p}/configured`, (route) => (route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers: cors }) : json(route, { configured: mock.configured[p] })))
  }
  await context.route(`${SUPA}/functions/v1/pay-khalti/start`, (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    mock.khaltiStarts++
    return json(route, { ok: true, url: 'https://khalti.test/pay?pidx=P1' })
  })
  await context.route('https://khalti.test/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Khalti</p>' }))
  await context.route('https://esewa.test/**', (route) => { mock.posted++; return route.fulfill({ status: 200, contentType: 'text/html', body: '<p>eSewa</p>' }) })
  await context.route(`${SUPA}/rest/v1/**`, async (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    const path = new URL(req.url()).pathname
    if (path === '/rest/v1/tournament') return json(route, [tournament])
    if (path === '/rest/v1/rpc/server_now') return json(route, new Date().toISOString())
    if (path === '/rest/v1/rpc/overlay_link') return json(route, { key: KEY, paid: mock.paid })
    if (path === '/rest/v1/custom_template' && mock.custom === 'error') return route.fulfill({ status: 500, headers: cors, body: '' })
    if (path === '/rest/v1/custom_template') return json(route, mock.custom === 'none' ? [] : [{ status: mock.custom }])
    if (path === '/rest/v1/rpc/start_payment') mock.lastStart = req.postDataJSON()
    if (path === '/rest/v1/rpc/start_payment') return json(route, { ok: true, code: null, payment_id: P })
    if (path === '/rest/v1/price') return json(route, [{ product: 'paid_season', amount_paisa: 500000, currency: 'NPR' }, { product: 'custom_template', amount_paisa: 800000, currency: 'NPR' }])
    if (path === '/rest/v1/season') return json(route, [{ id: S, number: 7 }])
    if (path === '/rest/v1/payment') return json(route, [{ status: mock.status, tournament_id: T }])
    return req.method() === 'GET' ? json(route, []) : json(route, { ok: true, code: null, message: 'Done.' })
  })
  await context.routeWebSocket(/\/realtime\/v1\/websocket/, (ws) => ws.onMessage(() => {}))
  await context.addInitScript((v) => localStorage.setItem('sb-fake-auth-token', v), JSON.stringify(session))
  return { context, mock, page: await context.newPage() }
}
const text = (page, t, o = {}) => page.getByText(t, { exact: true, ...o })

try {
  // --- Free: the panel with the price, one 48 px Primary, decorative lock; Paid shows none of it.
  {
    const { context, page } = await fresh()
    await page.goto(`${base}/t/${T}/settings/overlay`)
    await text(page, 'Rs 5,000').waitFor()
    await text(page, 'Overlay for OBS and PRISM').waitFor()
    await text(page, `No "Made with" mark on this Season's Graphics`).waitFor()
    const unlock = page.getByRole('button', { name: 'Unlock for this Season', exact: true })
    assert.ok((await unlock.boundingBox()).height >= 48)
    assert.equal(await page.locator('svg[aria-hidden=true]').count() > 0, true)
    assert.equal(await page.getByRole('button', { name: 'Copy Overlay link' }).count(), 0)
    assert.ok(!(await page.content()).includes(KEY))
    // --- Keyboard reachable.
    await page.keyboard.press('Tab')
    for (let i = 0; i < 6 && !(await unlock.evaluate((e) => e === document.activeElement)); i++) await page.keyboard.press('Tab')
    assert.ok(await unlock.evaluate((e) => e === document.activeElement), 'Unlock not reachable by keyboard')
    await context.close()
  }
  // --- Pay: a double tap starts one payment and the browser leaves for eSewa.
  {
    const { context, mock, page } = await fresh()
    await page.goto(`${base}/t/${T}/settings/overlay`)
    const unlock = page.getByRole('button', { name: 'Unlock for this Season', exact: true })
    await unlock.waitFor()
    await unlock.evaluate((e) => { e.click(); e.click() })
    await page.waitForURL('https://esewa.test/form')
    assert.equal(mock.starts, 1)
    assert.equal(mock.posted, 1)
    await context.close()
  }
  // --- Both configured: Unlock opens the choice; "Pay with Khalti" starts the Khalti payment and the browser leaves for its page.
  {
    const { context, mock, page } = await fresh()
    mock.configured.khalti = true
    await page.goto(`${base}/t/${T}/settings/overlay`)
    await page.getByRole('button', { name: 'Unlock for this Season', exact: true }).click()
    await page.getByRole('button', { name: 'Pay with eSewa', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Pay with Khalti', exact: true }).click()
    await page.waitForURL('https://khalti.test/**')
    assert.deepEqual([mock.khaltiStarts, mock.starts], [1, 0])
    await context.close()
  }
  // --- Only Khalti configured: no choice, Unlock pays with Khalti.
  {
    const { context, mock, page } = await fresh()
    mock.configured = { esewa: false, khalti: true }
    await page.goto(`${base}/t/${T}/settings/overlay`)
    await page.getByRole('button', { name: 'Unlock for this Season', exact: true }).click()
    await page.waitForURL('https://khalti.test/**')
    assert.deepEqual([mock.khaltiStarts, mock.starts], [1, 0])
    await context.close()
  }
  // --- None configured: "Payments aren't set up yet." and no button.
  {
    const { context, page } = await fresh()
    await page.route(/functions\/v1\/pay-esewa\/configured/, (route) => route.fulfill({ status: 404, headers: cors, body: '' })) // not deployed counts as not configured
    await page.goto(`${base}/t/${T}/settings/overlay`)
    await text(page, "Payments aren't set up yet.").waitFor()
    assert.equal(await page.getByRole('button', { name: /Unlock for this Season|Pay with/ }).count(), 0)
    await context.close()
  }
  // --- A failed /configured read: "Couldn't check", a retry that works, no payment button meanwhile.
  {
    const { context, page } = await fresh()
    let fail = true
    await page.route(/functions\/v1\/pay-esewa\/configured/, (route) => (fail ? route.fulfill({ status: 500, headers: cors, body: '' }) : route.fallback()))
    await page.goto(`${base}/t/${T}/settings/overlay`)
    await text(page, "Couldn't check the payment options.").waitFor()
    assert.equal(await page.getByRole('button', { name: 'Unlock for this Season' }).count(), 0)
    fail = false
    await page.getByRole('button', { name: 'Check the payment options again', exact: true }).click()
    await page.getByRole('button', { name: 'Unlock for this Season', exact: true }).waitFor()
    await context.close()
  }
  // --- Pending, then confirmed: waiting text (polite), then Season 7 text with the link and Edit layout.
  {
    const { context, mock, page } = await fresh()
    await page.goto(`${base}/t/${T}/settings/overlay?payment=${P}`)
    const wait = text(page, 'Waiting for the payment to confirm.')
    await wait.waitFor()
    assert.equal(await wait.getAttribute('role'), 'status')
    assert.equal(await page.getByRole('button', { name: 'Unlock for this Season' }).count(), 0, 'a second payment could start while pending')
    mock.paid = true
    mock.status = 'confirmed'
    const done = text(page, 'Season 7 is on the Paid tier.')
    await done.waitFor({ timeout: 8000 })
    assert.equal(await done.getAttribute('role'), 'status')
    await page.getByRole('button', { name: 'Copy Overlay link', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Edit design and layout', exact: true }).waitFor()
    await context.close()
  }
  // --- Failed: assertive text and "Try the payment again", which pays again.
  {
    const { context, mock, page } = await fresh()
    mock.status = 'failed'
    await page.goto(`${base}/t/${T}/settings/overlay?payment=${P}`)
    const bad = text(page, "Payment didn't go through. Nothing was charged to this Season.")
    await bad.waitFor()
    assert.equal(await bad.getAttribute('role'), 'alert')
    await page.getByRole('button', { name: 'Try the payment again', exact: true }).click()
    await page.waitForURL('https://esewa.test/form')
    assert.equal(mock.starts, 1)
    await context.close()
  }
  // --- Reversed: treated as failed, so the Organiser can pay again.
  {
    const { context, mock, page } = await fresh()
    mock.status = 'reversed'
    await page.goto(`${base}/t/${T}/settings/overlay?payment=${P}`)
    await text(page, "Payment didn't go through. Nothing was charged to this Season.").waitFor()
    await page.getByRole('button', { name: 'Try the payment again', exact: true }).waitFor()
    await context.close()
  }
  // --- Still pending after 2 minutes: "Still waiting", "Check the payment again" and "Unlock for this Season" (the server reuses the pending row).
  {
    const { context, page } = await fresh()
    await page.clock.install()
    await page.goto(`${base}/t/${T}/settings/overlay?payment=${P}`)
    await text(page, 'Waiting for the payment to confirm.').waitFor()
    const slow = text(page, 'Still waiting. You can leave this page; it updates when the payment confirms.')
    for (let i = 0; i < 60 && !(await slow.isVisible()); i++) {
      await page.clock.runFor(3000)
      await page.waitForTimeout(40)
    }
    await slow.waitFor({ timeout: 2000 })
    await page.getByRole('button', { name: 'Check the payment again', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Unlock for this Season', exact: true }).waitFor()
    await context.close()
  }
  // --- Offline: Unlock disabled with its reason beneath; nothing is queued.
  {
    const { context, mock, page } = await fresh()
    await page.goto(`${base}/t/${T}/settings/overlay`)
    const unlock = page.getByRole('button', { name: 'Unlock for this Season', exact: true })
    await unlock.waitFor()
    await context.setOffline(true)
    await text(page, 'Connect to the internet to pay.').waitFor()
    assert.equal(await unlock.isDisabled(), true)
    assert.equal(mock.starts, 0)
    await context.close()
  }
  // --- Custom template (Story 8.7): Settings -> Graphics, Free tier. One sheet with the price and a brief; Pay stays disabled until there is a brief.
  {
    const { context, mock, page } = await fresh()
    await page.goto(`${base}/t/${T}/settings/graphics`)
    const get = page.getByRole('button', { name: 'Get a custom template', exact: true })
    await get.click()
    assert.equal(await page.locator('dialog[open]').count(), 1)
    await text(page, 'Rs 8,000').waitFor()
    const pay = page.getByRole('button', { name: 'Pay for the custom template', exact: true })
    await page.getByRole('button', { name: 'Cancel', exact: true }).waitFor()
    await text(page, 'Write a brief to pay.').waitFor()
    assert.equal(await pay.isDisabled(), true)
    assert.ok((await page.getByRole('button', { name: 'Cancel', exact: true }).boundingBox()).height >= 48)
    await page.getByLabel('Brief').fill('Red and gold, bold')
    await pay.click()
    await page.waitForURL('https://esewa.test/form')
    assert.deepEqual([mock.starts, mock.lastStart.product, mock.lastStart.brief, mock.lastStart.provider], [1, 'custom_template', 'Red and gold, bold', 'esewa'])
    await context.close()
  }
  // --- Custom template with both providers: the choice, then Khalti. Cancel closes the sheet and the button is back.
  {
    const { context, mock, page } = await fresh()
    mock.configured.khalti = true
    await page.goto(`${base}/t/${T}/settings/graphics`)
    await page.getByRole('button', { name: 'Get a custom template', exact: true }).click()
    await page.getByLabel('Brief').fill('Green')
    await page.getByRole('button', { name: 'Pay for the custom template', exact: true }).click()
    await page.getByRole('button', { name: 'Pay with eSewa', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Pay with Khalti', exact: true }).click()
    await page.waitForURL('https://khalti.test/**')
    assert.deepEqual([mock.khaltiStarts, mock.starts, mock.lastStart.product], [1, 0, 'custom_template'])
    await context.close()
  }
  {
    const { context, page } = await fresh()
    await page.goto(`${base}/t/${T}/settings/graphics`)
    await page.getByRole('button', { name: 'Get a custom template', exact: true }).click()
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await page.getByRole('button', { name: 'Get a custom template', exact: true }).waitFor()
    assert.equal(await page.locator('dialog[open]').count(), 0)
    await context.close()
  }
  // --- Requested: "Custom template: in progress", no button, and the 5 standard Templates unchanged.
  {
    const { context, mock, page } = await fresh()
    mock.custom = 'in_progress'
    await page.goto(`${base}/t/${T}/settings/graphics?payment=${P}`)
    const st = text(page, 'Custom template: in progress')
    await st.waitFor()
    assert.equal(await st.getAttribute('role'), 'status')
    assert.equal(await page.getByRole('button', { name: 'Get a custom template' }).count(), 0)
    assert.equal(await page.locator('section[data-template]').count(), 19)
    await context.close()
  }
  // --- A failed status read is unknown, not "none": no Get button, a way to check again.
  {
    const { context, mock, page } = await fresh()
    mock.custom = 'error'
    await page.goto(`${base}/t/${T}/settings/graphics`)
    await text(page, "Couldn't check the custom template.").waitFor()
    assert.equal(await page.getByRole('button', { name: 'Get a custom template' }).count(), 0)
    mock.custom = 'none'
    await page.getByRole('button', { name: 'Check the custom template again', exact: true }).click()
    await page.getByRole('button', { name: 'Get a custom template', exact: true }).waitFor()
    await context.close()
  }
  // --- Back from a failed payment: the alert, and the button to ask again.
  {
    const { context, mock, page } = await fresh()
    mock.status = 'failed'
    await page.goto(`${base}/t/${T}/settings/graphics?payment=${P}`)
    await text(page, "Payment didn't go through. Nothing was charged to this Tournament.").waitFor()
    await page.getByRole('button', { name: 'Get a custom template', exact: true }).waitFor()
    await context.close()
  }
  // --- Both themes and 200% text: no horizontal scroll, every button 48 px, text contrast on the page's own tokens already checked by check:a11y.
  for (const scheme of ['light', 'dark']) {
    const { context, page } = await fresh()
    await page.emulateMedia({ colorScheme: scheme })
    await page.goto(`${base}/t/${T}/settings/overlay`)
    await text(page, 'Rs 5,000').waitFor()
    await page.evaluate(() => (document.documentElement.style.fontSize = '200%'))
    const r = await page.evaluate(() => ({
      wide: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      small: [...document.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().height < 48).length,
    }))
    assert.deepEqual(r, { wide: false, small: 0 }, `${scheme} at 200%`)
    await context.close()
  }
} finally {
  await browser.close()
  await server.close()
}
console.log('ok')
