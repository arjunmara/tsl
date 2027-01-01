// Story 4.3 clock check: Start, Pause and Resume clock, two pages within 1 s, the period button (2 x 20 without extra time, knockout with extra time),
// Period dividers newest first, Correct the clock, End the match (focus on Cancel), wake lock on return, an offline pause. Real Chrome, Supabase mocked
// by route interception. `npm run check:clock`. Needs Google Chrome.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'

const SUPA = 'https://fake.supabase.co'
const ORG = '00000000-0000-4000-8000-000000000001'
const ANON = '00000000-0000-4000-8000-0000000000a1'
const T = '22222222-0000-4000-8000-000000000001'
const S = '22222222-0000-4000-8000-000000000009'
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcde'
const DEVICE = '33333333-0000-4000-8000-000000000001'
const outDir = 'node_modules/.clock-dist'
Object.assign(process.env, { VITE_SUPABASE_URL: SUPA, VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fake', VITE_TURNSTILE_SITE_KEY: '1x00000000000000000000AA' })
delete process.env.VITE_APP_URL
await build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } })
const server = await preview({ logLevel: 'silent', build: { outDir }, preview: { port: 4199 } })
const base = server.resolvedUrls.local[0].replace(/\/$/, '')

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
function session(id, anonymous) {
  const exp = Math.floor(Date.now() / 1000) + 3600
  const email = anonymous ? '' : 'org@example.com'
  const jwt = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: id, email, exp, role: 'authenticated', aud: 'authenticated', is_anonymous: anonymous })}.sig`
  const user = { id, aud: 'authenticated', role: 'authenticated', email, is_anonymous: anonymous, app_metadata: {}, user_metadata: {},
    identities: [{ id: 'i1' }], created_at: '2026-11-08T00:00:00Z', ...(anonymous ? {} : { email_confirmed_at: '2026-11-08T00:00:00Z' }) }
  return { access_token: jwt, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: `rt-${id}`, user }
}
const tid = (n) => `55555555-0000-4000-8000-${String(n).padStart(12, '0')}`
const mid = (n) => `77777777-0000-4000-8000-${String(n).padStart(12, '0')}`
const pid = (t, n) => `88888888-0000-4000-8000-${String(t).padStart(6, '0')}${String(n).padStart(6, '0')}`
const TEAMS = [{ id: tid(1), name: 'Red Tigers', code: 'RTM', kit: '#ff0000', n: 16 }, { id: tid(2), name: 'Eight Eagles', code: 'RE8', kit: '#0000ff', n: 10 },
  { id: tid(3), name: 'Green FC', code: 'GFC', kit: '#00aa00', n: 10 }]
const byId = (id) => TEAMS.find((t) => t.id === id)
const squad = (t) => Array.from({ length: t.n }, (_, i) => ({ player_id: pid(TEAMS.indexOf(t) + 1, i + 1), name: `${t.code} Player ${i + 1}`, shirt: i + 1 }))


const browser = await chromium.launch({ channel: 'chrome' })
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }

// M1: group Match, 2 periods, no extra time. M2: knockout Match with 2 extra-time periods. Both have line-ups and are held by the organiser's phone.
const lineup = (t) => ({ team_id: t, starters: [pid(1, 1)], bench: [], kit_colour: '#ff0000' })
const mock = { calls: [], events: {}, now: Date.now() }
const matches = [
  { id: mid(1), stage: 'group', round: 'Group A', label: null, ord: 1, home_team_id: tid(1), away_team_id: tid(2), status: 'scheduled', kick_off: null, et: 0 },
  { id: mid(2), stage: 'knockout', round: 'Final', label: 'F', ord: 2, home_team_id: tid(1), away_team_id: tid(3), status: 'scheduled', kick_off: null, et: 2 },
  // CLOCK-1: M3 left running for 25 minutes of a 20-minute period in a running-clock Format; M4 reaches its limit on screen, in a stopped-clock Format.
  { id: mid(3), stage: 'group', round: 'Group B', label: null, ord: 3, home_team_id: tid(1), away_team_id: tid(2), status: 'live', kick_off: null, et: 0, fmt: 'running',
    clock: { running: true, anchor_at: new Date(Date.now() - 25 * 60000).toISOString(), elapsed_ms: 0, period: 1, interval: false, limit_ms: 1200000, added: false } },
  { id: mid(4), stage: 'group', round: 'Group C', label: null, ord: 4, home_team_id: tid(1), away_team_id: tid(2), status: 'live', kick_off: null, et: 0, fmt: 'stopped',
    clock: { running: true, anchor_at: new Date().toISOString(), elapsed_ms: 0, period: 1, interval: false, limit_ms: 3000, added: false } },
].map((m) => ({ home_src: null, away_src: null, version: 1, clock: { running: false, anchor_at: null, elapsed_ms: 0, period: 0, interval: false }, ...m }))
for (const m of matches) mock.events[m.id] = []

function consoleFor(id) {
  const m = matches.find((x) => x.id === id)
  const teams = [m.home_team_id, m.away_team_id].map((t, i) => ({ team_id: t, name: byId(t).name, code: byId(t).code, registered_kit: byId(t).kit, side: i === 0 ? 'home' : 'away',
    squad: squad(byId(t)), lineup: { starters: [pid(TEAMS.indexOf(byId(t)) + 1, 1)], bench: [], kit_colour: byId(t).kit, version: 1 } }))
  return { match: { id, season_id: S, tournament_id: T, stage: m.stage, round: m.round, label: m.label, kick_off: m.kick_off, status: m.status, season_status: 'started', version: m.version },
    rules: { starters: 1, max_bench: 9, periods: 2, extra_time_periods: m.et, ...(m.fmt ? { clock: m.fmt, period_lengths: [20, 25] } : {}) }, clock: m.clock, score: { home: 0, away: 0 }, events: mock.events[id],
    holder: true, held: true, on_air: id === mid(1), teams }
}

// The server's rules for a clock command, as the migration decides them.
function step(m, cmd, a) {
  const c = m.clock
  const at = Math.min(Date.parse(a.at), Date.now())
  const raw = c.elapsed_ms + (c.running ? at - Date.parse(c.anchor_at) : 0)
  const el = c.limit_ms != null && !c.added ? Math.min(raw, c.limit_ms) : raw
  const to = (p) => ({ ...c, anchor_at: new Date(at).toISOString(), ...p })
  const ev = (kind, period, ms) => mock.events[m.id].unshift({ id: a.command_id, kind, period, minute: Math.floor(ms / 60000), entered_at: new Date(at).toISOString(), home: 0, away: 0 })
  if (cmd === 'start_clock') {
    if (c.period === 0) { m.status = 'live'; m.clock = to({ running: true, elapsed_ms: 0, period: 1 }); ev('period_start', 1, 0) } else m.clock = to({ running: true })
  } else if (cmd === 'add_time') m.clock = to({ running: true, elapsed_ms: c.running ? raw : c.limit_ms, added: true })
  else if (cmd === 'pause_clock') m.clock = to({ running: false, elapsed_ms: el })
  else if (cmd === 'set_clock') { m.clock = to({ elapsed_ms: a.elapsed_ms }); ev('clock_set', c.period, a.elapsed_ms) }
  else if (cmd === 'undo_period') { m.clock = to({ running: a.resume, interval: false }); const i = mock.events[m.id].findIndex((e) => e.kind === 'period_end'); mock.events[m.id].splice(i, 1) }
  else if (cmd === 'end_match') { m.status = 'finished'; m.clock = to({ running: false, elapsed_ms: el }); ev('match_end', c.period, el) }
  else if (c.interval || (c.period === 2 && m.et)) { m.clock = to({ running: true, elapsed_ms: 0, period: c.period + 1, interval: false }); ev('period_start', c.period + 1, 0) }
  else { m.clock = to({ running: false, elapsed_ms: el, interval: true }); ev('period_end', c.period, el) }
  m.version += 1
}

async function ctx() {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 900 } })
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort())
  const json = (route, data) => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(data) })
  await context.route(`${SUPA}/auth/v1/**`, (route) => route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers: cors }) : json(route, session(ORG, false)))
  await context.route(`${SUPA}/rest/v1/**`, (route) => {
    const req = route.request()
    if (mock.offline) return route.abort('internetdisconnected')
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    const path = new URL(req.url()).pathname
    if (path === '/rest/v1/rpc/server_now') return json(route, new Date().toISOString())
    if (!req.postData()) return json(route, [])
    const a = JSON.parse(req.postData())
    const cmd = path.replace('/rest/v1/rpc/', '')
    if (cmd === 'console_match') return json(route, consoleFor(a.p_match_id))
    // UX-4: M1 is on air with a manual "Starting soon" picked at period 0; the server ends it once the period changes (its stamp no longer matches).
    if (cmd === 'live_scene') return json(route, matches[0].clock.period === 0 ? 'starting_soon' : 'auto')
    if (cmd === 'stream_sponsors') return json(route, [])
    if (/^(take_scoring|start_clock|pause_clock|next_period|set_clock|end_match|undo_period|add_time)$/.test(cmd)) {
      mock.calls.push({ ...a, cmd, seen: Date.now() })
      if (cmd !== 'take_scoring') {
        const m = matches.find((x) => x.id === a.match_id)
        if (m.version !== a.expected_version) return json(route, { ok: false, code: 'version_conflict', message: 'Someone else changed this first.' })
        step(m, cmd, a)
      }
    }
    return json(route, { ok: true, code: null, message: 'ok' })
  })
  await context.addInitScript(([k, v]) => localStorage.setItem(k, v), ['sb-fake-auth-token', JSON.stringify(session(ORG, false))])
  // A wake lock that is released when the page is hidden, as Chrome does.
  await context.addInitScript(() => {
    window.__locks = []
    Object.defineProperty(navigator, 'wakeLock', { value: { request: async () => {
      const lock = { released: false, release: async () => { lock.released = true } }
      window.__locks.push(lock)
      return lock
    } } })
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') window.__locks.forEach((l) => { l.released = true }) })
  })
  const page = await context.newPage()
  await page.emulateMedia({ colorScheme: 'light' })
  return { context, page }
}
const text = (page, t) => page.getByText(t, { exact: true })
const button = (page, name) => page.getByRole('button', { name, exact: true })
const calls = (name) => mock.calls.filter((c) => c.cmd === name)
const sent = async (name, n) => { for (let i = 0; i < 60 && calls(name).length < n; i++) await new Promise((r) => setTimeout(r, 100)); assert.equal(calls(name).length, n, `${name} sent`) }
const secs = (t) => { const [m, s] = t.split(':').map(Number); return m * 60 + s }
const until = async (page, fn, what, ms = 8000) => {
  for (const t = Date.now(); !(await fn()); await page.waitForTimeout(50)) if (Date.now() - t > ms) assert.fail(`timed out: ${what}`)
}
const clockText = (page) => page.getByTestId('clock').innerText()

try {
  const { context, page: op } = await ctx()
  await op.goto(`${base}/t/${T}/score/${mid(1)}`)
  await text(op, 'Group A · RTM v RE8').waitFor()

  // Start: the clock runs, the button becomes "Pause clock" (with a filled square), no confirmation. The clock and period are never in a live region.
  assert.equal(await clockText(op), '00:00')
  await text(op, 'Not started').waitFor()
  await until(op, async () => /On the stream · Starting soon \(manual\)/.test(await op.locator('.console-air').innerText()), 'manual scene before kick-off')
  await button(op, 'Start clock').click()
  await button(op, 'Pause clock').waitFor()
  // The chip follows the accepted Start clock, with no reload.
  await until(op, async () => /On the stream · Auto/.test(await op.locator('.console-air').innerText()), 'chip still shows the old manual scene after Start clock')
  assert.equal(await op.locator('.clock-pause-icon').count(), 1)
  await sent('start_clock', 1)
  assert.equal(calls('start_clock')[0].expected_version, 1)
  assert.ok(Math.abs(Date.parse(calls('start_clock')[0].at) - Date.now()) < 5000, 'at is the time of the tap')
  assert.equal(matches[0].status, 'live')
  await text(op, '1st half').waitFor()
  assert.equal(await op.getByTestId('clock').evaluate((e) => !e.closest('[aria-live], [role="status"], [role="alert"], [role="log"]')), true, 'clock in a live region')
  assert.equal(await text(op, '1st half').evaluate((e) => !e.closest('[aria-live], [role="status"], [role="alert"], [role="log"]')), true, 'period in a live region')
  await op.waitForTimeout(1300)
  assert.ok(secs(await clockText(op)) >= 1, 'the clock did not run')

  // Two devices: a second page reads the same running clock; the two show the same time within 1 s.
  const other = await ctx()
  await other.page.goto(`${base}/t/${T}/score/${mid(1)}`)
  await text(other.page, 'Group A · RTM v RE8').waitFor()
  await op.waitForTimeout(500)
  const [a, b] = await Promise.all([clockText(op), clockText(other.page)])
  assert.ok(Math.abs(secs(a) - secs(b)) <= 1, `two devices show ${a} and ${b}`)
  await other.context.close()

  // Pause stops the clock; Resume continues from the same time.
  await button(op, 'Pause clock').click()
  await button(op, 'Resume clock').waitFor()
  const paused = await clockText(op)
  await op.waitForTimeout(1300)
  assert.equal(await clockText(op), paused)
  await sent('pause_clock', 1)
  assert.equal(calls('pause_clock')[0].expected_version, 2)
  await button(op, 'Resume clock').click()
  await button(op, 'Pause clock').waitFor()
  await op.waitForTimeout(1200)
  assert.ok(secs(await clockText(op)) > secs(paused), 'resume did not continue')

  // Correct the clock: the menu, the new time, a Confirm sheet that says it is logged, then the clock jumps.
  await button(op, 'Open scoreboard menu').click()
  await button(op, 'Correct the clock').click()
  await op.getByLabel('New clock time (minutes:seconds)').fill('14:05')
  await button(op, 'Review the clock change').click()
  const sheet = op.getByRole('dialog')
  assert.match(await sheet.getByRole('heading').innerText(), /^Set the clock from \d\d:\d\d to 14:05\?$/)
  await text(sheet, 'This is logged.').waitFor()
  await sheet.getByRole('button', { name: 'Set the clock', exact: true }).click()
  await op.waitForFunction(() => /^14:0[5-9]$/.test(document.querySelector('[data-testid="clock"]').textContent))
  await sent('set_clock', 1)
  assert.equal(calls('set_clock')[0].elapsed_ms, 845000)

  // Periods (2 periods, no extra time): Start half-time, then Start 2nd half, then only End the match. The dividers are newest first.
  assert.equal(await button(op, 'Start extra time').count(), 0)
  assert.equal(await op.locator('.goal-button').count(), 2, 'GOAL buttons before half-time')
  await button(op, 'Start half-time').click()
  await button(op, 'Start 2nd half').waitFor()
  // UX-6: no GOAL during half-time; cards and subs can still be recorded.
  assert.equal(await op.locator('.goal-button').count(), 0, 'GOAL during half-time')
  assert.equal(await op.getByRole('button', { name: 'Record card' }).count(), 1, 'Card missing at half-time')
  // Story 7.3: half-time shows the Undo toast (no assist button) for 8 seconds; Undo restores the clock through undo_period and drops the divider.
  const toast = op.getByRole('group', { name: 'Half-time started' })
  await toast.waitFor()
  assert.equal(await toast.getByRole('button').count(), 1, 'the half-time toast has more than Undo')
  await toast.getByRole('button', { name: 'Undo', exact: true }).click()
  await sent('undo_period', 1)
  assert.equal(calls('undo_period')[0].resume, true, 'the clock was running before half-time')
  assert.equal(matches[0].clock.interval, false)
  assert.equal(matches[0].clock.running, true)
  assert.equal(await button(op, 'Start 2nd half').count(), 0)
  await button(op, 'Start half-time').waitFor()
  assert.equal(await op.locator('.event-log li', { hasText: 'Half-time started' }).count(), 0, 'the half-time divider stayed after Undo')
  assert.equal(await op.getByRole('group', { name: 'Half-time started' }).count(), 0)
  await button(op, 'Start half-time').click()
  await button(op, 'Start 2nd half').waitFor()
  // Left alone, the toast goes after 8 seconds.
  await toast.waitFor()
  await toast.waitFor({ state: 'detached', timeout: 10000 })
  assert.equal(await button(op, 'Pause clock').count() + (await button(op, 'Resume clock').count()), 0, 'clock controls in an interval')
  await text(op, 'Half-time').first().waitFor()
  await button(op, 'Start 2nd half').click()
  await button(op, 'End the match').waitFor()
  assert.equal(await button(op, 'Start extra time').count(), 0, 'extra time on a group Match')
  assert.deepEqual(await op.locator('.event-log li').allInnerTexts(), ['2nd half started · 0 – 0', 'Half-time started · 0 – 0', '1st half started · 0 – 0'])

  // End the match (UX-6): one sheet, the Finish sheet, names the score; "Back to the match" undoes the whistle and play goes on.
  await button(op, 'End the match').click()
  const end = op.getByRole('dialog')
  assert.equal(await end.getByRole('heading').innerText(), 'Finish the match at 0–0?')
  await end.getByRole('button', { name: 'Back to the match', exact: true }).click()
  assert.equal(calls('end_match').length, 0)
  await button(op, 'Pause clock').waitFor()
  await button(op, 'End the match').click()
  // The whistle stops the clock here and opens the Awards sheet; nothing is sent until Finish match.
  await op.getByRole('dialog').getByRole('button', { name: 'Finish match', exact: true }).waitFor()
  assert.equal(calls('end_match').length, 0)
  await op.getByRole('dialog').getByRole('button', { name: 'Finish match', exact: true }).click()
  await text(op, 'Full time').waitFor()
  await sent('end_match', 1)
  assert.equal(matches[0].status, 'finished')
  assert.equal(await button(op, 'Pause clock').count() + (await button(op, 'Resume clock').count()) + (await button(op, 'End the match').count()), 0)

  // Extra time: a level knockout Match with extra time on offers only "Start extra time" in the last regular period (a decided one only "End the match").
  await op.goto(`${base}/t/${T}/score/${mid(2)}`)
  await button(op, 'Start clock').click()
  await button(op, 'Start half-time').click()
  await button(op, 'Start 2nd half').click()
  await button(op, 'Start extra time').waitFor()
  assert.equal(await button(op, 'End the match').count(), 0, 'End the match on a level knockout Match before extra time')
  await button(op, 'Start extra time').click()
  await text(op, 'Extra time').waitFor()
  await button(op, 'Start interval').waitFor()
  assert.equal(await button(op, 'Start extra time').count(), 0)
  assert.equal(await op.locator('.event-log li').first().innerText(), 'Extra time started · 0 – 0')

  // Return: the wake lock is asked for on open and again when the page is shown after being hidden; the clock is right on return.
  const before = await op.evaluate(() => window.__locks.length)
  assert.ok(before >= 1, 'no wake lock on open')
  await op.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')) })
  // Nothing may still be waiting in the outbox: a reload opens with the queue applied on top of the read.
  await op.waitForTimeout(300)
  await op.waitForFunction(() => new Promise((res) => { const r = indexedDB.open('tsl-outbox'); r.onsuccess = () => { const q = r.result.transaction('entries').objectStore('entries').count(); q.onsuccess = () => res(q.result === 0) } }))
  matches[1].clock = { ...matches[1].clock, anchor_at: new Date(Date.now() - 120_000).toISOString(), elapsed_ms: 0 }
  await op.reload()
  await button(op, 'Pause clock').waitFor()
  const opened = await op.evaluate(() => window.__locks.length)
  assert.equal(opened, 1, 'no wake lock after reload')
  await op.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')) })
  await op.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); document.dispatchEvent(new Event('visibilitychange')) })
  assert.equal(await op.evaluate(() => window.__locks.length), 2, 'wake lock not asked for again')
  const back = secs(await clockText(op))
  assert.ok(back >= 120 && back <= 123, `clock on return: ${back}`)

  // Offline: Pause applies on this phone at once and replays with the time of the tap.
  const tapped = Date.now()
  mock.offline = true
  await context.setOffline(true)
  await button(op, 'Pause clock').click()
  await button(op, 'Resume clock').waitFor()
  await text(op, "Saved on this phone. It sends when there's a signal.").waitFor()
  const offline = await clockText(op)
  await op.waitForTimeout(1300)
  assert.equal(await clockText(op), offline)
  assert.equal(calls('pause_clock').length, 1, 'the offline pause reached the server')
  mock.offline = false
  await context.setOffline(false)
  await op.evaluate(() => window.dispatchEvent(new Event('online')))
  await op.waitForFunction(() => true)
  for (let i = 0; i < 50 && calls('pause_clock').length < 2; i++) await op.waitForTimeout(100)
  const replay = calls('pause_clock').at(-1)
  assert.equal(calls('pause_clock').length, 2, 'the offline pause did not replay')
  assert.ok(Date.parse(replay.at) >= tapped - 100 && Date.parse(replay.at) < replay.seen - 800, 'the replay lost the time of the tap')
  assert.equal(await op.evaluate(() => document.documentElement.scrollWidth), 390, 'horizontal scroll')

  // CLOCK-1: 25 minutes after a 20-minute period began with nobody touching the phone, the console reads 20:00 and "Time up"; Pause goes, the next period is the main button.
  const late = await ctx()
  const t3 = late.page
  await t3.goto(`${base}/t/${T}/score/${mid(3)}`)
  await text(t3, 'Group B · RTM v RE8').waitFor()
  await t3.getByTestId('time-up').waitFor()
  assert.equal(await clockText(t3), '20:00')
  assert.equal(await button(t3, 'Pause clock').count() + await button(t3, 'Resume clock').count(), 0, 'Pause clock shown at Time up')
  assert.equal(await button(t3, 'Start half-time').evaluate((e) => e.classList.contains('ui-primary')), true, 'Start half-time is not the main button')
  assert.equal(await button(t3, 'Add time').evaluate((e) => e.classList.contains('ui-secondary')), true, 'Add time is not secondary')
  // Add time (running-clock Format): the clock counts on from the limit, "Time up" and the main button go.
  await button(t3, 'Add time').click()
  await sent('add_time', 1)
  assert.equal(calls('add_time')[0].expected_version, 1)
  // The clock was running for 25 minutes: added time counts on from the limit, so about 5 minutes are already added.
  await t3.waitForFunction(() => /^20:00 \+[5-9]:\d\d$/.test(document.querySelector('[data-testid="clock"]').textContent))
  assert.equal(await t3.getByTestId('time-up').count(), 0, 'Time up after Add time')
  await button(t3, 'Pause clock').waitFor()
  await t3.waitForTimeout(1200)
  assert.match(await clockText(t3), /^20:00 \+[5-9]:\d\d$/)
  // A goal entered in added time keeps the limit's minute and the log says how far into added time: "20+6′".
  await t3.getByRole('button', { name: 'GOAL RTM', exact: true }).click()
  await t3.getByRole('button', { name: 'Unknown scorer', exact: true }).click()
  await t3.getByRole('button', { name: 'Skip goal details', exact: true }).click()
  assert.match(await t3.locator('[data-goal]').first().locator('.body-strong').innerText(), /^20\+[6-9]′$/)
  // UX-7: the toast and the spoken announcement say the same minute.
  await t3.getByText(/^Goal · .* 20\+[6-9]′ · RTM$/).waitFor()
  await t3.waitForFunction(() => /20 plus [6-9] minutes/.test([...document.querySelectorAll('[role="status"][aria-live="polite"]')].map((e) => e.textContent).join(' ')))
  await late.context.close()

  // The limit is reached on screen with no tap; a stopped-clock Format has no Add time.
  const edge = await ctx()
  matches[3].clock = { ...matches[3].clock, anchor_at: new Date().toISOString() }
  await edge.page.goto(`${base}/t/${T}/score/${mid(4)}`)
  await text(edge.page, 'Group C · RTM v RE8').waitFor()
  await button(edge.page, 'Pause clock').waitFor()
  await edge.page.getByTestId('time-up').waitFor()
  assert.equal(await clockText(edge.page), '00:03')
  assert.equal(await button(edge.page, 'Pause clock').count(), 0)
  assert.equal(await button(edge.page, 'Add time').count(), 0, 'Add time in a stopped-clock Format')
  await edge.context.close()

  // A clock started before 0060 (no limit_ms) takes its limit from the Format: 25 minutes into a 20-minute half reads 20:00, Time up.
  const old = await ctx()
  matches[3].clock = { running: true, anchor_at: new Date(Date.now() - 25 * 60000).toISOString(), elapsed_ms: 0, period: 1, interval: false }
  await old.page.goto(`${base}/t/${T}/score/${mid(4)}`)
  await text(old.page, 'Group C · RTM v RE8').waitFor()
  await old.page.getByTestId('time-up').waitFor()
  assert.equal(await clockText(old.page), '20:00')
  await old.context.close()
  console.log('ok')
} finally {
  await browser.close()
  await server.close()
}
