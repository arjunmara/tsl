// Story 7.1 + 7.2 + 7.3 overlay check: Settings -> Overlay (paid and unpaid) and the public /overlay/:key page in real Chrome.
// Supabase is mocked by route interception (rest) and routeWebSocket (the Broadcast channel). The app is built with a fake
// Supabase URL into node_modules/.overlay-dist. `npm run check:overlay`. Needs Google Chrome.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'

const SUPA = 'https://fake.supabase.co'
const ME = '00000000-0000-4000-8000-000000000001'
const T = '22222222-0000-4000-8000-000000000001'
const NEW_KEY = 'n3w-AbC_123456789012345678901234567890123'
const KEY = 'k3y-AbC_123456789012345678901234567890123'
const outDir = 'node_modules/.overlay-dist'
Object.assign(process.env, { VITE_SUPABASE_URL: SUPA, VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fake' })
delete process.env.VITE_TURNSTILE_SITE_KEY
delete process.env.VITE_APP_URL
await build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } })
const server = await preview({ logLevel: 'silent', build: { outDir }, preview: { port: 4187 } })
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

const noRules = { foul_warning: null, timeouts_per_period: null, power_play_minutes: null }
const futsal = { foul_warning: 5, timeouts_per_period: 1, power_play_minutes: 2 }
const match = (home, away, clock, x = {}) => ({ match: { id: 'm1', status: 'live', periods: 2, rules: noRules, home: { code: 'OVA', kit: '#ff0000' }, away: { code: 'OVB', kit: '#0000ff' },
  score: { home, away }, clock, period: clock.period, fouls: { home: 0, away: 0 }, timeouts: { home: 0, away: 0 }, ...x.match }, scene: x.scene ?? null, next_fixture: x.next ?? null, ads: x.ads ?? [], sponsors: x.sponsors ?? [],
  power_play: x.power_play ?? null, layout: null, branding: { primary: '#0a1a3f', secondary: '#f58220', logo_path: null, template: 'classic', ...x.branding }, sponsor: x.sponsor ?? null })

const lum = ([r, g, b]) => [r, g, b].map((v) => v / 255).map((s) => (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0)
const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)
const rgb = (s) => s.match(/\d+/g).slice(0, 3).map(Number)

const browser = await chromium.launch({ channel: 'chrome' })
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }

/** mock.link: overlay_link's answer; mock.state: overlay_by_key's; mock.down: Supabase rest unreachable; mock.sockets: open Broadcast sockets. */
async function fresh({ signedIn = true } = {}) {
  const mock = { link: { key: KEY, paid: true }, state: {}, down: false, reads: 0, rotated: [], rotateRefuses: false, sockets: [], joined: [], delay: 0 }
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 720 } })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort())
  // Ad and logo images: a real 1x1 PNG, so a failed image (which the Overlay skips) is not what the checks see.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
  await context.route(`${SUPA}/storage/v1/object/public/**`, (r) => r.fulfill({ status: 200, headers: cors, contentType: 'image/png', body: png }))
  const json = (route, data) => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(data) })
  // Payment providers' "configured" probe: eSewa set up, Khalti not deployed; answered here so the check never reaches the internet.
  await context.route(`${SUPA}/functions/v1/**`, (r) => r.request().method() === 'OPTIONS' ? r.fulfill({ status: 204, headers: cors })
    : /pay-esewa\/configured$/.test(r.request().url()) ? r.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: '{"configured":true}' })
    : r.fulfill({ status: 404, headers: cors, body: '' }))
  await context.route(`${SUPA}/auth/v1/**`, (route) =>
    route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers: cors }) : json(route, session()))
  await context.route(`${SUPA}/rest/v1/**`, async (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    if (mock.down) return route.abort('internetdisconnected')
    const path = new URL(req.url()).pathname
    if (path === '/rest/v1/tournament') return json(route, [tournament])
    if (path === '/rest/v1/rpc/server_now') return json(route, new Date().toISOString())
    if (path === '/rest/v1/rpc/overlay_link') return json(route, mock.link)
    if (path === '/rest/v1/rpc/rotate_overlay_key') {
      mock.rotated.push(JSON.parse(req.postData()))
      if (mock.rotateRefuses) return json(route, { ok: false, code: 'not_authorized', message: 'Not allowed.' })
      mock.link = { key: NEW_KEY, paid: true }
      return json(route, { ok: true, code: null, message: 'New Overlay link made.' })
    }
    if (path === '/rest/v1/rpc/overlay_by_key') {
      mock.reads++
      assert.equal(JSON.parse(req.postData()).p_key, KEY)
      if (mock.delay) await new Promise((r) => setTimeout(r, mock.delay))
      return json(route, mock.state)
    }
    return req.method() === 'GET' ? json(route, []) : json(route, { ok: true, code: null, message: 'Done.' })
  })
  // The Broadcast channel: answer every join with ok, so the client counts as subscribed; push() sends a broadcast to every open socket.
  await context.routeWebSocket(/\/realtime\/v1\/websocket/, (ws) => {
    mock.sockets.push(ws)
    ws.onMessage((raw) => {
      const m = JSON.parse(String(raw))
      const [join, ref, topic, event] = Array.isArray(m) ? m : [m.join_ref, m.ref, m.topic, m.event]
      const reply = (payload) => ws.send(JSON.stringify(Array.isArray(m) ? [join, ref, topic, 'phx_reply', payload] : { join_ref: join, ref, topic, event: 'phx_reply', payload }))
      if (event === 'phx_join') mock.joined.push(topic)
      if (event === 'phx_join' || event === 'heartbeat') reply({ status: 'ok', response: { postgres_changes: [] } })
    })
  })
  mock.push = (payload) => {
    for (const ws of mock.sockets) {
      const topic = `realtime:overlay:${KEY}`
      const body = { type: 'broadcast', event: 'state', payload }
      ws.send(JSON.stringify([null, null, topic, 'broadcast', body]))
      ws.send(JSON.stringify({ join_ref: null, ref: null, topic, event: 'broadcast', payload: body }))
    }
  }
  if (signedIn) await context.addInitScript((v) => localStorage.setItem('sb-fake-auth-token', v), JSON.stringify(session()))
  const page = await context.newPage()
  return { context, mock, page }
}

