// TB-2 Template editor check: the hidden /admin/templates routes (platform admins only, linked from nowhere), the list and "Create new design" (key rule in words),
// the editor's canvas (the real Designed renderer with sample data), keyboard-only and pointer moves, blocks kept inside the canvas, the overlap warning, hide/show,
// background image (resized WebP under platform/backgrounds/, dim, refused upload), save with the expected version, conflict, offline, unsaved-changes prompt,
// both themes, 200% text and reduced motion. Supabase is mocked by route interception; the app is built with a fake Supabase URL into node_modules/.templates-dist.
// `npm run check:templates`. Needs Google Chrome.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'

const SUPA = 'https://fake.supabase.co'
const ME = '00000000-0000-4000-8000-000000000001'
const outDir = 'node_modules/.templates-dist'
Object.assign(process.env, { VITE_SUPABASE_URL: SUPA, VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fake' })
delete process.env.VITE_TURNSTILE_SITE_KEY
delete process.env.VITE_APP_URL
await build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } })
const server = await preview({ logLevel: 'silent', build: { outDir }, preview: { port: 4207 } })
const base = server.resolvedUrls.local[0].replace(/\/$/, '')

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
function session() {
  const exp = Math.floor(Date.now() / 1000) + 3600
  const email = 'founder@example.com'
  const jwt = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: ME, email, exp, role: 'authenticated', aud: 'authenticated' })}.sig`
  const user = { id: ME, aud: 'authenticated', role: 'authenticated', email, email_confirmed_at: '2026-11-08T00:00:00Z', app_metadata: {}, user_metadata: {}, identities: [{ id: 'i1' }], created_at: '2026-11-08T00:00:00Z' }
  return { access_token: jwt, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: 'rt', user }
}
const lum = ([r, g, b]) => [r, g, b].map((v) => v / 255).map((s) => (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0)
const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)
const rgb = (s) => s.match(/[\d.]+/g).slice(0, 3).map(Number)

const text = (x, y, w, align = 'center') => ({ x, y, w, visible: true, align })
const plain = (x, y, w) => ({ x, y, w, visible: true })
const LAYOUT = {
  version: 1, background: { fill: 'primary', image: false, dim: 0 },
  blocks: { logo: plain(45.5, 4, 9), tournament: text(10, 12, 80), round: text(8, 17.5, 84), home: plain(3, 27, 27), score: text(30, 30, 40), away: plain(70, 27, 27),
    goals: text(8, 52, 84), when: text(8, 82, 84), sponsors: plain(8, 89, 84) },
}

const browser = await chromium.launch({ channel: 'chrome' })
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }

/** mock.designs: the stored designs; mock.answers.save_template_design: answers to give first; mock.calls: every command body; mock.uploads: Storage uploads. */
async function fresh({ admin = true, designs = [], requests = [], viewport = { width: 1100, height: 1000 } } = {}) {
  const mock = { admin, designs: [...designs], requests: requests.map((r) => ({ ...r })), answers: {}, calls: [], uploads: [], storage: [], down: false }
  const context = await browser.newContext({ serviceWorkers: 'block', viewport })
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort())
  const json = (route, data) => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(data) })
  await context.route(`${SUPA}/auth/v1/**`, (route) => route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers: cors }) : json(route, session()))
  await context.route(`${SUPA}/storage/v1/**`, (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    if (mock.down) return route.abort('internetdisconnected')
    // The saved picture is read from its public URL.
    if (req.method() === 'GET') return route.fulfill({ status: 200, headers: cors, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') })
    const path = decodeURIComponent(new URL(req.url()).pathname.replace('/storage/v1/object/tournament-assets/', ''))
    const fail = mock.storage.shift()
    if (fail) return route.fulfill({ status: fail[0], headers: cors, contentType: 'application/json', body: JSON.stringify({ statusCode: fail[1], error: 'Unauthorized', message: 'new row violates row-level security policy' }) })
    mock.uploads.push({ path, upsert: req.headers()['x-upsert'], bytes: req.postDataBuffer() })
    return json(route, { Key: `tournament-assets/${path}`, Id: crypto.randomUUID() })
  })
  await context.route(`${SUPA}/rest/v1/**`, (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    if (mock.down) return route.abort('internetdisconnected')
    const path = new URL(req.url()).pathname
    if (path === '/rest/v1/rpc/server_now') return json(route, new Date().toISOString())
    if (path === '/rest/v1/rpc/am_platform_admin') return json(route, mock.admin)
    if (path === '/rest/v1/rpc/template_designs') return json(route, mock.admin ? mock.designs : [])
    if (path === '/rest/v1/rpc/template_requests') return json(route, mock.admin ? mock.requests : [])
    if (!req.postData()) return json(route, [])
    const a = JSON.parse(req.postData())
    const cmd = path.replace('/rest/v1/rpc/', '')
    mock.calls.push({ ...a, cmd })
    const given = mock.answers[cmd]?.shift()
    if (given) return json(route, given)
    if (cmd === 'save_template_design') {
      const i = mock.designs.findIndex((d) => d.key === a.key)
      const version = (mock.designs[i]?.version ?? 0) + 1
      const row = { key: a.key, name: a.name, layout: a.layout, background_path: a.background_path, version }
      if (i < 0) mock.designs.push(row)
      else mock.designs[i] = row
      return json(route, { ok: true, code: null, message: 'Design saved.', version })
    }
    if (cmd === 'deliver_template_design') {
      const r = mock.requests.find((x) => x.tournament_id === a.tournament_id)
      if (!r) return json(route, { ok: false, code: 'not_entitled', message: 'x' })
      Object.assign(r, { status: 'delivered', template_key: a.key, delivered_at: r.delivered_at ?? '2026-12-03T05:00:00Z' })
      return json(route, { ok: true, code: null, message: 'Design delivered.' })
    }
    return json(route, { ok: true, code: null, message: 'Done.' })
  })
  await context.routeWebSocket(/\/realtime\/v1\/websocket/, (ws) => ws.onMessage(() => {}))
  await context.addInitScript((v) => localStorage.setItem('sb-fake-auth-token', v), JSON.stringify(session()))
  const page = await context.newPage()
  await page.emulateMedia({ colorScheme: 'light' })
  return { context, mock, page }
}

const button = (page, name) => page.getByRole('button', { name, exact: true })
const calls = (mock, name) => mock.calls.filter((c) => c.cmd === name)
const until = async (page, fn, what, ms = 8000) => {
  for (const t = Date.now(); !(await fn()); await page.waitForTimeout(50)) if (Date.now() - t > ms) assert.fail(`timed out: ${what}`)
}
const design = (extra = {}) => ({ key: 'tsl-bold', name: 'TSL Bold', layout: LAYOUT, background_path: null, version: 1, ...extra })
const open = async (page, key = 'tsl-bold') => {
  await page.goto(`${base}/admin/templates/${key}`)
  await page.locator('[data-block=score]').waitFor()
  await button(page, 'Save design').waitFor()
}
const box = (page, k) => page.locator(`[data-block=${k}]`).evaluate((e) => {
  const s = e.parentElement.getBoundingClientRect()
  const r = e.getBoundingClientRect()
  return { x: ((r.left - s.left) / s.width) * 100, y: ((r.top - s.top) / s.height) * 100, w: (r.width / s.width) * 100, h: (r.height / s.height) * 100 }
})
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} is not within ${tol} of ${b}`)
const status = (page) => page.locator('p[role=status].body-strong').innerText()
/** A JPEG whose long side is 4000px, made in the page. */
const bigJpeg = (page) => page.evaluate(async () => {
  const c = document.createElement('canvas')
  c.width = 4000
  c.height = 500
  const g = c.getContext('2d')
  g.fillStyle = 'tomato'
  g.fillRect(0, 0, 4000, 500)
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.8))
  return [...new Uint8Array(await blob.arrayBuffer())]
}).then((a) => Buffer.from(a))

