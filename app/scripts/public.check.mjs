// FT-6a public tournament page check: /f/:key signed out (tabs, gated names, kept read when the server is unreachable, off page) and the Settings
// row "Public page" (turn on, copy the link). Supabase is mocked by route interception. The app is built with a fake Supabase URL into
// node_modules/.public-dist. `npm run check:public`. Needs Google Chrome.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'

const SUPA = 'https://fake.supabase.co'
const ME = '00000000-0000-4000-8000-000000000001'
const T = '22222222-0000-4000-8000-000000000001'
const KEY = 'a1b2c3d4e5f6'
const outDir = 'node_modules/.public-dist'
Object.assign(process.env, { VITE_SUPABASE_URL: SUPA, VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fake' })
delete process.env.VITE_TURNSTILE_SITE_KEY
delete process.env.VITE_APP_URL
await build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } })
const server = await preview({ logLevel: 'silent', build: { outDir }, preview: { port: 4210 } })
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

const PA = 't1', PB = 't2'
// What the database sends: the minor without consent is already "#10 PB"; there is no date of birth anywhere.
const PAGE = {
  key: KEY, tournament: 'Gulmi Cup', season: { number: 1, status: 'started', starts_on: '2026-11-01', venue: 'Tamghas Court' },
  teams: [{ id: PA, name: 'Pub Alpha', code: 'PA', kit: '#ff0000', withdrawn: false }, { id: PB, name: 'Pub Beta', code: 'PB', kit: null, withdrawn: false }],
  matches: [
    { id: 'm1', ord: 1, stage: 'league', round: 'Round 1', label: null, home: PA, away: PB, home_src: null, away_src: null, kick_off: '2026-11-01T04:15:00Z', status: 'finished', hg: 2, ag: 1, home_pens: null, away_pens: null, walkover: false },
    { id: 'm2', ord: 2, stage: 'league', round: 'Round 2', label: null, home: PB, away: PA, home_src: null, away_src: null, kick_off: '2026-11-08T04:15:00Z', status: 'scheduled', hg: null, ag: null, home_pens: null, away_pens: null, walkover: false },
    { id: 'm4', ord: 4, stage: 'league', round: 'Round 3', label: null, home: PA, away: PB, home_src: null, away_src: null, kick_off: '2026-11-15T04:15:00Z', status: 'finished', hg: null, ag: null, home_pens: null, away_pens: null, walkover: false, forfeit_to: PA },
    { id: 'm3', ord: 3, stage: 'knockout', round: 'Final', label: 'F1', home: null, away: null, home_src: 'Winner SF1', away_src: 'Winner SF2', kick_off: null, status: 'scheduled', hg: null, ag: null, home_pens: null, away_pens: null, walkover: false },
  ],
  standings: [{ grp: 0, pos: 1, team: PA, p: 1, w: 1, d: 0, l: 0, gf: 2, ga: 1, gd: 1, pts: 3, provisional: false }, { grp: 0, pos: 2, team: PB, p: 1, w: 0, d: 0, l: 1, gf: 1, ga: 2, gd: -1, pts: 0, provisional: false }],
  scorers: [{ name: 'Adult Aarav', team: PA, goals: 2 }, { name: '#10 PB', team: PB, goals: 1 }],
  events: [{ match_id: 'm1', kind: 'goal', card: null, own_goal: false, minute: 5, team: PA, name: 'Adult Aarav' },
    { match_id: 'm1', kind: 'goal', card: null, own_goal: false, minute: 9, team: PB, name: '#10 PB' },
    { match_id: 'm1', kind: 'card', card: 'yellow', own_goal: false, minute: 12, team: PA, name: 'A PA Player' }],
}

const browser = await chromium.launch({ channel: 'chrome' })
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }

