// Story 7.5 layout editor check: the pure geometry, Settings -> Overlay -> "Edit layout" (Paid only), the editor's keyboard-only path, buttons, drag and
// corner resize with snapping, hide, preview (canvas only), save through the outbox (online, offline, conflict, refusal), reset, the unsaved-changes prompt,
// the saved Layout on the Overlay page, both themes, 200% text and reduced motion. Supabase is mocked by route interception; the app is built with a fake
// Supabase URL into node_modules/.layout-dist. `npm run check:layout`. Needs Google Chrome.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'
import { DEFAULT_LAYOUT, fit, fullLayout, layerHeight, moved, placeOf, resized, resizedFrom, snapped } from '../src/domain/layout.ts'

// --- Pure geometry first.
{
  const d = DEFAULT_LAYOUT.layers
  assert.deepEqual(placeOf(null, 'ticker'), d.ticker)
  assert.deepEqual(placeOf({ layers: { ticker: { x: 'no', y: 200, w: 1, visible: 'yes' } } }, 'ticker'), d.ticker, 'bad values fall back to the default')
  assert.equal(placeOf({ layers: { ticker: { x: 10, y: 20, w: 30, visible: false } } }, 'ticker').visible, false)
  assert.deepEqual(Object.keys(fullLayout(null).layers), ['score_bug', 'ticker', 'popup', 'break', 'starting_soon'])
  // The default sizes keep each Layer's aspect ratio: height follows width.
  assert.equal(layerHeight('score_bug', 40), 20)
  assert.equal(layerHeight('score_bug', 20), 10)
  // Moves stay inside the 5% safe area.
  assert.equal(moved('score_bug', { x: 5, y: 5, w: 40, visible: true }, -3, -3).x, 5)
  assert.equal(moved('score_bug', { x: 50, y: 50, w: 40, visible: true }, 30, 30).x, 55)
  assert.equal(moved('score_bug', { x: 50, y: 50, w: 40, visible: true }, 30, 30).y, 75)
  assert.equal(moved('score_bug', { x: 20, y: 20, w: 40, visible: true }, 5, 0).x, 25)
  // Snapping: to the safe edge and to the centre within 1%, not beyond.
  assert.equal(snapped('score_bug', { x: 5.8, y: 30, w: 40, visible: true }).x, 5)
  assert.equal(snapped('score_bug', { x: 30.7, y: 30, w: 40, visible: true }).x, 30)
  assert.equal(snapped('score_bug', { x: 27, y: 30, w: 40, visible: true }).x, 27)
  assert.equal(snapped('score_bug', { x: 20, y: 39.4, w: 40, visible: true }).y, 40)
  // Resize keeps the ratio and the Layer inside the safe area; the opposite corner stays.
  const s = { x: 20, y: 20, w: 40, visible: true }
  const br = resizedFrom('score_bug', s, 'bottom-right', 10)
  assert.deepEqual([br.x, br.y, br.w], [20, 20, 50])
  const tl = resizedFrom('score_bug', s, 'top-left', -10)
  assert.deepEqual([tl.x, tl.w, tl.y + layerHeight('score_bug', tl.w)], [10, 50, 40])
  assert.equal(resizedFrom('score_bug', s, 'bottom-right', 500).w <= 90, true)
  assert.equal(resizedFrom('score_bug', s, 'bottom-right', -500).w, 5)
  assert.equal(resized('ticker', { x: 85, y: 20, w: 10, visible: true }, 2).x, 83, 'growing shifts the Layer back inside')
  const big = fit('break', { x: 0, y: 0, w: 100, visible: true })
  assert.deepEqual([big.x, big.y, big.w], [5, 5, 90])
}