const until = async (page, fn, what, ms = 8000) => {
  for (const t = Date.now(); !(await fn()); await page.waitForTimeout(50)) if (Date.now() - t > ms) assert.fail(`timed out: ${what}`)
}

try {
  // --- Settings: paid shows "Copy Overlay link", which copies the link and says where to paste it; the link holds the key only.
  {
    const { context, page } = await fresh()
    await page.goto(`${base}/t/${T}/settings`)
    await page.getByRole('button', { name: 'Open the Overlay link', exact: true }).click()
    await page.waitForURL((u) => u.pathname === `/t/${T}/settings/overlay`)
    await page.getByRole('button', { name: 'Copy Overlay link', exact: true }).click()
    await page.getByText("Copied. Paste it into OBS or PRISM's web widget.", { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${base}/overlay/${KEY}`)
    assert.equal(await page.getByText('The Overlay is part of the Paid tier.').count(), 0)
    await context.close()
  }
  // --- Settings: Make a new Overlay link (OV-1): Keep this link sends nothing; Make a new link sends once, reloads the key and copies the new link; a refusal says why.
  {
    const { context, mock, page } = await fresh()
    await page.goto(`${base}/t/${T}/settings/overlay`)
    const open = page.getByRole('button', { name: 'Make a new Overlay link', exact: true })
    await open.click()
    await page.getByRole('heading', { name: 'Make a new Overlay link?' }).waitFor()
    await page.getByText('The old link stops working at once. Paste the new link into PRISM (or OBS) before you go live.', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Keep this link', exact: true }).click()
    await page.getByRole('heading', { name: 'Make a new Overlay link?' }).waitFor({ state: 'hidden' })
    assert.equal(mock.rotated.length, 0, 'Keep this link sent a command')
    await open.click()
    await page.getByRole('button', { name: 'Make a new link', exact: true }).click()
    await page.getByText('New Overlay link made. Copy it into PRISM.', { exact: true }).waitFor()
    assert.equal(mock.rotated.length, 1)
    assert.equal(mock.rotated[0].tournament_id, T)
    await page.getByRole('button', { name: 'Copy Overlay link', exact: true }).click()
    await page.getByText("Copied. Paste it into OBS or PRISM's web widget.", { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${base}/overlay/${NEW_KEY}`)
    mock.rotateRefuses = true
    await open.click()
    await page.getByRole('button', { name: 'Make a new link', exact: true }).click()
    await page.getByRole('status').filter({ hasText: "Only this tournament's organisers can change it." }).waitFor()
    // Offline: disabled with its reason visible.
    await context.setOffline(true)
    await page.getByText('Making a new link needs a signal.', { exact: true }).waitFor()
    assert.equal(await open.isDisabled(), true)
    await context.close()
  }
  // --- Settings: not paid shows no link and no button.
  {
    const { context, mock, page } = await fresh()
    mock.link = { key: KEY, paid: false }
    await page.goto(`${base}/t/${T}/settings/overlay`)
    await page.getByText('Unlock for this Season', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Copy Overlay link' }).count(), 0)
    assert.ok(!(await page.content()).includes(KEY), 'the key is on an unpaid page')
    await context.close()
  }
  // --- Settings → Plan (Story 8.2): a gold "Paid" pill or a "Free tier" pill, and in words what the tier includes.
  for (const paid of [true, false]) {
    const { context, mock, page } = await fresh()
    mock.link = { key: KEY, paid }
    await page.goto(`${base}/t/${T}/settings`)
    await page.getByRole('button', { name: 'Open the plan', exact: true }).click()
    await page.waitForURL((u) => u.pathname === `/t/${T}/settings/plan`)
    const pill = page.locator('.ui-pill')
    await pill.waitFor()
    assert.equal(await pill.textContent(), paid ? 'Paid' : 'Free tier')
    assert.ok((await pill.getAttribute('class')).includes(paid ? 'ui-pill-done' : 'ui-pill-pending'))
    await page.getByText(paid ? /no "Made with" mark/ : /everything except the Overlay.*"Made with" mark/).waitFor()
    await page.getByText('All 5 graphics templates are available on both tiers.').waitFor()
    assert.ok(!(await page.content()).includes(KEY), 'the key is on the Plan page')
    await context.close()
  }
  // --- The Overlay page: signed out (outside the session guard), transparent before data, nothing for an empty state or no Match.
  {
    const { context, mock, page } = await fresh({ signedIn: false })
    mock.delay = 600
    mock.state = {}
    await page.goto(`${base}/overlay/${KEY}`)
    assert.equal(new URL(page.url()).pathname, `/overlay/${KEY}`, 'the Overlay redirected')
    for (const sel of ['html', 'body']) {
      assert.equal(await page.locator(sel).evaluate((e) => getComputedStyle(e).backgroundColor), 'rgba(0, 0, 0, 0)', `${sel} not transparent`)
    }
    await until(page, () => mock.reads > 0 && mock.joined.length > 0, 'read and subscribe')
    await page.waitForTimeout(900)
    assert.equal(await page.locator('#root *').count(), 0, 'content for an empty state')
    assert.equal(await page.locator('a, button, nav, [role=alert]').count(), 0, 'controls or navigation on the Overlay')
    assert.deepEqual(mock.joined, [`realtime:overlay:${KEY}`])
    // --- Data arrives: a plain score line, clock from its anchor on the server's time.
    const anchor = new Date(Date.now() - 1000).toISOString()
    mock.push(match(1, 0, { running: true, anchor_at: anchor, elapsed_ms: 64000, period: 1 }))
    const line = page.locator('[data-bug]')
    await until(page, async () => /^OVA1-0OVB/.test((await line.textContent().catch(() => '')) ?? ''), 'score bug')
    const first = await line.textContent()
    assert.match(first, /^OVA1-0OVB01:0[4-9]1stLIVE$/, first)
    assert.equal(await page.locator('a, button, nav, [role=alert], .save-bar').count(), 0, 'chrome on the Overlay')
    // --- A Broadcast replaces the state.
    mock.push(match(2, 0, { running: true, anchor_at: anchor, elapsed_ms: 64000, period: 1 }))
    await until(page, async () => /^OVA2-0OVB/.test(await line.textContent()), 'broadcast update')
    // --- Offline: the last score stays, the clock keeps running, no error appears.
    mock.down = true
    const before = await line.textContent()
    await page.waitForTimeout(2300)
    const after = await line.textContent()
    assert.match(after, /^OVA2-0OVB/)
    assert.notEqual(after, before, 'the clock stopped while offline')
    assert.equal(await page.locator('[role=alert]').count(), 0)
    assert.ok(!/error|offline|signal/i.test(await page.locator('body').innerText()), 'an error on stream')
    // --- No On-air Match: nothing shown again.
    mock.push({ ...match(0, 0, { running: false, anchor_at: null, elapsed_ms: 0, period: 0 }), match: null })
    await until(page, async () => (await page.locator('#root *').count()) === 0, 'nothing without a Match')
    await context.close()
  }
  // --- Story 7.2: the score bug's futsal layers, power play, contrast and sizes.
  {
    const { context, mock, page } = await fresh({ signedIn: false })
    mock.state = match(0, 0, { running: false, anchor_at: null, elapsed_ms: 0, period: 0 }, { match: { status: 'scheduled' } })
    await page.goto(`${base}/overlay/${KEY}`)
    const bug = page.locator('[data-bug]')
    const text = async () => ((await bug.textContent().catch(() => '')) ?? '')
    const show = async (s, until_) => { mock.push(s); await until(page, until_, 'state shown') }
    await until(page, async () => (await text()) !== '', 'first state')
    // Before kick-off: codes, 0-0, no period, no LIVE.
    assert.equal(await text(), 'OVA0-0OVB00:00')
    const now = () => new Date().toISOString()
    // Futsal rules: fouls with "Limit" at the warning, timeouts; and with no rules neither layer.
    await show(match(1, 0, { running: false, anchor_at: null, elapsed_ms: 60000, period: 1 }, { match: { rules: futsal, fouls: { home: 5, away: 2 }, timeouts: { home: 0, away: 1 } } }),
      async () => /Fouls/.test(await text()))
    assert.equal(await page.locator('[data-layers]').textContent(), 'Fouls OVA 5 Limit · OVB 2Timeouts OVA 0 · OVB 1', 'layers')
    assert.ok(!/Power play/.test(await text()))
    await show(match(1, 0, { running: false, anchor_at: null, elapsed_ms: 60000, period: 1 }, { match: { fouls: { home: 5, away: 2 } } }), async () => (await page.locator('[data-layers]').count()) === 0)
    // Power play: a red for away at 3:00, 2 minutes: counts down, then disappears; an earlier goal-ended one (null) shows nothing.
    const pp = { short: 'away', period: 1, start_ms: 180000, end_ms: 300000 }
    await show(match(0, 0, { running: true, anchor_at: now(), elapsed_ms: 297000, period: 1 }, { match: { rules: futsal }, power_play: pp }), async () => /Power play OVB 0:0[1-3]/.test(await text()))
    await until(page, async () => !/Power play/.test(await text()), 'power play counts down to 0 and goes')
    await show(match(0, 0, { running: true, anchor_at: now(), elapsed_ms: 200000, period: 1 }, { match: { rules: futsal }, power_play: pp }), async () => /Power play OVB 1:/.test(await text()))
    await show(match(1, 0, { running: true, anchor_at: now(), elapsed_ms: 240000, period: 1 }, { match: { rules: futsal }, power_play: null }), async () => !/Power play/.test(await text()))
    // Contrast: pale brand primary and pale kits still give 4.5:1 on every text layer.
    await show(match(0, 0, { running: true, anchor_at: now(), elapsed_ms: 1000, period: 1 }, { match: { rules: futsal, home: { code: 'OVA', kit: '#ffffcc' }, away: { code: 'OVB', kit: '#202020' } },
      branding: { primary: '#ffff99' } }), async () => /OVA/.test(await text()) && (await bug.evaluate((e) => getComputedStyle(e.firstChild).backgroundColor)) !== 'rgb(10, 26, 63)')
    const worst = async () => page.evaluate(() => {
      const bgOf = (el) => { for (let e = el; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (c !== 'rgba(0, 0, 0, 0)') return c } return 'rgb(0, 0, 0)' }
      return [...document.querySelectorAll('[data-bug] span')].filter((e) => e.textContent.trim()).map((e) => [e.textContent, getComputedStyle(e).color, bgOf(e)])
    })
    for (const [what, fg, bg] of await worst()) assert.ok(ratio(rgb(fg), rgb(bg)) >= 4.5, `contrast of "${what}": ${fg} on ${bg}`)
    // 720p: everything inside the viewport and nothing overlapping; 1080p: text at least 32px.
    await show(match(2, 3, { running: true, anchor_at: now(), elapsed_ms: 1000, period: 3 }, { match: { rules: futsal, periods: 2, fouls: { home: 5, away: 5 } }, power_play: { short: 'home', period: 3, start_ms: 0, end_ms: 120000 } }),
      async () => /ET1/.test(await text()) && /Power play/.test(await text()))
    // The default ticker clears the score bug even with fouls, timeouts and a power play all showing.
    await show(match(2, 3, { running: true, anchor_at: now(), elapsed_ms: 1000, period: 3 }, { match: { rules: futsal, periods: 2, fouls: { home: 5, away: 5 }, timeouts: { home: 1, away: 1 } },
      power_play: { short: 'home', period: 3, start_ms: 0, end_ms: 120000 }, sponsors: [{ caption: 'Big Sponsor', logo_path: 'a/b.png' }] }), async () => (await page.locator('[data-ticker]').count()) === 1)
    for (const [w, h] of [[1280, 720], [1920, 1080], [640, 360]]) {
      await page.setViewportSize({ width: w, height: h })
      const [bugBottom, tickerTop] = await page.evaluate(() => [document.querySelector('[data-bug]').getBoundingClientRect().bottom, document.querySelector('[data-ticker]').getBoundingClientRect().top])
      assert.ok(bugBottom <= tickerTop, `the ticker overlaps the score bug at ${w}x${h}: ${bugBottom} > ${tickerTop}`)
    }
    await page.setViewportSize({ width: 1280, height: 720 })
    for (const [w, h] of [[1280, 720], [1920, 1080]]) {
      await page.setViewportSize({ width: w, height: h })
      const boxes = await page.evaluate(() => [...document.querySelectorAll('[data-bug] > div:first-child > *, [data-layers] > *')].map((e) => {
        const r = e.getBoundingClientRect(); return { t: e.textContent, x: r.x, y: r.y, r: r.right, b: r.bottom, f: parseFloat(getComputedStyle(e).fontSize) }
      }))
      for (const x of boxes) assert.ok(x.x >= 0 && x.y >= 0 && x.r <= w && x.b <= h, `${x.t} outside ${w}x${h}`)
      for (const [i, a] of boxes.entries()) for (const c of boxes.slice(i + 1)) assert.ok(a.r <= c.x + 0.5 || c.r <= a.x + 0.5 || a.b <= c.y + 0.5 || c.b <= a.y + 0.5, `${a.t} overlaps ${c.t} at ${w}x${h}`)
      if (h === 1080) for (const x of boxes) if (x.t) assert.ok(x.f >= 32, `${x.t} is ${x.f}px at 1080p`)
    }
    await context.close()
  }
  // --- Story 7.3: the scenes the database derives: break (half-time, full time, a plain break) with ads, starting soon, none, and back to the score bug.
  {
    const { context, mock, page } = await fresh({ signedIn: false })
    mock.state = match(1, 2, { running: false, anchor_at: null, elapsed_ms: 1200000, period: 1, interval: true }, { scene: 'break', ads: ['ads/a.png', 'ads/b.png'] })
    await page.goto(`${base}/overlay/${KEY}`)
    const card = page.locator('[data-card]')
    const words = async () => ((await card.textContent().catch(() => '')) ?? '')
    const show = async (st, until_) => { mock.push(st); await until(page, until_, 'scene shown') }
    await until(page, async () => /Half-time/.test(await words()), 'half-time card')
    assert.match(await words(), /^Half-timeOVA1-2OVB$/, await words())
    assert.equal(await page.locator('[data-bug]').count(), 0)
    // Ads on a light plate, one at a time, the next after 10 seconds.
    const ad = () => page.locator('[data-ads] img').getAttribute('src')
    await until(page, async () => (await page.locator('[data-ads] img').count()) === 1, 'an ad')
    assert.match(await ad(), /\/ads\/a\.png$/)
    assert.equal(await page.locator('[data-ads]').evaluate((e) => getComputedStyle(e).backgroundColor), 'rgb(255, 255, 255)', 'ads are not on a light plate')
    await until(page, async () => /\/ads\/b\.png$/.test((await ad()) ?? ''), 'the next ad', 12000)
    // Contrast and size: every text layer 4.5:1 on its fill, at least 32px at 1080p, inside the frame at 720p and 1080p.
    for (const [w, h] of [[1280, 720], [1920, 1080]]) {
      await page.setViewportSize({ width: w, height: h })
      const boxes = await page.evaluate(() => {
        const bgOf = (el) => { for (let e = el; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (c !== 'rgba(0, 0, 0, 0)') return c } return 'rgb(0, 0, 0)' }
        return [...document.querySelectorAll('[data-card] span')].filter((e) => e.textContent.trim() && e.textContent !== '-').map((e) => {
          const r = e.getBoundingClientRect(); return { t: e.textContent, x: r.x, y: r.y, r: r.right, b: r.bottom, f: parseFloat(getComputedStyle(e).fontSize), fg: getComputedStyle(e).color, bg: bgOf(e) }
        })
      })
      for (const x of boxes) {
        assert.ok(x.x >= 0 && x.y >= 0 && x.r <= w && x.b <= h, `${x.t} outside ${w}x${h}`)
        assert.ok(ratio(rgb(x.fg), rgb(x.bg)) >= 4.5, `contrast of "${x.t}": ${x.fg} on ${x.bg}`)
        if (h === 1080) assert.ok(x.f >= 32, `${x.t} is ${x.f}px at 1080p`)
      }
    }
    // A finished Match: "Full time" for 2 minutes from when the page heard of it (the whistle was 10 minutes ago), then a clear stream; a scene picked by hand before the whistle does not hold.
    const whistled = (ago, x) => match(2, 2, { running: false, anchor_at: new Date(Date.now() - ago).toISOString(), elapsed_ms: 2400000, period: 2, interval: false }, { scene: 'score_bug', match: { status: 'finished', ...x } })
    await show(whistled(600_000), async () => /Full time/.test(await words()))
    assert.equal(await page.locator('[data-bug]').count(), 0, 'the score bug stayed after the match')
    mock.state = whistled(600_000)
    await page.reload()
    await page.waitForTimeout(1500)
    assert.equal(await page.locator('[data-layer]').count(), 0, 'the Overlay still runs long after the match')
    mock.push(whistled(118_000))
    await until(page, async () => /Full time/.test(await words()), 'full time within 2 minutes')
    await until(page, async () => (await page.locator('[data-layer]').count()) === 0, 'full time ends by itself', 6000)
    await show(match(0, 0, { running: true, anchor_at: new Date().toISOString(), elapsed_ms: 0, period: 1 }, {}), async () => (await page.locator('[data-bug]').count()) === 1)
    // Full time, and a plain break (a manual scene mid-period).
    await show(match(2, 2, { running: false, anchor_at: null, elapsed_ms: 2400000, period: 2, interval: false }, { scene: 'break', match: { status: 'finished' } }), async () => /Full time/.test(await words()))
    await show(match(2, 2, { running: true, anchor_at: new Date().toISOString(), elapsed_ms: 100000, period: 2 }, { scene: 'break' }), async () => /^BreakOVA2-2OVB$/.test(await words()))
    // Starting soon: the Teams, the kick-off in BS and AD and the time in Nepal; no kick-off says so; no Match needed.
    const soon = (x) => ({ ...match(0, 0, { running: false, anchor_at: null, elapsed_ms: 0, period: 0 }), match: null, scene: 'starting_soon', next_fixture: { home: 'OVA', away: 'OVC', home_name: 'Ov A FC', away_name: 'Ov C FC', kickoff_at: null, ...x } })
    await show(soon({ kickoff_at: '2026-10-31T10:00:00+00:00' }), async () => /Starting soon/.test(await words()))
    assert.equal(await words(), 'Starting soonOv A FC v Ov C FCSaturday · Kartik 14, 2083 BS (31 Oct 2026) · 15:45 Nepal time')
    await show(soon({}), async () => /Time to be announced/.test(await words()))
    assert.equal(await words(), 'Starting soonOv A FC v Ov C FCTime to be announced')
    // Line-ups (0066): both Teams side by side, shirt number and name only, at the break screen's place; no lineups in the state: nothing but the popup.
    const side = (code, n) => ({ code, name: `${code} FC`, kit: code === 'OVA' ? '#ff0000' : '#0000ff',
      starters: Array.from({ length: n }, (_, i) => ({ number: i + 1, name: `${code} Starter ${i + 1}` })),
      bench: Array.from({ length: n }, (_, i) => ({ number: i === 0 ? null : 20 + i, name: `${code} Bench ${i + 1}` })) })
    const lineups = (n) => ({ ...match(0, 0, { running: false, anchor_at: null, elapsed_ms: 0, period: 0 }, { scene: 'lineups' }), scene: 'lineups', lineups: { home: side('OVA', n), away: side('OVB', n) } })
    for (const [w, h] of [[1920, 1080], [1280, 720]]) {
      await page.setViewportSize({ width: w, height: h })
      await show(lineups(12), async () => (await page.locator('[data-lineup]').count()) === 2)
      const g = await page.evaluate(() => {
        const bgOf = (el) => { for (let e = el; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (c !== 'rgba(0, 0, 0, 0)') return c } return 'rgb(0, 0, 0)' }
        const cols = [...document.querySelectorAll('[data-lineup]')].map((c) => c.getBoundingClientRect())
        const box = document.querySelector('[data-scene=lineups]').getBoundingClientRect()
        const leaves = [...document.querySelectorAll('[data-lineup] span, [data-lineup] > div > div')].filter((e) => e.children.length === 0 && e.textContent.trim())
        return { cols: cols.map((r) => r.x), box: { x: box.x, y: box.y, r: box.right, b: box.bottom }, text: document.querySelector('[data-scene=lineups]').innerText,
          ink: leaves.map((e) => { const r = e.getBoundingClientRect(); return { t: e.textContent, b: r.bottom, fg: getComputedStyle(e).color, bg: bgOf(e) } }) }
      })
      assert.ok(g.cols[0] < g.cols[1], 'home is left')
      assert.ok(g.box.x >= 0 && g.box.y >= 0 && g.box.r <= w && g.box.b <= h, `line-ups outside ${w}x${h}`)
      assert.ok(g.ink.every((x) => x.b <= g.box.b), 'a row spilled out of the box')
      for (const x of g.ink) assert.ok(ratio(rgb(x.fg), rgb(x.bg)) >= 4.5, `contrast of "${x.t}": ${x.fg} on ${x.bg}`)
      assert.match(g.text, /OVA · OVA FC[\s\S]*Starting[\s\S]*1\s+OVA Starter 1[\s\S]*Bench[\s\S]*OVA Bench 1/i)
      assert.ok(!/null|undefined/.test(g.text), 'a missing number printed')
      assert.equal(await page.locator('a, button, nav, [role=alert]').count(), 0, 'controls on the line-ups')
    }
    await page.setViewportSize({ width: 1920, height: 1080 })
    await show({ ...lineups(2), lineups: null }, async () => (await page.locator('#root *').count()) === 0)
    // None: transparent. Then the score bug returns with the scene.
    await show({ ...soon({}), scene: 'none', next_fixture: null }, async () => (await page.locator('#root *').count()) === 0)
    await show(match(1, 0, { running: true, anchor_at: new Date().toISOString(), elapsed_ms: 1000, period: 1 }, { scene: 'score_bug' }), async () => (await page.locator('[data-bug]').count()) === 1)
    assert.equal(await page.locator('[data-card]').count(), 0)
    // A manual scene with no Match shows nothing for the score bug and the break.
    await show({ ...soon({}), scene: 'score_bug' }, async () => (await page.locator('#root *').count()) === 0)
    assert.equal(await page.locator('a, button, nav, [role=alert]').count(), 0, 'controls on a scene')
    await context.close()
  }
  // --- Story 7.4: the Sponsor ticker (score bug only, none without Sponsors) and the ad pop-up.
  {
    const sponsors = [{ caption: 'First Sponsor', logo_path: 'sp/1.png' }, { caption: 'Big Sponsor', logo_path: 'sp/2.png' }, { caption: 'Third Sponsor', logo_path: 'sp/3.png' }]
    const bug = (x = {}) => match(1, 0, { running: true, anchor_at: new Date().toISOString(), elapsed_ms: 1000, period: 1 }, { scene: 'score_bug', sponsors, ...x })
    const { context, mock, page } = await fresh({ signedIn: false })
    await page.setViewportSize({ width: 1920, height: 1080 })
    mock.state = bug()
    await page.goto(`${base}/overlay/${KEY}`)
    await page.locator('[data-ticker]').waitFor()
    // Under the score bug: a cell per Sponsor (and the copy of the first that closes the loop), caption 4.5:1 on its fill, logo on a light plate.
    assert.equal(await page.locator('[data-sponsor]').count(), 4)
    assert.deepEqual(await page.locator('[data-caption]').evaluateAll((l) => l.slice(0, 3).map((e) => e.textContent)), ['First Sponsor', 'Big Sponsor', 'Third Sponsor'])
    const look = await page.locator('[data-caption]').first().evaluate((e) => {
      let bg = 'rgb(0, 0, 0)'
      for (let n = e; n; n = n.parentElement) { const c = getComputedStyle(n).backgroundColor; if (c !== 'rgba(0, 0, 0, 0)') { bg = c; break } }
      return { fg: getComputedStyle(e).color, bg, plate: getComputedStyle(e.parentElement.querySelector('img')).backgroundColor, f: parseFloat(getComputedStyle(e).fontSize) }
    })
    assert.ok(ratio(rgb(look.fg), rgb(look.bg)) >= 4.5, `ticker caption contrast: ${look.fg} on ${look.bg}`)
    assert.equal(look.plate, 'rgb(255, 255, 255)', 'ticker logo not on a light plate')
    assert.ok(look.f >= 32, `ticker caption ${look.f}px at 1080p`)
    // Measured speed at 1920x1080: it pauses first, then moves, never faster than 60 px/s.
    const xs = []
    const t0 = Date.now()
    while (Date.now() - t0 < 6500) { { const x = await page.locator('[data-sponsor]').first().evaluate((e) => e.getBoundingClientRect().x); xs.push([Date.now(), x]) }; await page.waitForTimeout(100) }
    let top = 0
    // Speed over windows of at least a second, so the timing of one sample cannot decide it.
    for (let i = 0; i < xs.length; i++) for (let j = i + 1; j < xs.length; j++) if (xs[j][0] - xs[i][0] >= 1000) top = Math.max(top, Math.abs(xs[j][1] - xs[i][1]) / ((xs[j][0] - xs[i][0]) / 1000))
    assert.ok(xs.at(-1)[1] < xs[0][1] - 20, 'the ticker never moved')
    assert.ok(Math.abs(xs.find(([t]) => t - t0 > 1000)[1] - xs[0][1]) < 1, 'no pause on the first Sponsor')
    assert.ok(top <= 60, `ticker speed ${top.toFixed(1)} px/s at 1080p`)
    // The ticker is part of the score bug only: not on the break card; absent with no Sponsors.
    mock.push(bug({ scene: 'break' }))
    await until(page, async () => (await page.locator('[data-card]').count()) === 1, 'break')
    assert.equal(await page.locator('[data-ticker]').count(), 0, 'a ticker on the break card')
    mock.push(bug({ sponsors: [] }))
    await until(page, async () => (await page.locator('[data-bug]').count()) === 1 && (await page.locator('[data-ticker]').count()) === 0, 'no ticker without Sponsors')
    // Pop-up: the ad image in a frame, fading in over >= 300 ms; the logo on a light plate with no ad; a new one replaces it; it clears at `until` with no broadcast.
    const pop = (caption, ad, secs) => ({ caption, logo_path: `sp/${caption}.png`, ad_path: ad, until: new Date(Date.now() + secs * 1000).toISOString() })
    mock.push(bug({ sponsor: pop('A', 'ads/a.png', 4) }))
    const img = page.locator('[data-popup] img')
    await until(page, async () => (await img.count()) === 1, 'a pop-up')
    assert.match(await img.getAttribute('src'), /\/ads\/a\.png$/)
    assert.ok(parseFloat(await page.locator('[data-popup]').evaluate((e) => getComputedStyle(e).transitionDuration)) >= 0.3, 'fade under 300ms')
    await until(page, async () => (await page.locator('[data-popup]').evaluate((e) => getComputedStyle(e).opacity)) === '1', 'faded in')
    assert.equal(await img.evaluate((e) => getComputedStyle(e.parentElement).backgroundColor), 'rgb(255, 255, 255)')
    mock.push(bug({ sponsor: pop('B', null, 4) }))
    await until(page, async () => /\/sp\/B\.png$/.test((await img.getAttribute('src').catch(() => '')) ?? ''), 'a no-ad Sponsor shows its logo')
    assert.equal(await page.locator('[data-popup]').count(), 1, 'two pop-ups at once')
    await until(page, async () => (await page.locator('[data-popup]').count()) === 0, 'the pop-up clears at until', 8000)
    // An already-passed `until` shows nothing.
    mock.push(bug({ sponsor: pop('C', 'ads/c.png', -5) }))
    await page.waitForTimeout(600)
    assert.equal(await page.locator('[data-popup]').count(), 0, 'an expired pop-up showed')
    await context.close()
  }
  // --- Story 7.4, reduced motion: the ticker steps with no movement and the pop-up has no fade.
  {
    const sponsors = [{ caption: 'First Sponsor', logo_path: 'sp/1.png' }, { caption: 'Big Sponsor', logo_path: 'sp/2.png' }]
    const { context, mock, page } = await fresh({ signedIn: false })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    mock.state = match(1, 0, { running: true, anchor_at: new Date().toISOString(), elapsed_ms: 1000, period: 1 }, { scene: 'score_bug', sponsors,
      sponsor: { caption: 'A', logo_path: 'sp/A.png', ad_path: 'ads/a.png', until: new Date(Date.now() + 60000).toISOString() } })
    await page.goto(`${base}/overlay/${KEY}`)
    await page.locator('[data-ticker]').waitFor()
    assert.equal(await page.locator('[data-sponsor]').count(), 2, 'a loop copy under reduced motion')
    const strip = page.locator('[data-ticker] > div')
    const x = () => page.locator('[data-ticker] [data-caption]').first().evaluate((e) => Math.round(e.getBoundingClientRect().x))
    const first = await x()
    assert.equal(await strip.evaluate((e) => getComputedStyle(e).transitionDuration), '0s', 'a ticker transition under reduced motion')
    await until(page, async () => (await x()) !== first, 'the ticker steps', 9000)
    assert.equal(await strip.evaluate((e) => getComputedStyle(e).transitionDuration), '0s')
    assert.equal(await page.locator('[data-popup]').evaluate((e) => getComputedStyle(e).transitionDuration), '0s', 'a pop-up fade under reduced motion')
    await context.close()
  }
  // --- Reconnect: a new subscription reads the state again.
  {
    const { context, mock, page } = await fresh({ signedIn: false })
    mock.state = match(3, 1, { running: false, anchor_at: null, elapsed_ms: 125000, period: 2 })
    await page.goto(`${base}/overlay/${KEY}`)
    const line = page.locator('[data-bug]')
    await until(page, async () => (await line.textContent().catch(() => '')) === 'OVA3-1OVB02:052ndLIVE', 'first read')
    const reads = mock.reads
    mock.state = match(4, 1, { running: false, anchor_at: null, elapsed_ms: 130000, period: 2 })
    for (const ws of mock.sockets) ws.close()
    await until(page, async () => mock.reads > reads && (await line.textContent()) === 'OVA4-1OVB02:102ndLIVE', 'catch-up after reconnect', 20000)
    await context.close()
  }
  // --- CLOCK-1: a period left running for 25 minutes reads its limit and "Time up"; added time counts on from the limit.
  {
    const { context, mock, page } = await fresh({ signedIn: false })
    mock.state = match(1, 0, { running: true, anchor_at: new Date(Date.now() - 25 * 60000).toISOString(), elapsed_ms: 0, period: 1, limit_ms: 1200000, added: false })
    await page.goto(`${base}/overlay/${KEY}`)
    const line = page.locator('[data-bug]')
    await until(page, async () => (await line.textContent().catch(() => '')) === 'OVA1-0OVB20:001stTime upLIVE', 'Time up at the limit')
    mock.push(match(1, 0, { running: true, anchor_at: new Date(Date.now() - 45000).toISOString(), elapsed_ms: 1200000, period: 1, limit_ms: 1200000, added: true }))
    await until(page, async () => /^OVA1-0OVB20:00 \+0:4[5-9]1stLIVE$/.test((await line.textContent().catch(() => '')) ?? ''), 'added time')
    mock.push(match(1, 0, { running: false, anchor_at: null, elapsed_ms: 1290000, period: 1, limit_ms: 1200000, added: true }))
    await until(page, async () => (await line.textContent().catch(() => '')) === 'OVA1-0OVB20:00 +1:301stLIVE', 'paused in added time')
    await context.close()
  }
  console.log('ok')
} finally {
  await browser.close()
  await server.close()
}