/** mock.page: public_page's answer (null = off); mock.down: rest unreachable; mock.link and mock.set: the Organiser's row and its commands. */
async function fresh({ signedIn = false } = {}) {
  const mock = { page: PAGE, down: false, reads: 0, link: { key: null, enabled: false, name: null }, set: [], names: [], live: { matches: [] }, liveReads: 0, sockets: [], joined: [], noJoin: false }
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 360, height: 740 } })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort())
  const json = (route, data) => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(data) })
  await context.route(`${SUPA}/auth/v1/**`, (route) => route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers: cors }) : json(route, session()))
  await context.route(`${SUPA}/rest/v1/**`, async (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    if (mock.down) return route.abort('internetdisconnected')
    const path = new URL(req.url()).pathname
    if (path === '/rest/v1/tournament') return json(route, [tournament])
    if (path === '/rest/v1/rpc/server_now') return json(route, new Date().toISOString())
    if (path === '/rest/v1/rpc/public_page') {
      mock.reads++
      assert.ok([KEY, 'gulmi-cup'].includes(JSON.parse(req.postData()).p_key))
      return json(route, mock.page)
    }
    if (path === '/rest/v1/rpc/public_live') {
      mock.liveReads++
      return json(route, mock.live)
    }
    if (path === '/rest/v1/rpc/public_page_link') return json(route, mock.link)
    if (path === '/rest/v1/rpc/set_public_page') {
      const a = JSON.parse(req.postData())
      mock.set.push(a)
      mock.link = { ...mock.link, key: mock.link.key ?? KEY, enabled: a.enabled }
      return json(route, { ok: true, code: null, message: 'Done.' })
    }
    if (path === '/rest/v1/rpc/set_public_page_name') {
      const a = JSON.parse(req.postData())
      mock.names.push(a)
      if (a.name === 'taken-name') return json(route, { ok: false, code: 'name_taken', message: 'Taken.' })
      mock.link = { ...mock.link, name: a.name }
      return json(route, { ok: true, code: null, message: 'Done.' })
    }
    return req.method() === 'GET' ? json(route, []) : json(route, { ok: true, code: null, message: 'Done.' })
  })
  // The Broadcast channel: joins are answered ok (or refused with mock.noJoin); push() sends a broadcast to every open socket.
  await context.routeWebSocket(/\/realtime\/v1\/websocket/, (ws) => {
    mock.sockets.push(ws)
    ws.onMessage((raw) => {
      const m = JSON.parse(String(raw))
      const [join, ref, topic, event] = Array.isArray(m) ? m : [m.join_ref, m.ref, m.topic, m.event]
      const reply = (payload) => ws.send(JSON.stringify(Array.isArray(m) ? [join, ref, topic, 'phx_reply', payload] : { join_ref: join, ref, topic, event: 'phx_reply', payload }))
      if (event === 'phx_join') mock.joined.push(topic)
      if (event === 'phx_join') reply(mock.noJoin ? { status: 'error', response: { reason: 'refused' } } : { status: 'ok', response: { postgres_changes: [] } })
      else if (event === 'heartbeat') reply({ status: 'ok', response: {} })
    })
  })
  mock.push = (payload) => {
    for (const ws of mock.sockets) {
      const topic = `realtime:public:${KEY}`
      const body = { type: 'broadcast', event: 'state', payload }
      ws.send(JSON.stringify([null, null, topic, 'broadcast', body]))
      ws.send(JSON.stringify({ join_ref: null, ref: null, topic, event: 'broadcast', payload: body }))
    }
  }
  if (signedIn) await context.addInitScript((v) => localStorage.setItem('sb-fake-auth-token', v), JSON.stringify(session()))
  return { context, mock, page: await context.newPage() }
}
const until = async (page, fn, what, ms = 8000) => {
  for (const t = Date.now(); !(await fn()); await page.waitForTimeout(50)) if (Date.now() - t > ms) assert.fail(`timed out: ${what}`)
}
const tab = (page, name) => page.getByRole('tab', { name, exact: true })