const SUPA = 'https://fake.supabase.co'
const ME = '00000000-0000-4000-8000-000000000001'
const T = '22222222-0000-4000-8000-000000000001'
const KEY = 'k3y-AbC_123456789012345678901234567890123'
const outDir = 'node_modules/.layout-dist'
Object.assign(process.env, { VITE_SUPABASE_URL: SUPA, VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fake' })
delete process.env.VITE_TURNSTILE_SITE_KEY
delete process.env.VITE_APP_URL
await build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } })
const server = await preview({ logLevel: 'silent', build: { outDir }, preview: { port: 4206 } })
const base = server.resolvedUrls.local[0].replace(/\/$/, '')

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
function session() {
  const exp = Math.floor(Date.now() / 1000) + 3600
  const email = 'org@example.com'
  const jwt = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: ME, email, exp, role: 'authenticated', aud: 'authenticated' })}.sig`
  const user = { id: ME, aud: 'authenticated', role: 'authenticated', email, email_confirmed_at: '2026-11-08T00:00:00Z', app_metadata: {}, user_metadata: {}, identities: [{ id: 'i1' }], created_at: '2026-11-08T00:00:00Z' }
  return { access_token: jwt, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: 'rt', user }
}
const tournament = { id: T, name: 'Gulmi Cup', brand_primary: '#0a1a3f', brand_secondary: '#f58220', logo_path: null, version: 1,
  season: [{ id: `${T.slice(0, -1)}9`, number: 1, status: 'started', setup_step: 7, version: 1 }] }

const lum = ([r, g, b]) => [r, g, b].map((v) => v / 255).map((s) => (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0)
const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)
const rgb = (s) => s.match(/[\d.]+/g).slice(0, 3).map(Number)

const browser = await chromium.launch({ channel: 'chrome' })
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }

/** mock.layout: the saved row ({layout, version}) or null; mock.answers.save_layout: answers to give first; mock.calls: every command body; mock.state: overlay_by_key's. */
async function fresh({ paid = true, layout = null, version = 0, signedIn = true, viewport = { width: 1100, height: 900 } } = {}) {
  const mock = { down: false, paid, row: layout || version ? { layout, version } : null, answers: {}, calls: [], state: {}, reads: [] }
  const context = await browser.newContext({ serviceWorkers: 'block', viewport })
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort())
  const json = (route, data) => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(data) })
  // Payment providers' "configured" probe: eSewa set up, Khalti not deployed; answered here so the check never reaches the internet.
  await context.route(`${SUPA}/functions/v1/**`, (r) => r.request().method() === 'OPTIONS' ? r.fulfill({ status: 204, headers: cors })
    : /pay-esewa\/configured$/.test(r.request().url()) ? r.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{"configured":true}' })
    : r.fulfill({ status: 404, headers: cors, body: '' }))
  await context.route(`${SUPA}/auth/v1/**`, (route) => route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers: cors }) : json(route, session()))
  await context.route(`${SUPA}/rest/v1/**`, (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    const path = new URL(req.url()).pathname
    mock.reads.push(path)
    if (mock.down) return route.abort('internetdisconnected')
    if (path === '/rest/v1/tournament') return json(route, [tournament])
    if (path === '/rest/v1/rpc/server_now') return json(route, new Date().toISOString())
    if (path === '/rest/v1/rpc/overlay_link') return json(route, { key: KEY, paid: mock.paid })
    if (path === '/rest/v1/rpc/overlay_by_key') return json(route, mock.state)
    if (path === '/rest/v1/overlay_layout') return json(route, mock.row ? [mock.row] : [])
    if (!req.postData()) return json(route, [])
    const a = JSON.parse(req.postData())
    const cmd = path.replace('/rest/v1/rpc/', '')
    mock.calls.push({ ...a, cmd })
    const given = mock.answers[cmd]?.shift()
    if (given) return json(route, given)
    if (cmd === 'save_layout') {
      mock.row = { layout: a.layout, version: (mock.row?.version ?? 0) + 1 }
      return json(route, { ok: true, code: null, message: 'Layout saved.', version: mock.row.version })
    }
    return json(route, { ok: true, code: null, message: 'Done.' })
  })
  await context.routeWebSocket(/\/realtime\/v1\/websocket/, (ws) => ws.onMessage(() => {}))
  if (signedIn) await context.addInitScript((v) => localStorage.setItem('sb-fake-auth-token', v), JSON.stringify(session()))
  const page = await context.newPage()
  await page.emulateMedia({ colorScheme: 'light' })
  return { context, mock, page }
}

const button = (page, name) => page.getByRole('button', { name, exact: true })
const calls = (mock, name) => mock.calls.filter((c) => c.cmd === name)
const until = async (page, fn, what, ms = 8000) => {
  for (const t = Date.now(); !(await fn()); await page.waitForTimeout(50)) if (Date.now() - t > ms) assert.fail(`timed out: ${what}`)
}
const open = async (page) => {
  await page.goto(`${base}/t/${T}/settings/overlay/layout`)
  await page.getByTestId('stage').waitFor()
  await button(page, 'Save layout').waitFor()
}
// The selected Layer's status line, e.g. "Score bug: 5% across, 5% down, 40% wide."
const where = (page) => page.locator('p[role=status].body-strong').innerText()
const box = (page, layer) => page.locator(`[data-layer=${layer}]`).evaluate((e) => {
  const s = e.parentElement.getBoundingClientRect()
  const r = e.getBoundingClientRect()
  return { x: ((r.left - s.left) / s.width) * 100, y: ((r.top - s.top) / s.height) * 100, w: (r.width / s.width) * 100, h: (r.height / s.height) * 100 }
})
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} is not within ${tol} of ${b}`)

try {
  // --- Settings: "Edit layout" for Paid only, and it opens the editor.
  {
    const { context, page } = await fresh()
    await page.goto(`${base}/t/${T}/settings/overlay`)
    await button(page, 'Edit design and layout').click()
    await page.waitForURL((u) => u.pathname === `/t/${T}/settings/overlay/layout`)
    await page.getByTestId('stage').waitFor()
    await context.close()
  }
  {
    const { context, page } = await fresh({ paid: false })
    await page.goto(`${base}/t/${T}/settings/overlay`)
    await page.getByText('Unlock for this Season', { exact: true }).waitFor()
    assert.equal(await button(page, 'Edit design and layout').count(), 0, 'Edit layout on Free')
    await page.goto(`${base}/t/${T}/settings/overlay/layout`)
    await page.getByText('The Overlay is part of the Paid tier.', { exact: true }).waitFor()
    assert.equal(await page.getByTestId('stage').count(), 0, 'a stage on Free')
    await context.close()
  }

  // --- The editor: 16:9 stage, sample data, every Layer listed, the default places, the safe-area guides, every button named.
  {
    const { context, mock, page } = await fresh()
    await open(page)
    const stage = await page.getByTestId('stage').boundingBox()
    near(stage.width / stage.height, 16 / 9, 0.02, 'stage aspect')
    assert.ok(await page.locator('[data-bug]').count() === 1 && /HOM2-1AWY/.test(await page.locator('[data-bug]').textContent()), 'sample score bug')
    assert.equal(await page.locator('[data-ticker]').count(), 1, 'sample ticker')
    for (const n of ['score bug', 'sponsor ticker', 'ad pop-up', 'break screen', 'starting-soon screen']) {
      await button(page, `Select ${n}`).waitFor()
      await button(page, `Hide ${n}`).waitFor()
    }
    for (const n of ['score bug', 'break screen', 'starting-soon screen']) await button(page, `Preview ${n}`).waitFor()
    const b = await box(page, 'score_bug')
    near(b.x, 1.4, 0.2, 'default x')
    near(b.y, 2.5, 0.2, 'default y')
    near(b.w, 40, 0.2, 'default w')
    near(b.h, 20, 0.3, 'default h')
    assert.equal(await page.locator('.layout-safe').count(), 1)
    const unnamed = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => !(b.getAttribute('aria-label') || b.textContent).trim()).length)
    assert.equal(unnamed, 0, 'a button with no name')
    // Selected: a 2px orange outline two-toned with white; the others dashed.
    const sel = await page.locator('[data-layer=score_bug]').evaluate((e) => { const c = getComputedStyle(e); return [c.outlineWidth, c.outlineStyle, c.outlineColor, c.boxShadow] })
    assert.deepEqual(sel.slice(0, 3), ['2px', 'solid', 'rgb(245, 130, 32)'])
    assert.match(sel[3], /rgb\(255, 255, 255\)/)
    assert.equal(await page.locator('[data-layer=ticker]').evaluate((e) => getComputedStyle(e).outlineStyle), 'dashed')
    // 24 px corner handles.
    const hs = await page.locator('.layout-handle').evaluateAll((a) => a.map((e) => [e.offsetWidth, e.offsetHeight]))
    assert.deepEqual(hs, [[24, 24], [24, 24], [24, 24], [24, 24]])
    assert.deepEqual(mock.calls, [], 'the editor sent a command by opening')
    await context.close()
  }

  // --- Designs (0087): choosing one shows it on the canvas, its full-frame screens can't be moved but can be hidden, both previews are made up, and the save carries it.
  {
    const { context, mock, page } = await fresh()
    await open(page)
    assert.equal(await page.locator('[data-design]').count(), 0, 'a design before one is chosen')
    assert.equal(await button(page, 'Preview a goal').count(), 0, 'a goal preview in the simple design')
    await page.getByLabel('Design of the Overlay').selectOption({ label: 'Glass' })
    await page.locator('[data-design="glass"][data-part="score_bug"]').waitFor()
    await button(page, 'Preview a goal').click()
    await page.locator('[data-goal]').waitFor()
    await button(page, 'Preview a card').click()
    await page.locator('[data-card]').waitFor()
    await button(page, 'Preview a substitution').click()
    await page.locator('[data-sub]').first().waitFor()
    await page.getByLabel('Design of the Overlay').selectOption({ label: 'Team colours' })
    await button(page, 'Preview line-ups').click()
    await page.locator('[data-design="teams"] [data-lineup]').waitFor()
    assert.equal(await page.locator('[data-spot]').count(), 11)
    await button(page, 'Preview break screen').click()
    await page.getByText("This design fills the frame with the break screen, so it can't be moved or resized. You can still hide it.", { exact: true }).waitFor()
    const b = await box(page, 'break')
    near(b.w, 100, 0.3, 'a design fills the frame')
    await page.locator('[data-layer=break]').focus()
    await page.keyboard.press('ArrowRight')
    await button(page, 'Save layout').click()
    await until(page, () => mock.calls.length === 1, 'the design was sent')
    const sent = mock.calls[0].layout
    assert.equal(sent.design, 'teams')
    assert.deepEqual(sent.layers.break, { x: 10, y: 10, w: 80, visible: true }, 'a full-frame screen moved')
    await context.close()
  }

  // --- Keyboard only: arrows 1%, Shift 5% (inside the safe area), on-screen buttons for move and size, show and hide, preview. No pointer.
  {
    const { context, mock, page } = await fresh()
    await open(page)
    await page.locator('[data-layer=score_bug]').focus()
    await page.keyboard.press('ArrowRight')
    assert.equal(await where(page), 'Score bug: 5% across, 5% down, 40% wide.', 'the first move lands inside the safe area')
    await page.keyboard.press('ArrowRight')
    assert.equal(await where(page), 'Score bug: 6% across, 5% down, 40% wide.')
    await page.keyboard.press('Shift+ArrowRight')
    assert.equal(await where(page), 'Score bug: 11% across, 5% down, 40% wide.')
    await page.keyboard.press('Shift+ArrowDown')
    await page.keyboard.press('ArrowDown')
    assert.equal(await where(page), 'Score bug: 11% across, 11% down, 40% wide.')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowUp')
    assert.equal(await where(page), 'Score bug: 10% across, 10% down, 40% wide.')
    // Never outside the safe area.
    for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowUp')
    assert.equal(await where(page), 'Score bug: 10% across, 5% down, 40% wide.')
    // On-screen buttons.
    await button(page, 'Move score bug right').click()
    await button(page, 'Move score bug down').click()
    assert.equal(await where(page), 'Score bug: 11% across, 6% down, 40% wide.')
    await button(page, 'Move score bug left').click()
    await button(page, 'Move score bug up').click()
    await button(page, 'Make score bug bigger').click()
    assert.equal(await where(page), 'Score bug: 10% across, 5% down, 42% wide.')
    await button(page, 'Make score bug smaller').click()
    await button(page, 'Make score bug smaller').click()
    assert.equal(await where(page), 'Score bug: 10% across, 5% down, 38% wide.')
    const b = await box(page, 'score_bug')
    near(b.w / b.h, 40 / 20, 0.05, 'aspect ratio after resizing')
    // Select another Layer from the list; its buttons name it.
    await button(page, 'Select sponsor ticker').click()
    await button(page, 'Move sponsor ticker down').waitFor()
    assert.match(await where(page), /^Sponsor ticker: /)
    // Hide and show.
    await button(page, 'Hide sponsor ticker').click()
    await button(page, 'Show sponsor ticker').waitFor()
    await page.getByText('Sponsor ticker is hidden', { exact: true }).waitFor()
    assert.equal(await page.locator('[data-ticker]').count(), 0, 'a hidden Layer still draws')
    await button(page, 'Show sponsor ticker').click()
    await button(page, 'Hide sponsor ticker').waitFor()
    assert.equal(await page.locator('[data-ticker]').count(), 1)
    // Preview: the break screen on the canvas only; nothing is sent.
    await button(page, 'Preview break screen').click()
    await page.locator('[data-scene=break]').waitFor()
    assert.equal(await page.locator('[data-bug]').count(), 0)
    await button(page, 'Preview starting-soon screen').click()
    await page.locator('[data-scene=starting_soon]').waitFor()
    await button(page, 'Preview score bug').click()
    await page.locator('[data-bug]').waitFor()
    assert.deepEqual(mock.calls, [], 'a preview or an edit sent something before Save')
    // Save is enabled by the edits and sends nothing but save_layout.
    await button(page, 'Save layout').click()
    await until(page, async () => calls(mock, 'save_layout').length === 1, 'save sent')
    const c = calls(mock, 'save_layout')[0]
    assert.equal(c.tournament_id, T)
    assert.equal(c.expected_version, 0)
    assert.deepEqual(Object.keys(c.layout).sort(), ['layers'])
    assert.deepEqual(Object.keys(c.layout.layers).sort(), ['break', 'popup', 'score_bug', 'starting_soon', 'ticker'])
    assert.deepEqual(c.layout.layers.score_bug, { x: 10, y: 5, w: 38, visible: true })
    for (const l of Object.values(c.layout.layers)) assert.deepEqual(Object.keys(l).sort(), ['visible', 'w', 'x', 'y'])
    await page.getByText('Layout saved. The stream follows within 2 seconds.', { exact: true }).waitFor()
    assert.equal(await button(page, 'Save layout').isDisabled(), true, 'Save stays on after saving')
    assert.deepEqual(mock.calls.map((x) => x.cmd), ['save_layout'])
    await context.close()
  }

  // --- Pointer: drag a Layer (snaps to the centre and the safe edge, stays inside), drag a corner (proportional).
  {
    const { context, page } = await fresh()
    await open(page)
    const stage = await page.getByTestId('stage').boundingBox()
    const at = (x, y) => [stage.x + (x / 100) * stage.width, stage.y + (y / 100) * stage.height]
    const b0 = await box(page, 'score_bug')
    const [sx, sy] = at(b0.x + 5, b0.y + 5)
    // To x = 30.4 (the centre of a 40% box is 30): within 1%, so it snaps to exactly 30.
    await page.mouse.move(sx, sy)
    await page.mouse.down()
    await page.mouse.move(...at(b0.x + 5 + (30.4 - b0.x) / 2, b0.y + 5 + 10), { steps: 4 })
    await page.mouse.move(...at(30.4 + 5, b0.y + 5 + 20), { steps: 4 })
    await page.mouse.up()
    const b1 = await box(page, 'score_bug')
    near(b1.x, 30, 0.1, 'snapped to the centre')
    near(b1.y, b0.y + 20, 0.6, 'dragged down')
    // Far past the edge: held inside the safe area.
    await page.mouse.move(...at(b1.x + 5, b1.y + 5))
    await page.mouse.down()
    await page.mouse.move(...at(150, 150), { steps: 5 })
    await page.mouse.up()
    const b2 = await box(page, 'score_bug')
    near(b2.x + b2.w, 95, 0.1, 'right edge held at the safe area')
    near(b2.y + b2.h, 95, 0.1, 'bottom edge held at the safe area')
    // Corner: bottom-right drag by 5% of the stage width makes it 5% wider, top-left fixed.
    await page.locator('[data-layer=score_bug]').focus()
    await page.keyboard.press('Shift+ArrowLeft')
    await page.keyboard.press('Shift+ArrowLeft')
    await page.keyboard.press('Shift+ArrowLeft')
    await page.keyboard.press('Shift+ArrowUp')
    await page.keyboard.press('Shift+ArrowUp')
    const b3 = await box(page, 'score_bug')
    const corner = await page.getByRole('button', { name: 'Resize the score bug from its bottom right corner' }).boundingBox()
    await page.mouse.move(corner.x + 12, corner.y + 12)
    await page.mouse.down()
    await page.mouse.move(corner.x + 12 - (stage.width * 6) / 100, corner.y + 12, { steps: 4 })
    await page.mouse.up()
    const b4 = await box(page, 'score_bug')
    near(b4.w, b3.w - 6, 0.3, 'shrunk by the drag')
    near(b4.x, b3.x, 0.2, 'top-left corner fixed')
    near(b4.y, b3.y, 0.2, 'top edge fixed')
    near(b4.w / b4.h, 2, 0.05, 'ratio kept')
    await context.close()
  }

  // --- Save offline: queued, the Save status says so; the saved Layout comes back after a reload from the queue.
  {
    const { context, mock, page } = await fresh()
    await open(page)
    await context.setOffline(true)
    mock.down = true
    await button(page, 'Hide sponsor ticker').click()
    await button(page, 'Save layout').click()
    await page.getByText('Saved on this phone. It sends when the signal is back.', { exact: true }).waitFor()
    await page.getByText(/^Offline · 1 change waiting to send/).first().waitFor()
    assert.deepEqual(mock.calls, [])
    mock.down = false
    await context.setOffline(false)
    await until(page, async () => calls(mock, 'save_layout').length === 1, 'queued save sent on reconnect')
    assert.equal(calls(mock, 'save_layout')[0].layout.layers.ticker.visible, false)
    await context.close()
  }

  // --- A saved Layout comes back; a Layout saved elsewhere meanwhile is a conflict: Keep their version / Send my version.
  {
    const saved = fullLayout({ layers: { ticker: { x: 20, y: 60, w: 30, visible: false } } })
    const { context, mock, page } = await fresh({ layout: saved, version: 3 })
    await open(page)
    await page.getByText('Sponsor ticker is hidden', { exact: true }).waitFor()
    assert.equal(await button(page, 'Save layout').isDisabled(), true)
    await button(page, 'Show sponsor ticker').click()
    mock.answers.save_layout = [{ ok: false, code: 'version_conflict', message: 'Someone else changed this first.',
      conflict: { current_version: 4, current: { layout: fullLayout({ layers: { popup: { x: 30, y: 30, w: 30, visible: false } } }) }, changed_by: 'asha', changed_at: '2026-11-25T10:00:00Z' } }]
    await button(page, 'Save layout').click()
    await until(page, async () => calls(mock, 'save_layout').length === 1, 'save sent')
    assert.equal(calls(mock, 'save_layout')[0].expected_version, 3, 'the version read is the base')
    await page.getByText('Someone else changed the layout first. Review it in the Save status.', { exact: true }).waitFor()
    await button(page, 'Review this change').click()
    await button(page, 'Keep their version').waitFor()
    await button(page, 'Send my version').waitFor()
    await page.getByText('Ad pop-up: hidden', { exact: false }).first().waitFor()
    await button(page, 'Send my version').click()
    await until(page, async () => calls(mock, 'save_layout').length === 2, 'mine resent')
    assert.equal(calls(mock, 'save_layout')[1].expected_version, 4)
    await context.close()
  }
  {
    const { context, mock, page } = await fresh()
    await open(page)
    await button(page, 'Hide ad pop-up').click()
    mock.answers.save_layout = [{ ok: false, code: 'version_conflict', message: 'x',
      conflict: { current_version: 2, current: { layout: fullLayout({ layers: { score_bug: { x: 30, y: 30, w: 30, visible: true } } }) }, changed_by: 'asha', changed_at: '2026-11-25T10:00:00Z' } }]
    await button(page, 'Save layout').click()
    await button(page, 'Review this change').click()
    mock.row = { layout: fullLayout({ layers: { score_bug: { x: 30, y: 30, w: 30, visible: true } } }), version: 2 }
    await button(page, 'Keep their version').click()
    await until(page, async () => (await box(page, 'score_bug')).x > 29, 'their version shows after Keep their version')
    near((await box(page, 'score_bug')).w, 30, 0.2, 'their width')
    assert.equal(await button(page, 'Save layout').isDisabled(), true)
    await context.close()
  }

  // --- A refusal is said in words and dropped (unpaid on the server); the Layout stays unsaved.
  {
    const { context, mock, page } = await fresh()
    await open(page)
    mock.answers.save_layout = [{ ok: false, code: 'not_paid', message: 'x' }]
    await button(page, 'Hide ad pop-up').click()
    await button(page, 'Save layout').click()
    await page.getByText('The Overlay is part of the Paid tier.', { exact: true }).first().waitFor()
    await context.close()
  }

  // --- Reset to default: a Confirm sheet, then null is saved and the default places come back.
  {
    const saved = fullLayout({ layers: { score_bug: { x: 40, y: 40, w: 20, visible: true } } })
    const { context, mock, page } = await fresh({ layout: saved, version: 2 })
    await open(page)
    near((await box(page, 'score_bug')).x, 40, 0.2, 'saved x')
    await button(page, 'Reset to default').click()
    await page.getByRole('dialog').waitFor()
    assert.equal(calls(mock, 'save_layout').length, 0, 'reset sent before confirming')
    await button(page, 'Reset to the default layout').click()
    await until(page, async () => calls(mock, 'save_layout').length === 1, 'reset sent')
    assert.equal(calls(mock, 'save_layout')[0].layout, null)
    assert.equal(calls(mock, 'save_layout')[0].expected_version, 2)
    near((await box(page, 'score_bug')).x, 1.4, 0.2, 'default x again')
    await context.close()
  }

  // --- Leaving with unsaved changes asks first; Cancel stays, "Leave without saving" goes. With none, it just goes.
  {
    const { context, page } = await fresh()
    await open(page)
    await button(page, 'Hide ad pop-up').click()
    await button(page, 'Back to the Overlay settings').click()
    await page.getByRole('dialog').waitFor()
    await button(page, 'Cancel').click()
    assert.equal(new URL(page.url()).pathname, `/t/${T}/settings/overlay/layout`)
    await button(page, 'Back to the Overlay settings').click()
    await button(page, 'Leave without saving').click()
    await page.waitForURL((u) => u.pathname === `/t/${T}/settings/overlay`)
    await page.goto(`${base}/t/${T}/settings/overlay/layout`)
    await button(page, 'Save layout').waitFor()
    await button(page, 'Back to the Overlay settings').click()
    await page.waitForURL((u) => u.pathname === `/t/${T}/settings/overlay`)
    await context.close()
  }

  // --- Real data: the On-air Match's state and branding replace the sample.
  {
    const { context, mock, page } = await fresh()
    mock.state = { match: { id: 'm1', status: 'live', periods: 2, rules: { foul_warning: null, timeouts_per_period: null, power_play_minutes: null },
      home: { code: 'RTM', kit: '#ff0000' }, away: { code: 'TUF', kit: '#0000ff' }, score: { home: 0, away: 3 },
      clock: { running: false, anchor_at: null, elapsed_ms: 60000, period: 1 }, period: 1, fouls: { home: 0, away: 0 }, timeouts: { home: 0, away: 0 } },
      branding: { primary: '#0a1a3f', secondary: '#f58220', logo_path: null, template: 'classic' } }
    await open(page)
    await until(page, async () => /RTM0-3TUF/.test(await page.locator('[data-bug]').textContent()), 'the real Match on the canvas')
    await context.close()
  }

  // --- The Overlay page follows the saved Layout: each Layer at its place, a hidden Layer absent.
  {
    const { context, mock, page } = await fresh({ signedIn: false, viewport: { width: 1280, height: 720 } })
    const layout = fullLayout({ layers: { score_bug: { x: 20, y: 30, w: 30, visible: true }, ticker: { x: 5, y: 80, w: 20, visible: false } } })
    mock.state = { match: { id: 'm1', status: 'live', periods: 2, rules: { foul_warning: null, timeouts_per_period: null, power_play_minutes: null },
      home: { code: 'RTM', kit: '#ff0000' }, away: { code: 'TUF', kit: '#0000ff' }, score: { home: 1, away: 0 },
      clock: { running: false, anchor_at: null, elapsed_ms: 60000, period: 1 }, period: 1, fouls: { home: 0, away: 0 }, timeouts: { home: 0, away: 0 } },
      scene: null, next_fixture: null, ads: [], sponsors: [{ caption: 'Big Sponsor', logo_path: 'a/b.png' }], power_play: null, branding: { primary: '#0a1a3f', secondary: '#f58220', logo_path: null, template: 'classic' },
      sponsor: null, layout }
    await page.goto(`${base}/overlay/${KEY}`)
    await page.locator('[data-bug]').waitFor()
    const r = await page.locator('[data-layer=score_bug]').evaluate((e) => { const b = e.getBoundingClientRect(); return [b.left / innerWidth * 100, b.top / innerHeight * 100, b.width / innerWidth * 100] })
    near(r[0], 20, 0.1, 'saved x')
    near(r[1], 30, 0.1, 'saved y')
    near(r[2], 30, 0.1, 'saved w')
    assert.equal(await page.locator('[data-ticker], [data-layer=ticker]').count(), 0, 'a hidden Layer is on the stream')
    // The score bug's text scales with its box: 30% wide is 3/4 of the default size.
    const px = await page.locator('[data-bug] [data-team=home]').evaluate((e) => parseFloat(getComputedStyle(e).fontSize))
    near(px, (3.2 * 720 / 100) * 0.75, 0.6, 'font scales with the Layer')
    // Without a saved Layout the default places are used.
    mock.state = { ...mock.state, layout: null, sponsors: [{ caption: 'Big Sponsor', logo_path: 'a/b.png' }] }
    await page.reload()
    await page.locator('[data-ticker]').waitFor()
    near(await page.locator('[data-layer=score_bug]').evaluate((e) => e.getBoundingClientRect().left / innerWidth * 100), 1.4, 0.1, 'default x')
    await context.close()
  }

  // --- Both themes, 200% text, reduced motion; every control named.
  for (const scheme of ['light', 'dark']) {
    const { context, page } = await fresh({ viewport: { width: 360, height: 800 } })
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' })
    await open(page)
    await page.evaluate(() => (document.documentElement.style.fontSize = '200%'))
    const bad = await page.evaluate(() => {
      const w = document.documentElement.clientWidth
      const out = []
      if (document.documentElement.scrollWidth > w) out.push(`page scrolls sideways (${document.documentElement.scrollWidth}px > ${w}px)`)
      for (const b of document.querySelectorAll('main button')) {
        if (b.classList.contains('layout-handle')) continue
        const r = b.getBoundingClientRect()
        if (r.left < 0 || r.right > w) out.push(`"${b.textContent.trim().slice(0, 30)}" spans ${r.left}-${r.right}px`)
      }
      return out
    })
    assert.deepEqual(bad, [], `${scheme}: 200% text, 360px wide`)
    // AA: the headings, list names and notes against the page; the selection outline and safe-area guide against the stage.
    const colours = await page.evaluate(() => {
      const c = (sel, prop = 'color') => getComputedStyle(document.querySelector(sel))[prop]
      const bg = getComputedStyle(document.body).backgroundColor
      return { bg, h1: c('h1'), row: c('.layout-row .body-strong'), meta: c('.meta'), outline: c('[data-layer=score_bug]', 'outlineColor'),
        safe: c('.layout-safe', 'borderTopColor'), stage: c('.layout-stage', 'backgroundColor'), card: c('.card', 'backgroundColor') }
    })
    const cardBg = colours.card.startsWith('rgba(0, 0, 0, 0)') ? colours.bg : colours.card
    for (const k of ['h1', 'row', 'meta']) assert.ok(ratio(rgb(colours[k]), rgb(k === 'h1' ? colours.bg : cardBg)) >= 4.5, `${scheme}: ${k} contrast ${ratio(rgb(colours[k]), rgb(cardBg))}`)
    // The stage is dark in both themes (a camera frame); the outline and guide are drawn against its darkest colour.
    const dark = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg-dark').trim())
    const d = [parseInt(dark.slice(1, 3), 16), parseInt(dark.slice(3, 5), 16), parseInt(dark.slice(5, 7), 16)]
    assert.ok(ratio(rgb(colours.outline), d) >= 3, `${scheme}: outline contrast`)
    assert.ok(ratio(rgb(colours.safe), d) >= 3, `${scheme}: safe-area guide contrast`)
    // Reduced motion: nothing on the canvas or the buttons animates.
    const moving = await page.evaluate(() => [...document.querySelectorAll('main *')].filter((e) => {
      const t = getComputedStyle(e).transitionDuration
      return t.split(',').some((x) => parseFloat(x) > 0) && !e.closest('[data-popup]')
    }).length)
    assert.equal(moving, 0, `${scheme}: something animates under reduced motion`)
    await context.close()
  }
  console.log('ok')
} finally {
  await browser.close()
  await server.close()
}
