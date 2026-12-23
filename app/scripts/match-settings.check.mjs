// FT-13 match settings check: an Organiser changes one Match's settings before kick-off (a sheet; confirmed first once the Season has started), or its
// whole round, and goes back to the Season's; a group Match offers no extra time; a live Match is locked; the card says how a Match differs; no signal
// says so; a conflict shows the Match as it is now. Real Chrome, Supabase mocked. `npm run check:match-settings`. Needs Google Chrome.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'

const SUPA = 'https://fake.supabase.co'
const ME = '00000000-0000-4000-8000-000000000001'
const T = '22222222-0000-4000-8000-000000000001'
const S = '22222222-0000-4000-8000-000000000009'
const outDir = 'node_modules/.match-settings-dist'
Object.assign(process.env, { VITE_SUPABASE_URL: SUPA, VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fake' })
delete process.env.VITE_APP_URL
await build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } })
const server = await preview({ logLevel: 'silent', build: { outDir }, preview: { port: 4212 } })
const base = server.resolvedUrls.local[0].replace(/\/$/, '')

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
function session() {
  const exp = Math.floor(Date.now() / 1000) + 3600
  const jwt = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: ME, email: 'org@example.com', exp, role: 'authenticated', aud: 'authenticated' })}.sig`
  const user = { id: ME, aud: 'authenticated', role: 'authenticated', email: 'org@example.com', email_confirmed_at: '2026-11-08T00:00:00Z',
    app_metadata: {}, user_metadata: {}, identities: [{ id: 'i1' }], created_at: '2026-11-08T00:00:00Z' }
  return { access_token: jwt, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: 'rt', user }
}
const tid = (n) => `55555555-0000-4000-8000-${String(n).padStart(12, '0')}`
const mid = (n) => `77777777-0000-4000-8000-${String(n).padStart(12, '0')}`
const teams = ['RTM', 'RE8', 'DAB', 'TFC'].map((c, i) => ({ id: tid(i + 1), name: `${c} United`, code: c, kit_colour: '#1d4ed8', status: 'approved', registration_link: [], version: 1 }))
// 1: a group Match; 2 and 3: semi-finals to play; 4: a live semi-final.
const rows = () => [['group', 'Group A', 1, 2, 'scheduled'], ['knockout', 'Semi-final', 1, 2, 'scheduled'], ['knockout', 'Semi-final', 3, 4, 'scheduled'], ['knockout', 'Semi-final', 1, 4, 'live']]
  .map(([stage, round, h, a, status], i) => ({ id: mid(i + 1), stage, round, label: null, ord: i + 1, home_team_id: tid(h), away_team_id: tid(a), home_src: null, away_src: null,
    kick_off: '2026-11-14T02:25:00Z', version: 1, status, settings: null }))

const browser = await chromium.launch({ channel: 'chrome' })
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }

async function fresh({ status = 'started' } = {}) {
  const season = { id: S, number: 1, status, setup_step: 7, version: 3, description: '', rules: '', photo_consent: 'Photos may be posted.', starts_on: '2026-11-10', ends_on: '2026-11-24',
    registration_deadline: '2026-11-03', structure: 'groups_knockout', group_count: 1, teams_per_group: 4, qualifiers_per_group: 2, format_preset: 'custom', periods: 2, period_minutes: 20,
    period_lengths: null, clock: 'running', half_time_minutes: 15, extra_time: true, extra_time_periods: 2, extra_time_minutes: 5, shootout: true, substitutions: 'rolling' }
  const mock = { matches: rows(), calls: [], next: [] }
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 900 } })
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort())
  const json = (route, data) => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(data) })
  await context.route(`${SUPA}/auth/v1/**`, (route) => route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers: cors }) : json(route, session()))
  await context.route(`${SUPA}/rest/v1/**`, (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    const path = new URL(req.url()).pathname
    if (path === '/rest/v1/tournament') return json(route, [{ id: T, name: 'Gulmi Cup', brand_primary: '#0a1a3f', brand_secondary: '#f58220', logo_path: null, version: 1, season: [season] }])
    if (path === '/rest/v1/team') return json(route, teams)
    if (path === '/rest/v1/season') return json(route, [{ fixtures_published_at: '2026-11-12T00:00:00Z' }])
    if (path === '/rest/v1/match') return json(route, mock.matches)
    if (path === '/rest/v1/rpc/server_now') return json(route, new Date().toISOString())
    if (path === '/rest/v1/rpc/start_check') return json(route, { ready: false, teams: [], reason: 'x' })
    if (path !== '/rest/v1/rpc/set_match_format') return json(route, [])
    const a = JSON.parse(req.postData())
    mock.calls.push(a)
    const forced = mock.next.shift()
    if (forced) return json(route, forced(a))
    const m = mock.matches.find((x) => x.id === a.match_id)
    assert.equal(a.expected_version, m.version, 'sent a stale version')
    // As the server: only the differences are kept (these cases change the lengths and extra time).
    const w = a.settings
    const n = w && { ...(w.period_lengths.join() !== '20,20' ? { periods: w.periods, period_minutes: w.period_minutes, period_lengths: w.period_lengths } : {}),
      ...(w.extra_time === false ? { extra_time: false } : {}), ...(w.extra_time_minutes !== undefined && w.extra_time_minutes !== 5 ? { extra_time_minutes: w.extra_time_minutes } : {}) }
    for (const x of mock.matches) {
      if (x.status !== 'scheduled' || !(x.id === m.id || (a.whole_round && x.round === m.round))) continue
      x.settings = n && Object.keys(n).length ? n : null
      x.version++
    }
    return json(route, { ok: true, code: null, message: 'ok', version: m.version })
  })
  await context.addInitScript((v) => localStorage.setItem('sb-fake-auth-token', v), JSON.stringify(session()))
  const page = await context.newPage()
  await page.emulateMedia({ colorScheme: 'light' })
  return { context, mock, page }
}

const until = async (page, fn, what, ms = 8000) => {
  for (const t = Date.now(); !(await fn()); await page.waitForTimeout(50)) if (Date.now() - t > ms) assert.fail(`timed out: ${what}`)
}
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const text = (scope, t) => scope.getByText(t, { exact: true })
const CHANGE = "Change this Match's settings"
const panel = (page) => page.getByRole('region', { name: 'Match settings' })
const sheet = (page) => page.locator('dialog[open][data-stackable]')
const ask = (page) => page.locator('dialog[open]:not([data-stackable])')
const closed = (page) => until(page, async () => (await page.locator('dialog[open]').count()) === 0, 'sheets closed')
const openSheet = async (page, n) => {
  if (n) await page.goto(`${base}/t/${T}/m/${mid(n)}`)
  await button(panel(page), CHANGE).click()
  await sheet(page).getByLabel('Periods', { exact: true }).waitFor()
}
const fill = async (page, label, v) => {
  await sheet(page).getByLabel(label, { exact: true }).fill(v)
  await sheet(page).getByLabel(label, { exact: true }).blur()
}
const cards = async (page) => {
  await page.goto(`${base}/t/${T}`)
  await page.getByRole('tab', { name: 'Matches' }).click()
  await page.locator('.match-card').first().waitFor()
  return page.locator('.match-card').allInnerTexts()
}

try {
  // --- Before the start: one Match, no confirmation. A bad number is said and sends nothing; the card says how it differs; then back to the Season's.
  {
    const { context, mock, page } = await fresh({ status: 'registration' })
    await openSheet(page, 2)
    await text(panel(page), '2 × 20 min · half-time 15 min · extra time 2 × 5 min').waitFor()
    assert.equal(await button(sheet(page), "Go back to the Season's settings").count(), 0, 'a reset with nothing to reset')
    await fill(page, 'Minutes for 1st half', '61')
    await button(sheet(page), "Save this Match's settings").click()
    await text(sheet(page), 'Use a whole number from 1 to 60.').waitFor()
    assert.equal(mock.calls.length, 0, 'a bad number was sent')
    await fill(page, 'Minutes for 1st half', '15')
    await fill(page, 'Minutes for 2nd half', '15')
    await sheet(page).getByLabel('Straight to penalties').check()
    assert.equal(await sheet(page).getByLabel('Extra-time periods').count(), 0, 'extra-time lengths shown for straight to penalties')
    await button(sheet(page), "Save this Match's settings").click()
    await text(page, 'Match settings saved').waitFor()
    await closed(page)
    const { command_id, ...sent } = mock.calls[0]
    assert.ok(command_id)
    assert.deepEqual(sent, { season_id: S, match_id: mid(2), expected_version: 1, whole_round: false,
      settings: { periods: 2, period_minutes: 15, period_lengths: [15, 15], half_time_minutes: 15, extra_time: false } })
    await text(panel(page), '2 × 15 min · half-time 15 min · straight to penalties').waitFor()
    await text(panel(page), "This Match's own settings").waitFor()
    const c = await cards(page)
    assert.match(c[1], /2 × 15 min · straight to penalties/)
    assert.ok(!/min|penalties/.test(c[0] + c[2] + c[3]), 'a Match like the Season says its settings')
    await openSheet(page, 2)
    await button(sheet(page), "Go back to the Season's settings").click()
    await text(panel(page), "The Season's settings").waitFor()
    assert.equal(mock.calls[1].settings, null)
    assert.equal(mock.calls[1].expected_version, 2)
    await context.close()
  }
  // --- Once started: the whole round, confirmed first; Cancel sends nothing and keeps the sheet. Three periods add a length field.
  {
    const { context, mock, page } = await fresh()
    await openSheet(page, 2)
    await fill(page, 'Periods', '3')
    assert.equal(await sheet(page).getByLabel('Minutes for period 3').inputValue(), '20')
    await fill(page, 'Minutes for period 3', '10')
    await fill(page, 'Minutes per extra-time period', '7')
    await sheet(page).getByLabel('Use for every Match in this round').check()
    await button(sheet(page), "Save this round's settings").click()
    await ask(page).getByRole('heading', { name: 'Change the settings of every Semi-final Match still to play?' }).waitFor()
    await text(ask(page), 'This is logged.').waitFor()
    await button(ask(page), 'Cancel').click()
    assert.equal(mock.calls.length, 0, 'Cancel sent the change')
    assert.equal(await sheet(page).getByLabel('Periods', { exact: true }).inputValue(), '3', 'Cancel lost the change')
    await button(sheet(page), "Save this round's settings").click()
    await button(ask(page), "Change this round's settings").click()
    await text(page, 'Saved. Logged in the Activity log.').waitFor()
    await closed(page)
    assert.equal(mock.calls.length, 1)
    assert.equal(mock.calls[0].confirmed, true)
    assert.equal(mock.calls[0].whole_round, true)
    const c = await cards(page)
    for (const i of [1, 2]) assert.match(c[i], /20 \+ 20 \+ 10 min · extra time 2 × 7 min/)
    assert.ok(!/ min/.test(c[0] + c[3]), 'the group or live Match changed')
    await context.close()
  }
  // --- A group Match has no extra-time choices and sends none; a live Match is locked.
  {
    const { context, mock, page } = await fresh()
    await openSheet(page, 1)
    await text(panel(page), '2 × 20 min · half-time 15 min').waitFor()
    assert.equal(await sheet(page).getByText(/extra|penalties/i).count(), 0, 'a group Match offers extra time')
    await fill(page, 'Half-time (minutes)', '10')
    await button(sheet(page), "Save this Match's settings").click()
    await button(ask(page), CHANGE).click()
    await text(page, 'Saved. Logged in the Activity log.').waitFor()
    assert.deepEqual(Object.keys(mock.calls[0].settings).sort(), ['half_time_minutes', 'period_lengths', 'period_minutes', 'periods'])
    await page.goto(`${base}/t/${T}/m/${mid(4)}`)
    await text(panel(page), 'The Match has kicked off, so its settings are fixed.').waitFor()
    assert.equal(await button(page, CHANGE).count(), 0, 'a live Match can be changed')
    await context.close()
  }
  // --- Someone else first: said in the sheet, which then shows the Match as it is now. Kicked off meanwhile: locked.
  {
    const { context, mock, page } = await fresh({ status: 'registration' })
    await openSheet(page, 3)
    mock.next.push(() => {
      Object.assign(mock.matches[2], { version: 5, settings: { periods: 1, period_minutes: 30, period_lengths: [30] } })
      return { ok: false, code: 'version_conflict', message: 'x', conflict: { current_version: 5, current: {}, changed_by: '', changed_at: new Date().toISOString() } }
    })
    await fill(page, 'Half-time (minutes)', '10')
    await button(sheet(page), "Save this Match's settings").click()
    await text(sheet(page), 'Someone else changed this first.').waitFor()
    await until(page, async () => (await sheet(page).getByLabel('Periods', { exact: true }).inputValue()) === '1', 'the sheet shows their version')
    mock.next.push(() => (Object.assign(mock.matches[2], { version: 6, status: 'live' }), { ok: false, code: 'match_started', message: 'x' }))
    await button(sheet(page), "Save this Match's settings").click()
    await closed(page)
    await text(panel(page), 'The Match has kicked off, so its settings are fixed.').waitFor()
    await context.close()
  }
  // --- No signal: said in place of the button, and in a sheet already open.
  {
    const { context, mock, page } = await fresh({ status: 'registration' })
    await openSheet(page, 2)
    await context.setOffline(true)
    await text(sheet(page), "Changing this Match's settings needs a signal.").waitFor()
    assert.equal(await button(sheet(page), "Save this Match's settings").isDisabled(), true)
    await button(sheet(page), 'Close the match settings').click()
    await closed(page)
    await text(panel(page), "Changing this Match's settings needs a signal.").waitFor()
    assert.equal(await button(page, CHANGE).count(), 0)
    assert.equal(mock.calls.length, 0)
    await context.close()
  }
  console.log('ok')
} finally {
  await browser.close()
  await server.close()
}