try {
  // --- The page, signed out: no redirect, tabs, a result with its goals, a gated minor shown as shirt and code, no date of birth.
  {
    const { context, mock, page } = await fresh()
    await page.goto(`${base}/f/${KEY}`)
    await page.getByRole('heading', { name: 'Gulmi Cup' }).waitFor()
    assert.equal(new URL(page.url()).pathname, `/f/${KEY}`, 'the page redirected')
    assert.deepEqual(await page.getByRole('tab').allTextContents(), ['Matches', 'Table', 'Scorers', 'Teams'])
    assert.equal(await page.locator('.save-status, [data-save-status]').count(), 0, 'the Save status shows on the public page')
    await page.getByText('Coming up', { exact: true }).waitFor()
    await page.getByText('Results', { exact: true }).waitFor()
    await page.getByText('Winner SF1', { exact: true }).waitFor()
    // BS and AD, as elsewhere: 1 Nov 2026 is Kartik 15, 2083 (a Sunday).
    await page.getByText(/Sunday · Kartik 15, 2083 BS \(1 Nov 2026\) · 10:00/).waitFor()
    await page.getByText('5′ Goal · Adult Aarav (PA)').waitFor()
    await page.getByText('9′ Goal · #10 PB (PB)').waitFor()
    await page.getByText('12′ Yellow card · A PA Player (PA)').waitFor()
    await page.getByText('3–0 forfeit', { exact: true }).waitFor()
    await page.getByText('Played 0–0', { exact: true }).waitFor()
    assert.equal(await page.locator('li.is-withdrawn').count(), 1)
    await tab(page, 'Table').click()
    await page.getByRole('table').waitFor()
    await page.getByText('Knockout bracket').waitFor()
    await tab(page, 'Scorers').click()
    await page.getByText('#10 PB').waitFor()
    await tab(page, 'Teams').click()
    await page.getByText('Pub Beta', { exact: true }).waitFor()
    // Arrow keys move between the tabs.
    await tab(page, 'Teams').focus()
    await page.keyboard.press('ArrowRight')
    assert.equal(await tab(page, 'Matches').getAttribute('aria-selected'), 'true')
    const html = await page.content()
    assert.ok(!/2012|date_of_birth|Minor Sunil|given_by/.test(html), 'personal data on the page')
    assert.equal(mock.reads, 1)
    assert.deepEqual(mock.joined, [], 'subscribed with no live Match')
    await context.close()
  }
  // --- FT-8: opened by its link name the page renders and the live channel is the key's topic.
  {
    const { context, mock, page } = await fresh()
    mock.page = { ...PAGE, matches: [...PAGE.matches, { ...PAGE.matches[0], id: 'm6', ord: 6, status: 'live', hg: 0, ag: 0 }] }
    await page.goto(`${base}/f/gulmi-cup`)
    await page.getByRole('heading', { name: 'Gulmi Cup' }).waitFor()
    await until(page, () => mock.joined.includes(`realtime:public:${KEY}`), 'channel joined by key topic')
    assert.deepEqual([...new Set(mock.joined)], [`realtime:public:${KEY}`])
    await context.close()
  }
  // --- Live (FT-6b): the channel is joined only while a Match is live; a broadcast changes the score and shows the goal; the live card opens to goals by minute;
  // when the last live Match ends the page is read again for its result.
  const liveMatch = { id: 'm5', ord: 5, stage: 'league', round: 'Round 4', label: null, home: PA, away: PB, home_src: null, away_src: null, kick_off: '2026-11-22T04:15:00Z', status: 'live', hg: 0, ag: 0, home_pens: null, away_pens: null, walkover: false }
  const state = (hg, events = []) => ({ matches: [{ id: 'm5', home: PA, away: PB, status: 'live', hg, ag: 0, home_pens: null, away_pens: null,
    clock: { running: true, anchor_at: new Date(Date.now() - 65_000).toISOString(), elapsed_ms: 0, period: 1, limit_ms: 1_200_000, added: false }, events }] })
  const goal = { kind: 'goal', card: null, own_goal: false, minute: 1, team: PA, name: '#7 PA' }
  {
    const { context, mock, page } = await fresh()
    mock.page = { ...PAGE, matches: [...PAGE.matches, liveMatch] }
    mock.live = state(0)
    await page.goto(`${base}/f/${KEY}`)
    await page.getByText('Live now', { exact: true }).waitFor()
    await until(page, () => mock.joined.includes(`realtime:public:${KEY}`), 'channel joined')
    assert.deepEqual([...new Set(mock.joined)], [`realtime:public:${KEY}`], 'another channel joined')
    const clock = page.locator('[data-live-clock]')
    await until(page, async () => /^01:0[5-9]$/.test((await clock.textContent()) ?? ''), `running clock: ${await clock.textContent()}`)
    mock.push(state(1, [goal]))
    await page.getByLabel('score').first().waitFor()
    await until(page, async () => (await page.getByLabel('score').first().textContent()) === '1–0', 'score from the broadcast')
    await page.getByText('1′ Goal · #7 PA (PA)').waitFor()
    await page.getByRole('button', { name: /Open the live match/ }).click()
    await page.getByRole('button', { name: /Close the live match/ }).waitFor()
    const reads = mock.reads
    mock.page = { ...PAGE, matches: [...PAGE.matches, { ...liveMatch, status: 'finished', hg: 1, ag: 0 }] }
    mock.push({ matches: [] })
    await until(page, () => mock.reads > reads, 'page read again after the Match ended')
    await page.getByText('Live now', { exact: true }).waitFor({ state: 'hidden' })
    await context.close()
  }
  // --- Opened before kick-off: a Match still to play makes the page read itself again (every 60 s; here 2 s), and a Match gone live is picked up.
  {
    const { context, mock, page } = await fresh()
    await page.goto(`${base}/f/${KEY}?poll=1000`)
    await page.getByText('Coming up', { exact: true }).waitFor()
    assert.deepEqual(mock.joined, [])
    mock.page = { ...PAGE, matches: [...PAGE.matches, liveMatch] }
    mock.live = state(0)
    await page.getByText('Live now', { exact: true }).waitFor({ timeout: 10_000 })
    await until(page, () => mock.joined.includes(`realtime:public:${KEY}`), 'channel joined after the Match went live')
    await context.close()
  }
  // --- Kick-off falls between the two reads: the live state already has the Match, the page's list not yet. The page must go on reading.
  {
    const { context, mock, page } = await fresh()
    mock.live = state(0)
    await page.goto(`${base}/f/${KEY}?poll=1000`)
    await until(page, () => mock.liveReads > 0, 'live state read')
    await page.waitForTimeout(300)
    mock.page = { ...PAGE, matches: [...PAGE.matches, liveMatch] }
    await page.getByText('Live now', { exact: true }).waitFor({ timeout: 10_000 })
    const reads = mock.reads
    await page.waitForTimeout(2500)
    assert.equal(mock.reads, reads, 'still reading the page once its list has the live Match')
    await context.close()
  }
  // --- Live without the channel: polling every 30 s (here ?poll=1000) until it joins.
  {
    const { context, mock, page } = await fresh()
    mock.page = { ...PAGE, matches: [...PAGE.matches, liveMatch] }
    mock.live = state(0)
    mock.noJoin = true
    await page.goto(`${base}/f/${KEY}?poll=1000`)
    await page.getByText('Live now', { exact: true }).waitFor()
    await until(page, () => mock.liveReads > 0, 'first live read')
    mock.live = state(2, [goal])
    await until(page, async () => (await page.getByLabel('score').first().textContent()) === '2–0', 'score from the poll', 8000)
    assert.ok(mock.liveReads >= 2)
    await context.close()
  }
  // --- Offline: the server unreachable shows the last read kept on this phone; with nothing kept it says so; an off page says it is not public (and forgets the kept read).
  {
    const { context, mock, page } = await fresh()
    await page.goto(`${base}/f/${KEY}`)
    await page.getByRole('heading', { name: 'Gulmi Cup' }).waitFor()
    mock.down = true
    await page.reload()
    await page.getByRole('heading', { name: 'Gulmi Cup' }).waitFor()
    await page.getByText('No signal. Showing what was last saved on this phone.').waitFor()
    await page.getByText('Results', { exact: true }).waitFor()
    mock.down = false
    mock.page = null
    await page.reload()
    await page.getByRole('heading', { name: 'This page is not public.' }).waitFor()
    assert.equal(await page.evaluate((k) => localStorage.getItem(`tsl-public:${k}`), KEY), null)
    mock.down = true
    await page.reload()
    await page.getByRole('heading', { name: 'No signal and nothing saved yet.' }).waitFor()
    await page.getByRole('button', { name: 'Open the tournament again', exact: true }).waitFor()
    await context.close()
  }
  // --- Settings: "Public page" is off at first; turning it on sends set_public_page, then the link is copied (the key only).
  {
    const { context, mock, page } = await fresh({ signedIn: true })
    await page.goto(`${base}/t/${T}/settings`)
    await page.getByText('Off: nobody can open the link.').waitFor()
    assert.equal(await page.getByRole('button', { name: 'Copy the public link' }).count(), 0)
    await page.getByRole('button', { name: 'Turn on the public page', exact: true }).click()
    await page.getByRole('button', { name: 'Copy the public link', exact: true }).waitFor()
    assert.deepEqual(mock.set.map((a) => [a.tournament_id, a.enabled]), [[T, true]])
    await page.getByRole('button', { name: 'Copy the public link', exact: true }).click()
    await page.getByText('Copied. Paste it into Facebook, WhatsApp or a QR code.').waitFor()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${base}/f/${KEY}`)
    // FT-7: the QR sheet: a non-blank canvas of at least 280 px, the link text, and a 1080x1080 PNG download.
    await page.getByRole('button', { name: 'Show the public link as a QR code', exact: true }).click()
    const sheet = page.getByRole('dialog', { name: 'Public page QR code' })
    await sheet.getByText(`${base}/f/${KEY}`, { exact: true }).waitFor()
    const qr = sheet.getByRole('img', { name: `QR code for ${base}/f/${KEY}` })
    await qr.waitFor()
    assert.ok((await qr.boundingBox()).width >= 280, 'the QR is under 280 px')
    await page.waitForFunction(() => document.querySelector('dialog canvas')?.getContext('2d').getImageData(0, 0, 560, 560).data.some((v, i) => i % 4 === 0 && v === 0))
    const [dl] = await Promise.all([page.waitForEvent('download'), sheet.getByRole('button', { name: 'Download the QR code', exact: true }).click()])
    assert.equal(dl.suggestedFilename(), 'public-page-qr.png')
    const png = readFileSync(await dl.path())
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1080, 1080])
    await sheet.getByRole('button', { name: 'Close the QR code', exact: true }).click()
    // FT-8: the link name: suggested from the tournament name, saved, refused in words when taken, the QR keeps the key link.
    await page.getByText('Letters, numbers and hyphens, like gulmi-cup').waitFor()
    await page.getByRole('textbox', { name: 'Link name' }).fill('taken-name')
    await page.getByRole('button', { name: 'Save the link name', exact: true }).click()
    await page.locator('p.meta[role="status"]', { hasText: 'Another tournament already uses that name. Choose another.' }).waitFor()
    await page.getByRole('textbox', { name: 'Link name' }).fill('Bad Name')
    await page.getByRole('textbox', { name: 'Link name' }).blur()
    await page.getByText('Use 3 to 40 lowercase letters, numbers and hyphens, with no double hyphens.').waitFor()
    await page.getByRole('textbox', { name: 'Link name' }).fill('gulmi-cup')
    await page.getByRole('button', { name: 'Save the link name', exact: true }).click()
    await page.getByRole('button', { name: 'Copy the named link', exact: true }).waitFor()
    assert.deepEqual(mock.names.map((a) => a.name), ['taken-name', 'gulmi-cup'])
    await page.getByRole('button', { name: 'Copy the named link', exact: true }).click()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${base}/f/gulmi-cup`)
    await page.getByRole('button', { name: 'Show the public link as a QR code', exact: true }).click()
    await sheet.getByText(`${base}/f/${KEY}`, { exact: true }).waitFor()
    await sheet.getByRole('button', { name: 'Close the QR code', exact: true }).click()
    await page.getByRole('button', { name: 'Remove the link name', exact: true }).click()
    await page.getByRole('button', { name: 'Copy the named link' }).waitFor({ state: 'detached' })
    assert.equal(mock.names.at(-1).name, null)
    await page.getByRole('button', { name: 'Turn off the public page', exact: true }).click()
    await page.getByText('Off: nobody can open the link.').waitFor()
    assert.equal(await page.getByRole('button', { name: 'Show the public link as a QR code' }).count(), 0)
    assert.equal(mock.set.at(-1).enabled, false)
    await context.close()
  }
  console.log('ok')
} finally {
  await browser.close()
  server.httpServer.close()
}