try {
  // --- Not an admin: Unavailable on both routes, and nothing links to /admin.
  {
    const { context, page } = await fresh({ admin: false, designs: [design()] })
    await page.goto(`${base}/admin/templates`)
    await page.getByText("This tournament isn't available.", { exact: true }).waitFor()
    assert.equal(await page.locator('.td-editor, [data-testid=canvas]').count(), 0)
    await page.goto(`${base}/admin/templates/tsl-bold`)
    await page.getByText("This tournament isn't available.", { exact: true }).waitFor()
    await page.goto(`${base}/`)
    await page.locator('main').first().waitFor()
    assert.equal(await page.locator('a[href*="admin"], button:has-text("Template designs")').count(), 0, 'a link to /admin on My tournaments')
    await context.close()
  }
  // A failed admin check is Unavailable too.
  {
    const { context, page } = await fresh()
    await page.route(`${SUPA}/rest/v1/rpc/am_platform_admin`, (r) => r.fulfill({ status: 500, headers: cors, contentType: 'application/json', body: '{"message":"boom"}' }))
    await page.goto(`${base}/admin/templates`)
    await page.getByText("This tournament isn't available.", { exact: true }).waitFor()
    await context.close()
  }

  // --- The list, "Create new design" with the key rule in words, then Save makes version 1 from the default layout.
  {
    const { context, mock, page } = await fresh({ designs: [design({ key: 'other', name: 'Other' })] })
    await page.goto(`${base}/admin/templates`)
    await button(page, 'Edit Other').waitFor()
    await page.getByLabel('Design name').fill('TSL Bold')
    await page.getByLabel('Design key').fill('TSL Bold!')
    await button(page, 'Create new design').click()
    await page.getByText('Use 1 to 40 lower-case letters, numbers, hyphens or underscores, starting with a letter or number.').first().waitFor()
    await page.getByLabel('Design key').fill('other')
    await button(page, 'Create new design').click()
    await page.getByText('That key is already used. Choose another key.').waitFor()
    assert.deepEqual(mock.calls, [], 'a bad key sent something')
    await page.getByLabel('Design key').fill('tsl-bold')
    await button(page, 'Create new design').click()
    await page.waitForURL((u) => u.pathname === '/admin/templates/tsl-bold')
    await page.locator('[data-block=score]').waitFor()
    assert.equal(await button(page, 'Save design').isDisabled(), true)
    // The default layout: no overlap warning, every block inside the canvas.
    assert.equal(await page.locator('.td-warn').count(), 0, `the default layout warns: ${await page.locator('.td-warn').allInnerTexts()}`)
    for (const k of ['logo', 'tournament', 'round', 'home', 'away', 'score', 'goals', 'when', 'sponsors']) {
      const b = await box(page, k)
      assert.ok(b.x >= -0.1 && b.x + b.w <= 100.1 && b.y >= -0.1 && b.y + b.h <= 100.1, `${k} inside: ${JSON.stringify(b)}`)
    }
    // The drawing is the real renderer with sample Match data.
    const canvas = await page.locator('.graphic-classic').innerText()
    assert.match(canvas, /3–1/)
    assert.match(canvas, /45\+2/)
    assert.match(canvas, /sample cup/i)
    assert.match(canvas, /BS/)
    assert.equal(await page.locator('.graphic-block-sponsors .graphic-plate').count(), 2)
    // Hide the Sponsors: gone from the canvas; Show brings it back.
    await button(page, 'Hide sponsors').click()
    assert.equal(await page.locator('.graphic-block-sponsors').count(), 0)
    assert.equal(await page.locator('[data-block=sponsors]').count(), 0)
    await button(page, 'Show sponsors').waitFor()
    await button(page, 'Show sponsors').click()
    await page.locator('.graphic-block-sponsors').waitFor()
    await button(page, 'Hide sponsors').click()
    await button(page, 'Save design').click()
    await until(page, async () => calls(mock, 'save_template_design').length === 1, 'save sent')
    const c = calls(mock, 'save_template_design')[0]
    assert.deepEqual([c.key, c.name, c.expected_version, c.background_path], ['tsl-bold', 'TSL Bold', 0, null])
    assert.equal(c.layout.blocks.sponsors.visible, false)
    assert.deepEqual(c.layout.blocks.score, LAYOUT.blocks.score)
    await page.getByText('Design saved.', { exact: true }).waitFor()
    assert.equal(await button(page, 'Save design').isDisabled(), true)
    // Reopening shows the same design, with the Sponsors still hidden.
    await open(page)
    assert.equal(await page.locator('.graphic-block-sponsors').count(), 0)
    await button(page, 'Show sponsors').waitFor()
    await context.close()
  }

  // --- Keyboard only: focus a block, arrows 1% (Shift 5%); the status line follows; blocks stop inside the canvas; the overlap warning lists clashes.
  {
    const { context, mock, page } = await fresh({ designs: [design()] })
    await open(page)
    await page.locator('[data-block=score]').focus()
    assert.match(await status(page), /^Score: 30% across, 30% down, 40% wide\.$/)
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('Shift+ArrowDown')
    assert.match(await status(page), /^Score: 31% across, 35% down, 40% wide\.$/)
    // Down to the bottom edge: it stops with its bottom inside.
    for (let i = 0; i < 30; i++) await page.keyboard.press('Shift+ArrowDown')
    const low = await box(page, 'score')
    near(low.y + low.h, 100, 0.6, 'score stops at the bottom edge')
    // Buttons: up, and Make bigger / smaller; right edge held at 100%.
    await button(page, 'Move score up').click()
    await page.locator('[data-block=score]').focus()
    for (let i = 0; i < 40; i++) await page.keyboard.press('Shift+ArrowRight')
    assert.match(await status(page), /^Score: 60% across/)
    await button(page, 'Make score bigger').click()
    await button(page, 'Make score bigger').click()
    const wide = await box(page, 'score')
    assert.ok(wide.x + wide.w <= 100.1, 'wider block stays inside')
    await button(page, 'Make score smaller').click()
    // Score over the Goals: the warning, and Save stays allowed.
    await page.locator('[data-block=score]').focus()
    for (let i = 0; i < 12; i++) await page.keyboard.press('Shift+ArrowLeft')
    const g = await box(page, 'goals')
    for (let i = 0; i < 60 && (await box(page, 'score')).y > g.y - 2; i++) await page.keyboard.press('Shift+ArrowUp')
    for (let i = 0; i < 60 && (await box(page, 'score')).y < g.y - 3; i++) await page.keyboard.press('ArrowDown')
    await page.getByText('Score overlaps Goals.', { exact: true }).waitFor()
    assert.equal(await button(page, 'Save design').isDisabled(), false, 'overlap blocks saving')
    // Align a text block; a plain block has no align buttons.
    await button(page, 'Align score left').click()
    assert.equal(await button(page, 'Align score left').getAttribute('aria-pressed'), 'true')
    await button(page, 'Select home team').click()
    assert.equal(await page.getByRole('button', { name: /^Align home team/ }).count(), 0)
    await button(page, 'Select score').click()
    await button(page, 'Save design').click()
    await until(page, async () => calls(mock, 'save_template_design').length === 1, 'save sent')
    const c = calls(mock, 'save_template_design')[0]
    assert.equal(c.expected_version, 1)
    assert.equal(c.layout.blocks.score.align, 'left')
    for (const [k, b] of Object.entries(c.layout.blocks)) assert.ok(b.x >= 0 && b.x + b.w <= 100 && b.y >= 0 && b.y <= 100, `${k} saved inside`)
    await context.close()
  }

  // --- Pointer: drag a block (stops inside the canvas), drag its corner (width only, top-left fixed).
  {
    const { context, page } = await fresh({ designs: [design()] })
    await open(page)
    const canvas = await page.getByTestId('canvas').boundingBox()
    const at = (x, y) => [canvas.x + (x / 100) * canvas.width, canvas.y + (y / 100) * canvas.height]
    const b0 = await box(page, 'score')
    await page.mouse.move(...at(b0.x + 5, b0.y + 1))
    await page.mouse.down()
    await page.mouse.move(...at(b0.x + 5 + 10, b0.y + 1 + 10), { steps: 4 })
    await page.mouse.up()
    const b1 = await box(page, 'score')
    near(b1.x, b0.x + 10, 0.6, 'dragged right')
    near(b1.y, b0.y + 10, 0.6, 'dragged down')
    await page.mouse.move(...at(b1.x + 5, b1.y + 1))
    await page.mouse.down()
    await page.mouse.move(...at(150, 160), { steps: 5 })
    await page.mouse.up()
    const b2 = await box(page, 'score')
    near(b2.x + b2.w, 100, 0.2, 'right edge held')
    near(b2.y + b2.h, 100, 0.8, 'bottom edge held')
    await page.locator('[data-block=score]').focus()
    const h = await page.getByRole('button', { name: 'Resize the score from its corner' }).boundingBox()
    const b3 = await box(page, 'score')
    await page.mouse.move(h.x + 12, h.y + 12)
    await page.mouse.down()
    await page.mouse.move(h.x + 12 - (canvas.width * 8) / 100, h.y + 12, { steps: 4 })
    await page.mouse.up()
    const b4 = await box(page, 'score')
    near(b4.w, b3.w - 8, 0.6, 'shrunk by the drag')
    near(b4.x, b3.x, 0.3, 'left fixed')
    await context.close()
  }

  // --- Background: fill choices, an image resized to WebP under platform/backgrounds/ and drawn under the dim, Remove, a refused upload.
  {
    const { context, mock, page } = await fresh({ designs: [design()] })
    await open(page)
    await page.getByLabel('Navy', { exact: true }).check()
    await page.getByLabel('White', { exact: true }).check()
    await page.getByLabel('Second colour', { exact: true }).check()
    assert.equal(await page.getByRole('slider').isDisabled(), true, 'Dim needs an image')
    await page.getByLabel('Choose a background image').setInputFiles({ name: 'big.jpg', mimeType: 'image/jpeg', buffer: await bigJpeg(page) })
    await page.locator('.graphic-classic > img').waitFor()
    await page.getByRole('slider').fill('40')
    assert.equal(await page.getByText('Dim: 40%').count(), 1)
    const op = await page.locator('.graphic-classic > img + div').evaluate((e) => getComputedStyle(e).opacity)
    near(Number(op), 0.4, 0.001, 'dim overlay')
    assert.equal(mock.uploads.length, 0, 'uploaded before Save')
    // A refused upload says so in words and leaves the design unsaved.
    mock.storage.push([400, '403'])
    await button(page, 'Save design').click()
    await page.getByText("The background image didn't upload. Choose it again.", { exact: true }).first().waitFor()
    assert.equal(calls(mock, 'save_template_design').length, 0)
    assert.equal(await button(page, 'Save design').isDisabled(), false, 'refused upload marked saved')
    assert.equal(await page.locator('.graphic-classic > img').count(), 1, 'the picture is kept for another try')
    await button(page, 'Save design').click()
    await until(page, async () => calls(mock, 'save_template_design').length === 1, 'save sent')
    assert.equal(mock.uploads.length, 1)
    const up = mock.uploads[0]
    assert.match(up.path, /^platform\/backgrounds\/[0-9a-f-]{36}\.webp$/)
    // The body is multipart form data: the WebP file starts at its RIFF header, which says how long it is.
    const at = up.bytes.indexOf('RIFF')
    assert.ok(at >= 0 && up.bytes.subarray(at + 8, at + 12).toString() === 'WEBP', 'the upload is not a WebP')
    const webp = up.bytes.subarray(at, at + 8 + up.bytes.readUInt32LE(at + 4))
    assert.ok(webp.length <= 1048576)
    const dims = await page.evaluate(async (a) => { const b = await createImageBitmap(new Blob([new Uint8Array(a)])); return [b.width, b.height] }, [...webp])
    assert.deepEqual(dims, [1600, 200], 'resized to a 1600px long side')
    const c = calls(mock, 'save_template_design')[0]
    assert.equal(c.background_path, up.path)
    assert.deepEqual([c.layout.background.image, c.layout.background.dim, c.layout.background.fill], [true, 40, 'secondary'])
    await page.getByText('Design saved.', { exact: true }).waitFor()
    // Remove the image: back to the plain fill, saved with no path.
    await button(page, 'Remove background image').click()
    assert.equal(await page.locator('.graphic-classic > img').count(), 0)
    await button(page, 'Save design').click()
    await until(page, async () => calls(mock, 'save_template_design').length === 2, 'second save')
    assert.deepEqual([calls(mock, 'save_template_design')[1].background_path, calls(mock, 'save_template_design')[1].layout.background.image, calls(mock, 'save_template_design')[1].expected_version], [null, false, 2])
    await context.close()
  }

  // --- The sample brand is preview only: it changes the canvas and is never sent.
  {
    const { context, mock, page } = await fresh({ designs: [design()] })
    await open(page)
    const before = await page.locator('.graphic-classic').evaluate((e) => getComputedStyle(e).backgroundColor)
    await page.locator('select').selectOption('custom')
    await page.getByLabel('Sample main colour').fill('#336699')
    await until(page, async () => (await page.locator('.graphic-classic').evaluate((e) => getComputedStyle(e).backgroundColor)) !== before, 'canvas follows the sample colour')
    assert.equal(await button(page, 'Save design').isDisabled(), true, 'the sample brand made the design dirty')
    assert.deepEqual(mock.calls, [])
    await context.close()
  }

  // --- Conflict: the hand-back sheet offers Keep their version / Send my version; the resend carries the newer version.
  {
    const { context, mock, page } = await fresh({ designs: [design({ version: 3 })] })
    await open(page)
    await button(page, 'Hide sponsors').click()
    mock.answers.save_template_design = [{ ok: false, code: 'version_conflict', message: 'x',
      conflict: { current_version: 4, current: { name: 'TSL Bold', layout: { ...LAYOUT, background: { ...LAYOUT.background, fill: 'navy' } }, background_path: null }, changed_by: 'asha', changed_at: '2026-12-01T10:00:00Z' } }]
    await button(page, 'Save design').click()
    await until(page, async () => calls(mock, 'save_template_design').length === 1, 'save sent')
    assert.equal(calls(mock, 'save_template_design')[0].expected_version, 3)
    await page.getByText('Someone else changed this design first. Review it in the Save status.', { exact: true }).waitFor()
    await button(page, 'Review this change').click()
    await button(page, 'Keep their version').waitFor()
    await button(page, 'Send my version').click()
    await until(page, async () => calls(mock, 'save_template_design').length === 2, 'mine resent')
    assert.equal(calls(mock, 'save_template_design')[1].expected_version, 4)
    await context.close()
  }
  // Other refusals are said in words and dropped.
  {
    const { context, mock, page } = await fresh({ designs: [design()] })
    await open(page)
    await button(page, 'Hide sponsors').click()
    mock.answers.save_template_design = [{ ok: false, code: 'layout_invalid', message: 'x' }]
    await button(page, 'Save design').click()
    await page.getByText("That layout couldn't be saved. Reload the page, then try again.", { exact: true }).first().waitFor()
    mock.answers.save_template_design = [{ ok: false, code: 'not_authorized', message: 'x' }]
    await button(page, 'Save design').click()
    await page.getByText("Only this tournament's organisers can change it.", { exact: true }).first().waitFor()
    await context.close()
  }

  // --- Offline: Save is off with its reason.
  {
    const { context, mock, page } = await fresh({ designs: [design()] })
    await open(page)
    await button(page, 'Hide sponsors').click()
    await context.setOffline(true)
    await page.getByText('Saving needs a signal.', { exact: true }).waitFor()
    assert.equal(await button(page, 'Save design').isDisabled(), true)
    assert.deepEqual(mock.calls, [])
    await context.setOffline(false)
    await until(page, async () => !(await button(page, 'Save design').isDisabled()), 'Save is back with the signal')
    await context.close()
  }

  // --- Leaving with unsaved changes asks first; with none, it just goes.
  {
    const { context, page } = await fresh({ designs: [design()] })
    await open(page)
    await button(page, 'Hide sponsors').click()
    await button(page, 'Back to the designs').click()
    await page.getByRole('dialog').waitFor()
    await button(page, 'Cancel').click()
    assert.equal(new URL(page.url()).pathname, '/admin/templates/tsl-bold')
    await button(page, 'Back to the designs').click()
    await button(page, 'Leave without saving').click()
    await page.waitForURL((u) => u.pathname === '/admin/templates')
    await button(page, 'Edit TSL Bold').click()
    await button(page, 'Save design').waitFor()
    await button(page, 'Back to the designs').click()
    await page.waitForURL((u) => u.pathname === '/admin/templates')
    await context.close()
  }

  // --- TB-3: Requests above the designs: brief, state in words, pick, confirm, deliver; re-deliver keeps the date; refusals in words; empty; offline; 200% text.
  {
    const req = (id, name, extra = {}) => ({ tournament_id: id, tournament_name: name, brief: `Brief for ${name}`, status: 'in_progress', template_key: null, requested_at: '2026-12-01T05:00:00Z', delivered_at: null, ...extra })
    const R1 = '00000000-0000-4000-8000-0000000000a1', R2 = '00000000-0000-4000-8000-0000000000a2'
    const { context, mock, page } = await fresh({ designs: [design(), design({ key: 'other', name: 'Other' })],
      requests: [req(R1, 'Gulmi Cup'), req(R2, 'Palpa Cup', { status: 'delivered', template_key: 'other', delivered_at: '2026-11-20T05:00:00Z', requested_at: '2026-11-10T05:00:00Z' })] })
    await page.goto(`${base}/admin/templates`)
    await page.getByText('Brief for Gulmi Cup', { exact: true }).waitFor()
    const text = await page.locator('main').innerText()
    assert.ok(text.indexOf('Gulmi Cup') < text.indexOf('Palpa Cup') && text.indexOf('Requests') < text.indexOf('Designs'), 'newest first, Requests above the designs')
    assert.match(text, /Waiting since \w+ · \w+ \d+, \d+ BS \(1 Dec 2026\)/)
    assert.match(text, /Delivered other on \w+ · \w+ \d+, \d+ BS \(20 Nov 2026\)/)
    assert.equal(await button(page, 'Deliver a design to Gulmi Cup').isDisabled(), true)
    await page.getByLabel('Design for Gulmi Cup').selectOption('tsl-bold')
    await button(page, 'Deliver TSL Bold to Gulmi Cup').click()
    await page.getByText('Gulmi Cup will see TSL Bold as its sixth Template. This is logged.').waitFor()
    assert.equal(calls(mock, 'deliver_template_design').length, 0, 'nothing sent before the confirmation')
    await button(page, 'Cancel').click()
    assert.equal(calls(mock, 'deliver_template_design').length, 0)
    await button(page, 'Deliver TSL Bold to Gulmi Cup').click()
    await button(page, 'Deliver TSL Bold').click()
    await page.getByText('Delivered tsl-bold on', { exact: false }).waitFor()
    const sent = calls(mock, 'deliver_template_design')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].tournament_id, R1)
    assert.equal(sent[0].key, 'tsl-bold')
    assert.equal(mock.requests[0].delivered_at, '2026-12-03T05:00:00Z')
    // Re-deliver another design: the key is replaced, the first date kept.
    await page.getByLabel('Design for Gulmi Cup').selectOption('other')
    await button(page, 'Deliver Other to Gulmi Cup').click()
    await button(page, 'Deliver Other').click()
    await until(page, async () => mock.requests[0].template_key === 'other', 'second delivery')
    await page.getByText('Delivered Other to Gulmi Cup.').waitFor()
    assert.equal(mock.requests[0].template_key, 'other')
    assert.equal(mock.requests[0].delivered_at, '2026-12-03T05:00:00Z')
    // A design deleted meanwhile: nothing changes, said in words.
    mock.answers.deliver_template_design = [{ ok: false, code: 'design_missing', message: 'x' }]
    await page.getByLabel('Design for Palpa Cup').selectOption('tsl-bold')
    await button(page, 'Deliver TSL Bold to Palpa Cup').click()
    await button(page, 'Deliver TSL Bold').click()
    await page.getByText('That design no longer exists. Reload the page, then choose another design.').waitFor()
    assert.equal(mock.requests[1].template_key, 'other')
    // Offline: Deliver is disabled with its reason.
    await context.setOffline(true)
    await page.getByText('Delivering needs a signal.').first().waitFor()
    assert.equal(await button(page, 'Deliver TSL Bold to Palpa Cup').isDisabled(), true)
    await context.setOffline(false)
    await context.close()
  }
  {
    const { context, page } = await fresh({ designs: [design()], requests: [], viewport: { width: 360, height: 800 } })
    await page.goto(`${base}/admin/templates`)
    await page.getByText('No custom Template requests yet.', { exact: true }).waitFor()
    await context.close()
  }
  {
    const R1 = '00000000-0000-4000-8000-0000000000a1'
    const { context, page } = await fresh({ designs: [design()], viewport: { width: 360, height: 800 },
      requests: [{ tournament_id: R1, tournament_name: 'Gulmi Cup', brief: 'A long brief '.repeat(20), status: 'in_progress', template_key: null, requested_at: '2026-12-01T05:00:00Z', delivered_at: null }] })
    await page.goto(`${base}/admin/templates`)
    await page.getByLabel('Design for Gulmi Cup').selectOption('tsl-bold')
    await page.evaluate(() => (document.documentElement.style.fontSize = '200%'))
    const bad = await page.evaluate(() => {
      const w = document.documentElement.clientWidth
      const out = document.documentElement.scrollWidth > w ? ['page scrolls sideways'] : []
      for (const b of document.querySelectorAll('main button, main select')) {
        const r = b.getBoundingClientRect()
        if (!r.height) continue // the closed Confirm sheet
        if (r.left < 0 || r.right > w) out.push(`"${b.textContent.trim().slice(0, 30)}" spans ${r.left}-${r.right}px`)
        if (r.height < 47.5) out.push(`"${b.textContent.trim().slice(0, 30)}" is ${r.height}px tall`)
      }
      return out
    })
    assert.deepEqual(bad, [], 'Requests at 200% text, 360px wide')
    await context.close()
  }

  // --- An unknown key with no name from the list is Unavailable; a bad key too.
  {
    const { context, page } = await fresh({ designs: [design()] })
    await page.goto(`${base}/admin/templates/nothing-here`)
    await page.getByText('Start a new design from the list.', { exact: true }).waitFor()
    assert.equal(new URL(page.url()).pathname, '/admin/templates')
    await page.goto(`${base}/admin/templates/Bad%20Key`)
    await page.getByText("This tournament isn't available.", { exact: true }).waitFor()
    await context.close()
  }

  // --- Both themes, 200% text at a phone width, reduced motion; every control named; Save and the canvas controls are 48px targets.
  for (const scheme of ['light', 'dark']) {
    const { context, page } = await fresh({ designs: [design()], viewport: { width: 360, height: 800 } })
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' })
    await open(page)
    await page.evaluate(() => (document.documentElement.style.fontSize = '200%'))
    const bad = await page.evaluate(() => {
      const w = document.documentElement.clientWidth
      const out = []
      if (document.documentElement.scrollWidth > w) out.push(`page scrolls sideways (${document.documentElement.scrollWidth}px > ${w}px)`)
      for (const b of document.querySelectorAll('main button, main label.ui-button')) {
        if (b.classList.contains('td-handle')) continue
        const r = b.getBoundingClientRect()
        if (!r.height) continue // the closed Confirm sheet
        if (r.left < 0 || r.right > w) out.push(`"${b.textContent.trim().slice(0, 30)}" spans ${r.left}-${r.right}px`)
        if (r.height < 47.5) out.push(`"${b.textContent.trim().slice(0, 30)}" is ${r.height}px tall`)
      }
      for (const b of document.querySelectorAll('main button, main label.ui-button')) if (!b.textContent.trim() && !b.getAttribute('aria-label')) out.push('a button with no name')
      return out
    })
    assert.deepEqual(bad, [], `${scheme}: 200% text, 360px wide`)
    const colours = await page.evaluate(() => {
      const c = (sel, prop = 'color') => getComputedStyle(document.querySelector(sel))[prop]
      return { bg: getComputedStyle(document.body).backgroundColor, h1: c('h1'), row: c('.td-row .body-strong'), meta: c('.meta'), card: c('.card', 'backgroundColor') }
    })
    const cardBg = colours.card.startsWith('rgba(0, 0, 0, 0)') ? colours.bg : colours.card
    for (const k of ['h1', 'row', 'meta']) assert.ok(ratio(rgb(colours[k]), rgb(k === 'h1' ? colours.bg : cardBg)) >= 4.5, `${scheme}: ${k} contrast`)
    const moving = await page.evaluate(() => [...document.querySelectorAll('main *')].filter((e) => getComputedStyle(e).transitionDuration.split(',').some((x) => parseFloat(x) > 0)).length)
    assert.equal(moving, 0, `${scheme}: something animates under reduced motion`)
    await context.close()
  }
  console.log('ok')
} finally {
  await browser.close()
  await server.close()
}
