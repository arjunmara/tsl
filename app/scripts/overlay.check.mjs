// Story 7.1 overlay check: Settings -> Overlay (paid and unpaid) and the public /overlay/:key page in real Chrome.
// Supabase is mocked by route interception (rest) and routeWebSocket (the Broadcast channel). The app is built with a fake
// Supabase URL into node_modules/.overlay-dist. `npm run check:overlay`. Needs Google Chrome.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'

const SUPA = 'https://fake.supabase.co'
const ME = '00000000-0000-4000-8000-000000000001'
const T = '22222222-0000-4000-8000-000000000001'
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

const match = (home, away, clock) => ({ match: { id: 'm1', home: { code: 'OVA', kit: '#ff0000' }, away: { code: 'OVB', kit: '#0000ff' }, score: { home, away },
  clock, period: clock.period, fouls: { home: 0, away: 0 }, timeouts: { home: 0, away: 0 } }, scene: null, next_fixture: null, power_play: null, layout: null,
  branding: { primary: '#0a1a3f', secondary: '#f58220', logo_path: null, template: 'classic' }, sponsor: null })

const browser = await chromium.launch({ channel: 'chrome' })
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }

/** mock.link: overlay_link's answer; mock.state: overlay_by_key's; mock.down: Supabase rest unreachable; mock.sockets: open Broadcast sockets. */
async function fresh({ signedIn = true } = {}) {
  const mock = { link: { key: KEY, paid: true }, state: {}, down: false, reads: 0, sockets: [], joined: [], delay: 0 }
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 720 } })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort())
  const json = (route, data) => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(data) })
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
  // --- Settings: not paid shows no link and no button.
  {
    const { context, mock, page } = await fresh()
    mock.link = { key: KEY, paid: false }
    await page.goto(`${base}/t/${T}/settings/overlay`)
    await page.getByText('The Overlay is part of the Paid tier.', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Copy Overlay link' }).count(), 0)
    assert.ok(!(await page.content()).includes(KEY), 'the key is on an unpaid page')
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
    const line = page.locator('#root > div')
    await until(page, async () => /OVA 1 - 0 OVB/.test((await line.textContent().catch(() => '')) ?? ''), 'score line')
    const first = await line.textContent()
    assert.match(first, /^OVA 1 - 0 OVB · 01:0[4-9] · 1st$/, first)
    assert.ok(parseFloat(await line.evaluate((e) => getComputedStyle(e).fontSize)) >= 32, 'text under 32px')
    assert.equal(await page.locator('a, button, nav, [role=alert], .save-bar').count(), 0, 'chrome on the Overlay')
    // --- A Broadcast replaces the state.
    mock.push(match(2, 0, { running: true, anchor_at: anchor, elapsed_ms: 64000, period: 1 }))
    await until(page, async () => /OVA 2 - 0 OVB/.test(await line.textContent()), 'broadcast update')
    // --- Offline: the last score stays, the clock keeps running, no error appears.
    mock.down = true
    const before = await line.textContent()
    await page.waitForTimeout(2300)
    const after = await line.textContent()
    assert.match(after, /OVA 2 - 0 OVB/)
    assert.notEqual(after, before, 'the clock stopped while offline')
    assert.equal(await page.locator('[role=alert]').count(), 0)
    assert.ok(!/error|offline|signal/i.test(await page.locator('body').innerText()), 'an error on stream')
    // --- No On-air Match: nothing shown again.
    mock.push({ ...match(0, 0, { running: false, anchor_at: null, elapsed_ms: 0, period: 0 }), match: null })
    await until(page, async () => (await page.locator('#root *').count()) === 0, 'nothing without a Match')
    await context.close()
  }
  // --- Reconnect: a new subscription reads the state again.
  {
    const { context, mock, page } = await fresh({ signedIn: false })
    mock.state = match(3, 1, { running: false, anchor_at: null, elapsed_ms: 125000, period: 2 })
    await page.goto(`${base}/overlay/${KEY}`)
    const line = page.locator('#root > div')
    await until(page, async () => (await line.textContent().catch(() => '')) === 'OVA 3 - 1 OVB · 02:05 · 2nd', 'first read')
    const reads = mock.reads
    mock.state = match(4, 1, { running: false, anchor_at: null, elapsed_ms: 130000, period: 2 })
    for (const ws of mock.sockets) ws.close()
    await until(page, async () => mock.reads > reads && (await line.textContent()) === 'OVA 4 - 1 OVB · 02:10 · 2nd', 'catch-up after reconnect', 20000)
    await context.close()
  }
  console.log('ok')
} finally {
  await browser.close()
  await server.close()
}
