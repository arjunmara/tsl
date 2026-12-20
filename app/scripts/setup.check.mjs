// Story 1.8 setup check: every UI row of the spec's I/O matrix in real Chrome. Supabase (auth, the app schema's
// tournament read and commands, Storage uploads) is mocked by route interception; the mock commands follow the
// server: ids applied once, versions checked with the conflict envelope, setup_step monotonic. The app is built
// with a fake Supabase URL into node_modules/.setup-dist. `npm run check:setup`. Needs Google Chrome.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'

const SUPA = 'https://fake.supabase.co'
const ME = '00000000-0000-4000-8000-000000000001'
const outDir = 'node_modules/.setup-dist'
Object.assign(process.env, { VITE_SUPABASE_URL: SUPA, VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fake' })
delete process.env.VITE_TURNSTILE_SITE_KEY
delete process.env.VITE_APP_URL
await build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } })
const server = await preview({ logLevel: 'silent', build: { outDir }, preview: { port: 4183 } })
const base = server.resolvedUrls.local[0].replace(/\/$/, '')

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
function session() {
  const exp = Math.floor(Date.now() / 1000) + 3600
  const email = 'org@example.com'
  const jwt = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: ME, email, exp, role: 'authenticated', aud: 'authenticated' })}.sig`
  const user = { id: ME, aud: 'authenticated', role: 'authenticated', email, email_confirmed_at: '2026-11-08T00:00:00Z', app_metadata: {}, user_metadata: {}, identities: [{ id: 'i1' }], created_at: '2026-11-08T00:00:00Z' }
  return { access_token: jwt, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: 'rt', user }
}

// app.format_preset as 0006 and 0007 fill it.
const presetCols = ['key', 'label', 'sort', 'confirmed', 'futsal_rules', 'periods', 'period_minutes', 'clock', 'half_time_minutes', 'extra_time',
  'extra_time_periods', 'extra_time_minutes', 'shootout', 'substitutions', 'max_substitutions', 'foul_warning', 'timeouts_per_period', 'power_play_minutes',
  'starters', 'max_bench']
const PRESETS = [
  ['futsal', 'Futsal', 1, true, true, 2, 20, 'stopped', 15, true, 2, 5, true, 'rolling', null, 5, 1, 2, 5, 9],
  ['5-a-side', '5-a-side', 2, false, false, 2, 20, 'running', 5, false, 2, 5, true, 'rolling', null, null, null, null, 5, 5],
  ['7-a-side', '7-a-side', 3, false, false, 2, 30, 'running', 10, false, 2, 10, true, 'rolling', null, null, null, null, 7, 5],
  ['11-a-side', '11-a-side', 4, false, false, 2, 45, 'running', 15, true, 2, 15, true, 'limited', 5, null, null, null, 11, 7],
  ['custom', 'Custom', 5, true, true, 2, 20, 'stopped', 15, true, 2, 5, true, 'rolling', null, 5, 1, 2, 5, 9],
].map((v) => Object.fromEntries(presetCols.map((k, i) => [k, v[i]])))
const SETTING_KEYS = presetCols.slice(5, -2)
// app.season's Line-up rules and Structure with 0007's defaults.
const TIEBREAKS = ['h2h_points', 'h2h_goal_difference', 'h2h_shootout', 'goal_difference', 'goals_scored']
const LINEUP = { starters: null, max_bench: null, staff_roles: ['manager', 'coach'] }
const STRUCTURE = { structure: null, group_count: null, teams_per_group: null, qualifiers_per_group: null, points_win: 3, points_draw: 1, points_loss: 0, tiebreaks: TIEBREAKS }

const browser = await chromium.launch({ channel: 'chrome' })
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/**
 * A signed-in context with a mocked server. mock.rows: tournaments by id (server columns, season rows with
 * setup_step); mock.calls: every command body, cmd its name; mock.uploads: { path, upsert, bytes }; mock.down: every
 * request to Supabase fails as if offline; mock.storage: [HTTP status, body statusCode] answers for the next uploads;
 * mock.refuse: codes for the next set_tournament_branding calls. Ok answers carry the row's version, like the server.
 */
async function fresh({ viewport = { width: 390, height: 844 }, rows = [] } = {}) {
  const mock = { rows: new Map(rows.map((r) => [r.id, r])), calls: [], uploads: [], down: false, done: new Map(), storage: [], refuse: [] }
  const context = await browser.newContext({ serviceWorkers: 'block', viewport })
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort())
  const json = (route, data) => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(data) })
  await context.route(`${SUPA}/auth/v1/**`, (route) =>
    route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers: cors }) : json(route, session()))
  await context.route(`${SUPA}/storage/v1/**`, (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    if (mock.down) return route.abort('internetdisconnected')
    const path = decodeURIComponent(new URL(req.url()).pathname.replace('/storage/v1/object/tournament-assets/', ''))
    const fail = mock.storage.shift()
    if (fail) {
      mock.uploads.push({ path, failed: fail[0] })
      return route.fulfill({ status: fail[0], headers: cors, contentType: 'application/json',
        body: JSON.stringify({ statusCode: fail[1], error: 'Unauthorized', message: 'new row violates row-level security policy' }) })
    }
    mock.uploads.push({ path, upsert: req.headers()['x-upsert'], bytes: req.postDataBuffer() })
    return json(route, { Key: `tournament-assets/${path}`, Id: crypto.randomUUID() })
  })
  await context.route(`${SUPA}/rest/v1/**`, (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    if (mock.down) return route.abort('internetdisconnected')
    const path = new URL(req.url()).pathname
    if (path === '/rest/v1/tournament') return json(route, [...mock.rows.values()].reverse())
    if (path === '/rest/v1/format_preset') return json(route, PRESETS)
    if (path === '/rest/v1/sponsor' || path === '/rest/v1/custom_template') return json(route, [])
    if (path === '/rest/v1/rpc/server_now') return json(route, new Date().toISOString())
    const name = path.replace('/rest/v1/rpc/', '')
    const a = JSON.parse(req.postData())
    mock.calls.push({ ...a, cmd: name })
    if (mock.done.has(a.command_id)) return json(route, mock.done.get(a.command_id))
    const ok = { ok: true, code: null, message: 'Done.' }
    let r = ok
    if (name === 'discard_command') r = ok
    else if (name === 'create_tournament') {
      r = { ...ok, version: 1 }
      mock.rows.set(a.tournament_id, { id: a.tournament_id, name: a.name, brand_primary: '#0a1a3f', brand_secondary: '#f58220', logo_path: null, version: 1,
        season: [{ id: a.season_id, number: 1, status: 'setup', setup_step: 0, version: 1, description: '', rules: '', photo_consent: '',
          starts_on: null, ends_on: null, registration_deadline: null, format_preset: null, ...Object.fromEntries(SETTING_KEYS.map((k) => [k, null])),
          ...LINEUP, ...STRUCTURE }] })
    } else if (name === 'set_tournament_branding') {
      const t = mock.rows.get(a.tournament_id)
      const refusal = mock.refuse.shift()
      if (refusal) r = { ok: false, code: refusal, message: 'Refused.' }
      else if (t.version !== a.expected_version) {
        r = { ok: false, code: 'version_conflict', message: 'Someone else changed this first.', conflict: { current_version: t.version,
          current: { name: t.name, brand_primary: t.brand_primary, brand_secondary: t.brand_secondary, logo_path: t.logo_path },
          changed_by: 'sita', changed_at: '2026-11-10T04:15:00Z' } }
      } else {
        for (const k of ['name', 'brand_primary', 'brand_secondary']) if (a[k] != null) t[k] = a[k]
        if (a.logo_path != null) t.logo_path = a.logo_path || null
        t.version++
        r = { ...ok, version: t.version }
      }
    } else if (name === 'set_season_rules' || name === 'set_season_dates') {
      const s = [...mock.rows.values()].flatMap((t) => t.season).find((x) => x.id === a.season_id)
      const keys = name === 'set_season_rules' ? ['description', 'rules', 'photo_consent'] : ['starts_on', 'ends_on', 'registration_deadline']
      const next = Object.fromEntries(keys.map((k) => [k, a[k] ?? s[k]]))
      if (s.version !== a.expected_version) {
        r = { ok: false, code: 'version_conflict', message: 'Someone else changed this first.', conflict: { current_version: s.version,
          current: Object.fromEntries(keys.map((k) => [k, s[k]])), changed_by: 'sita', changed_at: '2026-11-10T04:15:00Z' } }
      } else if (next.registration_deadline && next.starts_on && next.registration_deadline > next.starts_on) {
        r = { ok: false, code: 'deadline_after_start', message: 'Refused.' }
      } else if (next.ends_on && next.starts_on && next.ends_on < next.starts_on) {
        r = { ok: false, code: 'end_before_start', message: 'Refused.' }
      } else {
        Object.assign(s, next)
        s.version++
        r = { ...ok, version: s.version }
      }
    } else if (name === 'set_match_settings') {
      const s = [...mock.rows.values()].flatMap((t) => t.season).find((x) => x.id === a.season_id)
      const p = PRESETS.find((x) => x.key === a.format_preset)
      const next = { ...s, ...(p ? { format_preset: p.key, ...Object.fromEntries(SETTING_KEYS.map((k) => [k, p[k]])) } : {}) }
      for (const k of SETTING_KEYS) if (a[k] != null) next[k] = a[k]
      // 0060: lengths win; a bare period_minutes or a preset clears them.
      next.period_lengths = a.period_lengths ?? (p || a.period_minutes != null ? null : s.period_lengths ?? null)
      if (a.period_lengths) next.period_minutes = a.period_lengths[0]
      if (s.version !== a.expected_version) {
        r = { ok: false, code: 'version_conflict', message: 'Someone else changed this first.', conflict: { current_version: s.version,
          current: Object.fromEntries(['format_preset', ...SETTING_KEYS].map((k) => [k, s[k]])), changed_by: 'sita', changed_at: '2026-11-10T04:15:00Z' } }
      } else if ((a.format_preset && !p) || !next.format_preset) r = { ok: false, code: 'preset_invalid', message: 'Refused.' }
      else if (next.substitutions === 'limited' && next.max_substitutions == null) r = { ok: false, code: 'substitutions_max_needed', message: 'Refused.' }
      else {
        Object.assign(s, next)
        s.version++
        r = { ...ok, version: s.version }
      }
    } else if (name === 'set_lineup_rules' || name === 'set_structure') {
      const s = [...mock.rows.values()].flatMap((t) => t.season).find((x) => x.id === a.season_id)
      const keys = Object.keys(name === 'set_lineup_rules' ? LINEUP : STRUCTURE)
      const next = Object.fromEntries(keys.map((k) => [k, a[k] ?? s[k]]))
      if (s.version !== a.expected_version) {
        r = { ok: false, code: 'version_conflict', message: 'Someone else changed this first.', conflict: { current_version: s.version,
          current: Object.fromEntries(keys.map((k) => [k, s[k]])), changed_by: 'sita', changed_at: '2026-11-10T04:15:00Z' } }
      } else if (next.qualifiers_per_group != null && next.teams_per_group != null && next.qualifiers_per_group >= next.teams_per_group) {
        r = { ok: false, code: 'qualifiers_invalid', message: 'Refused.' }
      } else {
        Object.assign(s, next)
        s.version++
        r = { ...ok, version: s.version }
      }
    } else if (name === 'set_setup_step') {
      for (const t of mock.rows.values()) for (const s of t.season) if (s.id === a.season_id) s.setup_step = Math.max(s.setup_step, a.step)
    } else return route.fulfill({ status: 500, headers: cors, body: `unmocked ${path}` })
    mock.done.set(a.command_id, r)
    return json(route, r)
  })
  await context.addInitScript((v) => localStorage.setItem('sb-fake-auth-token', v), JSON.stringify(session()))
  const page = await context.newPage()
  await page.emulateMedia({ colorScheme: 'light' })
  return { context, mock, page }
}

const button = (page, name) => page.getByRole('button', { name, exact: true })
const calls = (mock, name) => mock.calls.filter((c) => c.cmd === name)
const onStep = (n) => (u) => new RegExp(`^/t/[0-9a-f-]{36}/setup/${n}$`).test(u.pathname)
const until = async (page, fn, what, ms = 8000) => {
  for (const t = Date.now(); !(await fn()); await page.waitForTimeout(50)) if (Date.now() - t > ms) assert.fail(`timed out: ${what}`)
}
const status = (page) => page.locator('.save-bar')
/** A colour picker's choice: Playwright sets the value and fires input then change, as closing the picker does. */
const pick = (page, label, hex) => page.getByLabel(label, { exact: true }).fill(hex)
/** /new → name → leave the field: step 1 of the created Tournament. Returns its id. */
async function createVia(page, name) {
  await page.goto(base + '/new')
  await page.getByLabel('Tournament name').fill(name)
  await page.getByLabel('Tournament name').press('Tab')
  await page.waitForURL(onStep(1), { timeout: 5000 })
  await page.getByRole('heading', { name: 'Step 1 of 7 · Name & logo' }).waitFor()
  await page.getByLabel('Main colour', { exact: true }).waitFor()
  return new URL(page.url()).pathname.split('/')[2]
}
const bg = (loc) => loc.evaluate((el) => getComputedStyle(el).backgroundColor)

try {
  // --- First name blur: create_tournament with the ids made on /new (kept across a reload), then /t/<id>/setup/1.
  // Empty name on Next: the message, focus on the field, no command.
  {
    const { context, mock, page } = await fresh()
    await page.goto(base + '/')
    await button(page, 'Create new tournament').click()
    await page.getByRole('heading', { name: 'Step 1 of 7 · Name & logo' }).waitFor()
    assert.ok(await page.locator('.wizard-progress').getAttribute('aria-hidden'), 'progress bar not aria-hidden')
    await button(page, 'Next').click()
    await page.getByText("Add the tournament's name.", { exact: true }).waitFor()
    assert.ok(await page.getByLabel('Tournament name').evaluate((el) => el === document.activeElement), 'Next did not focus the name')
    assert.equal(mock.calls.length, 0, 'a command was sent with no name')
    const ids = await page.evaluate(() => history.state?.usr?.ids)
    assert.match(ids?.tournamentId ?? '', UUID, 'ids not in history.state')
    assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.getItem('tsl-new-tournament'))), ids, 'ids not in sessionStorage')
    await page.reload()
    await page.getByLabel('Tournament name').waitFor()
    assert.deepEqual(await page.evaluate(() => history.state?.usr?.ids), ids, 'reload made new ids')
    await page.getByLabel('Tournament name').fill('Gulmi Cup')
    await page.getByLabel('Tournament name').press('Tab')
    await page.waitForURL(onStep(1), { timeout: 5000 })
    await until(page, () => calls(mock, 'create_tournament').length === 1, 'create not sent')
    const [c] = calls(mock, 'create_tournament')
    assert.deepEqual([c.tournament_id, c.season_id, c.name], [ids.tournamentId, ids.seasonId, 'Gulmi Cup'])
    assert.equal(new URL(page.url()).pathname, `/t/${ids.tournamentId}/setup/1`)
    assert.equal(await page.evaluate(() => sessionStorage.getItem('tsl-new-tournament')), null, 'ids kept after the create')
    await page.getByLabel('Main colour', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('Tournament name').inputValue(), 'Gulmi Cup')
    // Back on step 1 returns to My tournaments.
    await button(page, 'Back').click()
    await page.getByRole('heading', { name: 'My tournaments' }).waitFor()
    await context.close()
  }

  // --- Colour change: only brand_primary with expected_version 1; the sample follows at once; default navy needs no note.
  // Then a rename sends only the name with expected_version 2. Next sends set_setup_step(1) and opens the step 2 placeholder.
  {
    const { context, mock, page } = await fresh()
    const id = await createVia(page, 'Gulmi Cup')
    const sample = page.locator('.sample .graphic-classic')
    assert.equal(await page.getByText('Darkened behind text so it stays readable.').count(), 0, 'note shown for navy')
    await pick(page, 'Main colour', '#1b5e20')
    assert.equal(await bg(sample), 'rgb(27, 94, 32)', 'sample not updated')
    await until(page, () => calls(mock, 'set_tournament_branding').length === 1, 'colour not sent')
    const { command_id: _c, cmd: _n, ...colour } = calls(mock, 'set_tournament_branding')[0]
    assert.deepEqual(colour, { tournament_id: id, expected_version: 1, brand_primary: '#1b5e20' })
    await page.getByLabel('Tournament name').fill('Gulmi Gold Cup')
    await page.getByLabel('Tournament name').press('Tab')
    await until(page, () => calls(mock, 'set_tournament_branding').length === 2, 'rename not sent')
    const { command_id: _d, cmd: _m, ...rename } = calls(mock, 'set_tournament_branding')[1]
    assert.deepEqual(rename, { tournament_id: id, expected_version: 2, name: 'Gulmi Gold Cup' })
    assert.match(await page.locator('.sample').textContent(), /Gulmi Gold Cup/)
    await button(page, 'Next').click()
    await page.waitForURL(onStep(2))
    await page.getByRole('heading', { name: 'Step 2 of 7 · Description & rules' }).waitFor()
    await page.getByLabel('Photo-consent statement').waitFor()
    await until(page, () => calls(mock, 'set_setup_step').length === 1, 'set_setup_step not sent')
    const { command_id: _e, cmd: _o, ...step } = calls(mock, 'set_setup_step')[0]
    assert.deepEqual(step, { season_id: mock.rows.get(id).season[0].id, step: 1 })
    await button(page, 'Back').click()
    await page.waitForURL(onStep(1))
    // Reopened from the server: the saved values.
    await page.getByLabel('Main colour', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('Main colour', { exact: true }).inputValue(), '#1b5e20')
    assert.equal(await page.getByLabel('Tournament name').inputValue(), 'Gulmi Gold Cup')
    await context.close()
  }

  // --- Two edits offline: queued in order with expected_version 1 then 2; both apply when online.
  {
    const { context, mock, page } = await fresh()
    const id = await createVia(page, 'Gulmi Cup')
    await status(page).getByText('Saved', { exact: true }).waitFor({ state: 'detached', timeout: 6000 }).catch(() => {})
    await context.setOffline(true)
    mock.down = true
    await page.getByLabel('Tournament name').fill('Gulmi Offline Cup')
    await page.getByLabel('Tournament name').press('Tab')
    await pick(page, 'Second colour', '#123456')
    await status(page).getByText("Offline · 2 changes waiting to send. They'll send when the signal is back.", { exact: true }).waitFor()
    mock.down = false
    await context.setOffline(false)
    await status(page).getByText('Saved', { exact: true }).waitFor({ timeout: 15000 })
    const sent = calls(mock, 'set_tournament_branding')
    const first = [...new Map(sent.map((c) => [c.command_id, c])).values()]
    assert.deepEqual(first.map((c) => [c.expected_version, c.name ?? null, c.brand_secondary ?? null]),
      [[1, 'Gulmi Offline Cup', null], [2, null, '#123456']], 'not queued in order with versions 1 then 2')
    const t = mock.rows.get(id)
    assert.deepEqual([t.name, t.brand_secondary, t.version], ['Gulmi Offline Cup', '#123456', 3], 'not applied')
    await context.close()
  }

  // --- Created offline: a queued create counts as version 1; step 1 reopens from the queue with no server; then all apply in order.
  {
    const { context, mock, page } = await fresh()
    await page.goto(base + '/new')
    await page.getByLabel('Tournament name').waitFor()
    const depth = await page.evaluate(() => history.length)
    await context.setOffline(true)
    mock.down = true
    await pick(page, 'Main colour', '#1b5e20') // before the name: waits for the create
    await page.getByLabel('Tournament name').fill('Hill Cup')
    await page.getByLabel('Tournament name').press('Tab')
    await page.waitForURL(onStep(1), { timeout: 5000 })
    const id = new URL(page.url()).pathname.split('/')[2]
    await page.getByLabel('Second colour', { exact: true }).waitFor()
    await pick(page, 'Second colour', '#123456')
    await button(page, 'Back').click()
    await page.getByRole('heading', { name: 'My tournaments' }).waitFor()
    assert.equal(await page.evaluate(() => history.length), depth, 'the wizard grew the history')
    await page.locator('.card-waiting', { hasText: 'Hill Cup' }).getByRole('button', { name: 'Continue setup' }).click()
    await page.waitForURL(onStep(1))
    await page.getByLabel('Second colour', { exact: true }).waitFor()
    assert.deepEqual([await page.getByLabel('Tournament name').inputValue(), await page.getByLabel('Main colour', { exact: true }).inputValue(),
      await page.getByLabel('Second colour', { exact: true }).inputValue()], ['Hill Cup', '#1b5e20', '#123456'], 'queued values not shown')
    mock.down = false
    await context.setOffline(false)
    await status(page).getByText('Saved', { exact: true }).waitFor({ timeout: 15000 })
    const order = [...new Map(mock.calls.map((c) => [c.command_id, c])).values()].map((c) => [c.cmd, c.expected_version ?? null])
    assert.deepEqual(order, [['create_tournament', null], ['set_tournament_branding', 1], ['set_tournament_branding', 2]])
    const t = mock.rows.get(id)
    assert.deepEqual([t.name, t.brand_primary, t.brand_secondary, t.version], ['Hill Cup', '#1b5e20', '#123456', 3])
    await context.close()
  }

  // --- Conflict: the server moved on; the entry is a conflict and the hand-back sheet shows the differing field.
  // An edit queued behind it waits; Send my version applies both, with no second conflict.
  {
    const { context, mock, page } = await fresh()
    const id = await createVia(page, 'Gulmi Cup')
    const t = mock.rows.get(id)
    Object.assign(t, { brand_primary: '#550000', version: 2 })
    await pick(page, 'Main colour', '#005500')
    await status(page).getByRole('alert').getByText("Couldn't save", { exact: true }).waitFor()
    await pick(page, 'Second colour', '#123456')
    await page.waitForTimeout(300)
    assert.equal(t.brand_secondary, '#f58220', 'the edit behind the conflict was sent')
    await button(page, 'Review this change').click()
    const sheet = page.getByRole('dialog')
    await sheet.getByRole('heading', { name: 'Someone else changed this first' }).waitFor()
    const cols = await sheet.locator('section').evaluateAll((ss) => ss.map((s) => [...s.querySelectorAll('dt, dd')].map((d) => d.textContent)))
    assert.deepEqual(cols, [['Main colour', '#005500'], ['Main colour', '#550000']])
    await sheet.getByText('Change the main colour', { exact: true }).waitFor()
    await button(page, 'Send my version').click()
    await status(page).getByText('Saved', { exact: true }).waitFor({ timeout: 8000 })
    assert.deepEqual([t.brand_primary, t.brand_secondary, t.version], ['#005500', '#123456', 4], 'not both applied')
    assert.equal(calls(mock, 'set_tournament_branding').at(-1).expected_version, 3)
    await context.close()
  }

  // --- A refused edit, discarded: the next edit applies with no conflict (the base version did not move).
  {
    const { context, mock, page } = await fresh()
    const id = await createVia(page, 'Gulmi Cup')
    mock.refuse.push('colour_invalid')
    await pick(page, 'Main colour', '#005500')
    await status(page).getByRole('alert').getByText("Couldn't save", { exact: true }).waitFor()
    await button(page, 'Review this change').click()
    await button(page, 'Discard this change').click()
    await button(page, 'Discard this change').click()
    await page.locator('dialog[open]').waitFor({ state: 'detached' })
    await pick(page, 'Second colour', '#123456')
    await until(page, () => mock.rows.get(id).brand_secondary === '#123456', 'next edit not applied')
    const last = calls(mock, 'set_tournament_branding').at(-1)
    assert.deepEqual([last.expected_version, mock.rows.get(id).version], [1, 2])
    await status(page).getByText('Saved', { exact: true }).waitFor()
    await context.close()
  }

  // --- Storage refuses the upload (400 with statusCode 403 in the body): failed not_authorized, no branding call,
  // review offered. A 5xx stays pending and retries.
  {
    const { context, mock, page } = await fresh()
    await createVia(page, 'Gulmi Cup')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
    mock.storage.push([400, '403'])
    await page.getByLabel('Choose a logo').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: png })
    await status(page).getByRole('alert').getByText("Couldn't save", { exact: true }).waitFor()
    await button(page, 'Review this change').waitFor()
    const stored = await page.evaluate(() => new Promise((res) => {
      const r = indexedDB.open('tsl-outbox')
      r.onsuccess = () => {
        const q = r.result.transaction('entries').objectStore('entries').getAll()
        q.onsuccess = () => res(q.result.map((e) => [e.name, e.state, e.code]))
      }
    }))
    assert.deepEqual(stored, [['set_tournament_branding', 'failed', 'not_authorized']])
    assert.equal(calls(mock, 'set_tournament_branding').length, 0, 'branding sent after a refused upload')
    await context.close()
  }
  {
    const { context, mock, page } = await fresh()
    const id = await createVia(page, 'Gulmi Cup')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
    mock.storage.push([503, '503'])
    await page.getByLabel('Choose a logo').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: png })
    await until(page, () => mock.uploads.length === 1, 'no upload')
    assert.equal(calls(mock, 'set_tournament_branding').length, 0)
    await until(page, () => !!mock.rows.get(id).logo_path, 'upload not retried after a 5xx')
    assert.equal(mock.uploads.length, 2)
    assert.equal(await page.locator('.save-bar').getByText("Couldn't save").count(), 0, 'a 5xx was shown as refused')
    await context.close()
  }

  // --- Logo: a 3000px JPEG is uploaded as a ≤512px WebP to <id>/logo-<uuid>.webp, then branding with logo_path;
  // the preview shows it. Offline it is queued with the blob and uploads on reconnect. Remove logo clears it.
  {
    const { context, mock, page } = await fresh()
    const id = await createVia(page, 'Gulmi Cup')
    const jpeg = Buffer.from(await page.evaluate(() => {
      const c = document.createElement('canvas')
      c.width = 3000
      c.height = 2000
      const g = c.getContext('2d')
      g.fillStyle = 'orange'
      g.fillRect(0, 0, 3000, 2000)
      return c.toDataURL('image/jpeg', 0.9).split(',')[1]
    }), 'base64')
    await context.setOffline(true)
    mock.down = true
    await page.getByLabel('Choose a logo').setInputFiles({ name: 'logo.jpg', mimeType: 'image/jpeg', buffer: jpeg })
    await page.getByRole('img', { name: 'Logo preview' }).waitFor()
    await status(page).getByText("Offline · 1 change waiting to send. They'll send when the signal is back.", { exact: true }).waitFor()
    const queued = await page.evaluate(() => new Promise((res) => {
      const r = indexedDB.open('tsl-outbox')
      r.onsuccess = () => {
        const q = r.result.transaction('entries').objectStore('entries').getAll()
        q.onsuccess = () => res(q.result.map((e) => ({ name: e.name, path: e.upload?.path, type: e.upload?.blob?.type, size: e.upload?.blob?.size })))
      }
    }))
    assert.equal(queued.length, 1)
    assert.equal(queued[0].type, 'image/webp', 'not WebP')
    assert.ok(queued[0].size > 0 && queued[0].size < jpeg.length, 'blob not stored or not smaller')
    mock.down = false
    await context.setOffline(false)
    await status(page).getByText('Saved', { exact: true }).waitFor({ timeout: 15000 })
    assert.equal(mock.uploads.length, 1)
    const [up] = mock.uploads
    assert.match(up.path, new RegExp(`^${id}/logo-[0-9a-f-]{36}\\.webp$`))
    assert.equal(up.upsert, 'true')
    const riff = up.bytes.indexOf('RIFF')
    assert.ok(riff >= 0 && up.bytes.toString('latin1', riff + 8, riff + 12) === 'WEBP', 'upload is not WebP')
    const webp = up.bytes.subarray(riff, riff + 8 + up.bytes.readUInt32LE(riff + 4))
    const size = await page.evaluate(async (b) => {
      const img = await createImageBitmap(new Blob([Uint8Array.from(atob(b), (c) => c.charCodeAt(0))], { type: 'image/webp' }))
      return [img.width, img.height]
    }, webp.toString('base64'))
    assert.deepEqual(size, [512, 341], 'not resized to fit 512×512')
    const brand = calls(mock, 'set_tournament_branding')
    assert.equal(brand.at(-1).logo_path, up.path, 'branding not sent with the logo path')
    assert.equal(mock.rows.get(id).logo_path, up.path)
    await page.getByRole('img', { name: 'Logo preview' }).waitFor()
    await button(page, 'Remove logo').click()
    await until(page, () => calls(mock, 'set_tournament_branding').some((c) => c.logo_path === ''), 'remove not sent')
    assert.equal(await page.getByRole('img', { name: 'Logo preview' }).count(), 0, 'preview still shown')
    await until(page, () => mock.rows.get(id).logo_path === null, 'logo not removed on the server')
    await context.close()
  }

  // --- Low contrast: neither navy nor white reaches 4.5:1 on this grey: adjusted swatch and the note.
  {
    const { context, page } = await fresh()
    await createVia(page, 'Gulmi Cup')
    await pick(page, 'Main colour', '#7a7a7a')
    await page.getByText('Darkened behind text so it stays readable.', { exact: true }).waitFor()
    const swatches = await page.locator('.swatch').evaluateAll((ss) => ss.map((s) => getComputedStyle(s).backgroundColor))
    assert.equal(swatches[0], 'rgb(122, 122, 122)')
    assert.notEqual(swatches[1], swatches[0], 'no adjusted swatch')
    assert.equal(await page.locator('.swatch').first().evaluate((el) => getComputedStyle(el).borderTopWidth), '2px', 'swatch ring')
    await pick(page, 'Main colour', '#0a1a3f')
    await page.getByText('Darkened behind text so it stays readable.').waitFor({ state: 'detached' })
    await context.close()
  }

  // --- Resume: setup_step 1 on the server → the card, and Continue setup opens step 2. A finished setup shows no card.
  {
    const T = '11111111-0000-4000-8000-000000000001'
    const U = '11111111-0000-4000-8000-000000000002'
    const rows = [
      { id: U, name: 'Done Cup', logo_path: null, season: [{ id: 's2', number: 1, status: 'setup', setup_step: 7 }] },
      { id: T, name: 'Gulmi Cup', logo_path: `${T}/logo-x.webp`, season: [{ id: 's1', number: 1, status: 'setup', setup_step: 1 }] },
    ]
    const { context, page } = await fresh({ rows })
    await page.goto(base + '/')
    const card = page.locator('.card', { hasText: 'Gulmi Cup' })
    await card.getByText('Season 1 · Setup · step 2 of 7', { exact: true }).waitFor()
    await card.getByText('Step 1 is saved. Next: Description & rules.', { exact: true }).waitFor()
    assert.equal(await card.locator('.wizard-progress').getAttribute('aria-hidden'), 'true')
    assert.equal(await card.locator('img').getAttribute('src'), `${SUPA}/storage/v1/object/public/tournament-assets/${T}/logo-x.webp`)
    assert.deepEqual(await page.locator('.card', { hasText: 'Done Cup' }).getByRole('button').allTextContents(), ['Open Done Cup'],
      'finished setup: only Open, no Continue setup')
    // UX-3: one Primary on a list with only setup cards: the first "Continue setup".
    assert.deepEqual(await page.locator('main .ui-primary').allTextContents(), ['Continue setup'], 'one Primary on My tournaments')
    await card.getByRole('button', { name: 'Continue setup' }).click()
    await page.waitForURL((u) => u.pathname === `/t/${T}/setup/2`)
    await page.getByRole('heading', { name: 'Step 2 of 7 · Description & rules' }).waitFor()
    rows[1].season[0].setup_step = 3
    await page.goto(base + '/')
    await card.getByText('Steps 1–3 are saved. Next: Format.', { exact: true }).waitFor()
    await context.close()
  }

  // --- Unknown or malformed ids, step out of range or ahead of setup_step, step 1 offline with nothing queued.
  {
    const T = '11111111-0000-4000-8000-000000000001'
    const rows = [{ id: T, name: 'Gulmi Cup', brand_primary: '#0a1a3f', brand_secondary: '#f58220', logo_path: null, version: 1,
      season: [{ id: 's1', number: 1, status: 'setup', setup_step: 1 }] }]
    const { context, mock, page } = await fresh({ rows })
    for (const p of ['/t/22222222-0000-4000-8000-000000000009/setup/1', '/t/not-a-uuid/setup/1', '/t/22222222-0000-4000-8000-000000000009/setup/3']) {
      await page.goto(base + p)
      await page.getByText("This tournament isn't available.", { exact: true }).waitFor()
      await button(page, 'Back to My tournaments').waitFor()
    }
    await button(page, 'Back to My tournaments').click()
    await page.getByRole('heading', { name: 'My tournaments' }).waitFor()
    await page.goto(base + `/t/${T}/setup/9`)
    await page.waitForURL((u) => u.pathname === `/t/${T}/setup/1`)
    await page.goto(base + `/t/${T}/setup/5`)
    await page.waitForURL((u) => u.pathname === `/t/${T}/setup/1`)
    await page.getByLabel('Main colour', { exact: true }).waitFor()
    await page.goto(base + '/')
    await page.locator('.card', { hasText: 'Gulmi Cup' }).waitFor()
    await context.setOffline(true)
    mock.down = true
    await page.locator('.card', { hasText: 'Gulmi Cup' }).getByRole('button', { name: 'Continue setup' }).click()
    await page.waitForURL((u) => u.pathname === `/t/${T}/setup/2`)
    await page.locator('main').getByRole('alert').getByText("Can't reach the server. Check your signal and try again.", { exact: true }).waitFor({ timeout: 15000 })
    mock.down = false
    await context.setOffline(false)
    await button(page, 'Try loading again').click()
    await page.getByLabel('Photo-consent statement').waitFor()
    await context.close()
  }

  // --- Step 2: Next without the statement shows why and focuses it, no step command; rules save on leaving the field
  // with the Season's base version; Next saves the statement, sends set_setup_step(2) and opens step 3.
  // Step 3: each date shows BS + AD, linked to its input; a deadline after the start and an end before it say why and
  // aren't saved; empty dates block Next; Next sends set_setup_step(3) and opens step 4. Reopened from
  // the server, every value is shown.
  {
    const { context, mock, page } = await fresh()
    const id = await createVia(page, 'Gulmi Cup')
    const season = () => mock.rows.get(id).season[0]
    await button(page, 'Next').click()
    await page.getByRole('heading', { name: 'Step 2 of 7 · Description & rules' }).waitFor()
    assert.match(await page.getByLabel('Photo-consent statement').inputValue(), /^Teams agree that photos of their Players and Staff/, 'no consent default')
    assert.match(await page.getByLabel('Rules').inputValue(), /knocked out of the tournament.*fined Rs 10,000 and banned from the tournament for 2 years/s, 'no rules default')
    await page.getByLabel('Photo-consent statement').fill('')
    await button(page, 'Next').click()
    await page.getByText('Add the photo-consent statement Teams agree to.', { exact: true }).waitFor()
    assert.ok(await page.getByLabel('Photo-consent statement').evaluate((el) => el === document.activeElement), 'Next did not focus the statement')
    await page.waitForTimeout(200)
    assert.equal(calls(mock, 'set_setup_step').filter((c) => c.step === 2).length, 0, 'step 2 finished without the statement')
    await page.getByLabel('Rules').fill('Fair play.\nNo slide tackles.')
    await page.getByLabel('Rules').press('Tab')
    await until(page, () => calls(mock, 'set_season_rules').length === 1, 'rules not sent')
    const { command_id: _a, cmd: _b, ...rules } = calls(mock, 'set_season_rules')[0]
    assert.deepEqual(rules, { season_id: season().id, expected_version: 1, rules: 'Fair play.\nNo slide tackles.' })
    await page.getByLabel('Photo-consent statement').fill('Photos of the matches may be posted.')
    await button(page, 'Next').click()
    await page.getByRole('heading', { name: 'Step 3 of 7 · Dates' }).waitFor()
    await until(page, () => season().photo_consent === 'Photos of the matches may be posted.' && season().setup_step === 2, 'step 2 not saved')
    assert.equal(calls(mock, 'set_season_rules').at(-1).expected_version, 2)

    await button(page, 'Next').click()
    await page.getByText('Add the date the season starts.', { exact: true }).waitFor()
    assert.ok(await page.getByLabel('Season starts').evaluate((el) => el === document.activeElement), 'Next did not focus the start date')
    const start = page.getByLabel('Season starts')
    assert.deepEqual([await start.getAttribute('type'), await start.getAttribute('min'), await start.getAttribute('max')], ['date', '2023-04-14', '2034-04-13'])
    await start.fill('2026-10-31')
    await page.getByText('Saturday · Kartik 14, 2083 BS (31 Oct 2026)', { exact: true }).waitFor()
    const described = await start.evaluate((el) => el.getAttribute('aria-describedby').split(' ').map((i) => document.getElementById(i)?.textContent))
    assert.deepEqual(described, ['Saturday · Kartik 14, 2083 BS (31 Oct 2026)'], 'BS/AD line not linked to the input')
    await start.blur()
    await until(page, () => season().starts_on === '2026-10-31', 'start not saved')
    const { command_id: _c, cmd: _d, ...dates } = calls(mock, 'set_season_dates')[0]
    assert.deepEqual(dates, { season_id: season().id, expected_version: 3, starts_on: '2026-10-31' })
    const deadline = page.getByLabel('Registration deadline')
    await deadline.fill('2026-11-02')
    await deadline.blur()
    await page.getByText('The registration deadline must be on or before the start date.', { exact: true }).waitFor()
    assert.equal(await deadline.getAttribute('aria-invalid'), 'true')
    await deadline.fill('2026-10-20')
    await page.getByText('Tuesday · Kartik 3, 2083 BS (20 Oct 2026)', { exact: true }).waitFor()
    await deadline.blur()
    const end = page.getByLabel('Season ends')
    await end.fill('2026-10-30')
    await end.blur()
    await page.getByText("The end date can't be before the start date.", { exact: true }).waitFor()
    await page.waitForTimeout(200)
    assert.equal(calls(mock, 'set_season_dates').some((c) => c.ends_on === '2026-10-30' || c.registration_deadline === '2026-11-02'), false, 'a refused date was sent')
    await end.fill('2026-11-14')
    await end.blur()
    await button(page, 'Next').click()
    await page.waitForURL(onStep(4))
    await page.getByRole('heading', { name: 'Step 4 of 7 · Format' }).waitFor()
    await page.getByRole('group', { name: 'Format preset' }).waitFor()
    await until(page, () => season().setup_step === 3, 'step 3 not finished')
    assert.deepEqual([season().starts_on, season().ends_on, season().registration_deadline], ['2026-10-31', '2026-11-14', '2026-10-20'])
    // Reopened on another device: the server's values.
    await page.goto(base + `/t/${id}/setup/3`)
    await page.getByText('Saturday · Kartik 28, 2083 BS (14 Nov 2026)', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('Registration deadline').inputValue(), '2026-10-20')
    await button(page, 'Back').click()
    await page.waitForURL(onStep(2))
    await page.getByLabel('Rules').waitFor()
    assert.equal(await page.getByLabel('Rules').inputValue(), 'Fair play.\nNo slide tackles.')
    assert.equal(await page.getByLabel('Photo-consent statement').inputValue(), 'Photos of the matches may be posted.')
    await context.close()
  }

  // --- Created offline, then steps 2 and 3 offline from the queue: the first Season edit replays with version 1.
  {
    const { context, mock, page } = await fresh()
    await page.goto(base + '/new')
    await page.getByLabel('Tournament name').waitFor()
    await context.setOffline(true)
    mock.down = true
    await page.getByLabel('Tournament name').fill('Hill Cup')
    await page.getByLabel('Tournament name').press('Tab')
    await page.waitForURL(onStep(1), { timeout: 5000 })
    const id = new URL(page.url()).pathname.split('/')[2]
    await button(page, 'Next').click()
    await page.getByLabel('Photo-consent statement').fill('Photos may be posted.')
    await button(page, 'Next').click()
    await page.getByRole('heading', { name: 'Step 3 of 7 · Dates' }).waitFor()
    await page.getByLabel('Season starts').fill('2026-10-31')
    await page.getByLabel('Season starts').blur()
    await button(page, 'Back').click()
    await page.waitForURL(onStep(2))
    assert.equal(await page.getByLabel('Photo-consent statement').inputValue(), 'Photos may be posted.', 'queued statement not shown')
    mock.down = false
    await context.setOffline(false)
    await status(page).getByText('Saved', { exact: true }).waitFor({ timeout: 15000 })
    const order = [...new Map(mock.calls.map((c) => [c.command_id, c])).values()].map((c) => [c.cmd, c.expected_version ?? c.step ?? null])
    assert.deepEqual(order, [['create_tournament', null], ['set_setup_step', 1], ['set_season_rules', 1], ['set_season_rules', 2], ['set_setup_step', 2], ['set_season_dates', 3]])
    const s = mock.rows.get(id).season[0]
    assert.deepEqual([s.photo_consent, s.starts_on, s.version, s.setup_step], ['Photos may be posted.', '2026-10-31', 4, 2])
    await context.close()
  }

  // --- Offline after an online read: the next steps open from the last read and pending changes, not an error.
  {
    const { context, mock, page } = await fresh()
    const id = await createVia(page, 'Gulmi Cup')
    await button(page, 'Next').click()
    await page.getByLabel('Photo-consent statement').waitFor()
    await status(page).getByText('Saved', { exact: true }).waitFor({ state: 'detached', timeout: 6000 }).catch(() => {})
    await context.setOffline(true)
    mock.down = true
    await page.getByLabel('Photo-consent statement').fill('Photos may be posted.')
    await button(page, 'Next').click()
    await page.getByLabel('Season starts').waitFor()
    assert.equal(await page.locator('main').getByRole('alert').filter({ hasText: /\S/ }).count(), 0, 'offline step 3 shows an error')
    await button(page, 'Back').click()
    await page.waitForURL(onStep(2))
    assert.equal(await page.getByLabel('Photo-consent statement').inputValue(), 'Photos may be posted.')
    mock.down = false
    await context.setOffline(false)
    await until(page, () => mock.rows.get(id).season[0].photo_consent === 'Photos may be posted.', 'statement not sent')
    await context.close()
  }

  // --- A date edit conflicts: the hand-back names the change and shows both dates in BS and AD.
  {
    const { context, mock, page } = await fresh()
    const id = await createVia(page, 'Gulmi Cup')
    const season = () => mock.rows.get(id).season[0]
    await button(page, 'Next').click()
    await page.getByLabel('Photo-consent statement').fill('Photos may be posted.')
    await button(page, 'Next').click()
    await page.getByLabel('Season starts').waitFor()
    await until(page, () => season().setup_step === 2, 'step 2 not finished')
    Object.assign(season(), { version: season().version + 1, starts_on: '2026-11-07' })
    await page.getByLabel('Season starts').fill('2026-10-31')
    await page.getByLabel('Season ends').fill('2026-11-14')
    await page.getByLabel('Season ends').blur()
    await status(page).getByRole('alert').getByText("Couldn't save", { exact: true }).waitFor()
    await button(page, 'Review this change').click()
    const sheet = page.getByRole('dialog')
    await sheet.getByText('Change the season dates', { exact: true }).waitFor()
    const cols = await sheet.locator('section').evaluateAll((ss) => ss.map((s) => [...s.querySelectorAll('dt, dd')].map((d) => d.textContent)))
    assert.deepEqual(cols, [['Season starts', 'Saturday · Kartik 14, 2083 BS (31 Oct 2026)'], ['Season starts', 'Saturday · Kartik 21, 2083 BS (7 Nov 2026)']])
    await context.close()
  }

  // --- Step 4 (Story 1.10): Next without a preset says why and focuses it; picking a preset sends only its key and
  // fills the Match settings from the preset table; each value saves on leaving the field; out of range isn't sent;
  // switching after edits asks first (Cancel keeps them), an unedited switch doesn't; futsal-only fields hide for
  // other presets; Limited waits for a valid maximum; Custom starts from futsal; Next finishes step 4; reopened, and
  // offline from the device's copy of the presets, the server's values show.
  {
    const { context, mock, page } = await fresh()
    const id = await createVia(page, 'Gulmi Cup')
    const season = () => mock.rows.get(id).season[0]
    Object.assign(season(), { setup_step: 3, photo_consent: 'Photos may be posted.', starts_on: '2026-10-31', ends_on: '2026-11-14', registration_deadline: '2026-10-20' })
    await page.goto(base + `/t/${id}/setup/4`)
    await page.getByRole('heading', { name: 'Step 4 of 7 · Format' }).waitFor()
    const radio = (name) => page.getByRole('radio', { name, exact: true })
    const field = (name) => page.getByLabel(name, { exact: true })
    const sent = () => calls(mock, 'set_match_settings').map(({ command_id: _c, cmd: _n, season_id: _s, ...a }) => a)
    await radio('Futsal').waitFor()
    assert.deepEqual(await page.getByRole('group', { name: 'Format preset' }).getByRole('radio').evaluateAll((rs) => rs.map((r) => r.labels[0].textContent)),
      ['Futsal', '5-a-side', '7-a-side', '11-a-side', 'Custom'])
    await button(page, 'Next').click()
    await page.getByText('Pick a format preset.', { exact: true }).waitFor()
    assert.ok(await radio('Futsal').evaluate((el) => el === document.activeElement), 'Next did not focus the presets')
    assert.equal(calls(mock, 'set_setup_step').filter((c) => c.step === 4).length, 0, 'step 4 finished without a preset')

    await radio('Futsal').check()
    await until(page, () => sent().length === 1, 'preset not sent')
    assert.deepEqual(sent()[0], { expected_version: 1, format_preset: 'futsal' })
    await page.getByRole('heading', { name: 'Match settings · Futsal' }).waitFor()
    const nums = async (...names) => Promise.all(names.map((n) => field(n).inputValue()))
    assert.deepEqual(await nums('Periods', 'Minutes for 1st half', 'Minutes for 2nd half', 'Half-time (minutes)', 'Extra-time periods', 'Minutes per extra-time period',
      'Accumulated-foul warning', 'Timeouts per team per period', 'Power play (minutes)'), ['2', '20', '20', '15', '2', '5', '5', '1', '2'])
    assert.equal(await page.getByLabel('Minutes per period', { exact: true }).count(), 0, 'one length field for every period')
    assert.deepEqual(await Promise.all(['Stopped clock', 'Extra time', 'Shootout', 'Rolling'].map((n) => field(n).isChecked())), [true, true, true, true])
    await page.getByText("Unused timeouts don't carry over. None in extra time.", { exact: true }).waitFor()
    // Each half has its own length: 25 and 20 are saved as a list (period_minutes follows the first); equal lengths go back to period_minutes alone.
    await field('Minutes for 1st half').fill('25')
    await field('Minutes for 1st half').press('Tab')
    await until(page, () => sent().length === 2, 'edit not sent')
    assert.deepEqual(sent()[1], { expected_version: 2, period_lengths: [25, 20], period_minutes: 25 })
    assert.deepEqual(season().period_lengths, [25, 20])
    await field('Minutes for 1st half').fill('0')
    await field('Minutes for 1st half').press('Tab')
    await page.getByText('Use a whole number from 1 to 60.', { exact: true }).waitFor()
    await field('Minutes for 1st half').fill('25')
    await field('Minutes for 1st half').press('Tab')
    await field('Minutes for 2nd half').fill('25')
    await field('Minutes for 2nd half').press('Tab')
    await until(page, () => sent().length === 3, 'equal lengths not sent')
    assert.deepEqual(sent()[2], { expected_version: 3, period_minutes: 25 })
    assert.equal(season().period_lengths, null)
    await field('Half-time (minutes)').fill('31')
    await field('Half-time (minutes)').press('Tab')
    await page.getByText('Use a whole number from 0 to 30.', { exact: true }).waitFor()
    await field('Half-time (minutes)').fill('15')
    await field('Half-time (minutes)').press('Tab')

    await radio('7-a-side').click()
    const sheet = page.getByRole('dialog', { name: 'Replace your Match settings with the 7-a-side defaults?' })
    await sheet.waitFor()
    await sheet.getByText('Futsal (changed): 2 × 25 min, stopped clock, half-time 15, extra time 2 × 5, shootout, rolling substitutions, foul warning at 5, '
      + 'timeouts per period 1, power play 2 min → to 7-a-side: 2 × 30 min, running clock, half-time 10, no extra time, shootout, rolling substitutions').waitFor()
    assert.ok(await sheet.getByRole('button', { name: 'Cancel' }).evaluate((el) => el === document.activeElement), 'focus not on Cancel')
    await sheet.getByRole('button', { name: 'Cancel' }).click()
    await sheet.waitFor({ state: 'hidden' })
    assert.equal(sent().length, 3, 'Cancel sent something')
    assert.deepEqual([await radio('Futsal').isChecked(), await field('Minutes for 1st half').inputValue()], [true, '25'])
    await radio('7-a-side').click()
    await sheet.getByRole('button', { name: 'Replace Match settings' }).click()
    await until(page, () => sent().length === 4, '7-a-side not sent')
    assert.deepEqual(sent()[3], { expected_version: 4, format_preset: '7-a-side' })
    await page.getByRole('heading', { name: 'Match settings · 7-a-side' }).waitFor()
    assert.deepEqual(await nums('Periods', 'Minutes for 1st half', 'Minutes for 2nd half', 'Half-time (minutes)'), ['2', '30', '30', '10'])
    assert.equal(await page.getByLabel('Accumulated-foul warning').count() + await page.getByLabel('Extra-time periods').count(), 0, 'futsal-only or extra-time fields shown')
    assert.ok(await field('Running clock').isChecked())

    await radio('5-a-side').click()
    await until(page, () => sent().length === 5, 'unedited switch not sent')
    assert.equal(await page.getByRole('dialog').count(), 0, 'unedited switch asked')
    assert.deepEqual(sent()[4], { expected_version: 5, format_preset: '5-a-side' })

    await field('Limited').check()
    await page.getByText('Set the maximum substitutions.', { exact: true }).waitFor()
    await field('Maximum substitutions').fill('0')
    await field('Maximum substitutions').press('Tab')
    await page.getByText('Set the maximum substitutions.', { exact: true }).waitFor()
    await page.waitForTimeout(200)
    assert.equal(sent().length, 5, 'Limited sent without a valid maximum')
    await field('Maximum substitutions').fill('3')
    await field('Maximum substitutions').press('Tab')
    await until(page, () => sent().length === 6, 'maximum not sent')
    assert.deepEqual(sent()[5], { expected_version: 6, substitutions: 'limited', max_substitutions: 3 })

    await radio('Custom').click()
    await page.getByRole('dialog', { name: 'Replace your Match settings with the Custom defaults?' }).getByRole('button', { name: 'Replace Match settings' }).click()
    await page.getByRole('heading', { name: 'Match settings · Custom' }).waitFor()
    assert.deepEqual(await nums('Minutes for 1st half', 'Accumulated-foul warning', 'Power play (minutes)'), ['20', '5', '2'])
    await button(page, 'Next').click()
    await page.waitForURL(onStep(5))
    await page.getByRole('heading', { name: 'Step 5 of 7 · Line-up rules' }).waitFor()
    await until(page, () => season().setup_step === 4 && season().format_preset === 'custom', 'step 4 not finished')
    assert.deepEqual(SETTING_KEYS.map((k) => season()[k]), SETTING_KEYS.map((k) => PRESETS[4][k]))

    await page.goto(base + `/t/${id}/setup/4`)
    await page.getByRole('heading', { name: 'Match settings · Custom' }).waitFor()
    assert.ok(await radio('Custom').isChecked())
    await context.setOffline(true)
    mock.down = true
    await button(page, 'Back').click()
    await page.getByLabel('Season starts').waitFor()
    await button(page, 'Next').click()
    await page.getByRole('heading', { name: 'Match settings · Custom' }).waitFor()
    assert.equal(await page.locator('main').getByRole('alert').filter({ hasText: /\S/ }).count(), 0, 'offline step 4 shows an error')
    await context.close()
  }

  // --- Step 4 offline: a queued preset and value show again after Back and Next, then replay in order. A conflict on a
  // Match settings edit opens the hand-back with the command's words and On/Off for a switch.
  {
    const { context, mock, page } = await fresh()
    const id = await createVia(page, 'Gulmi Cup')
    const season = () => mock.rows.get(id).season[0]
    Object.assign(season(), { setup_step: 3, photo_consent: 'Photos may be posted.', starts_on: '2026-10-31', ends_on: '2026-11-14', registration_deadline: '2026-10-20' })
    await page.goto(base + `/t/${id}/setup/4`)
    await page.getByRole('group', { name: 'Format preset' }).waitFor()
    await context.setOffline(true)
    mock.down = true
    await page.getByRole('radio', { name: '7-a-side', exact: true }).check()
    await page.getByLabel('Minutes for 1st half', { exact: true }).fill('25')
    await page.getByLabel('Minutes for 1st half', { exact: true }).press('Tab')
    await button(page, 'Back').click()
    await page.getByLabel('Season starts').waitFor()
    await button(page, 'Next').click()
    await page.getByRole('heading', { name: 'Match settings · 7-a-side' }).waitFor()
    assert.equal(await page.getByLabel('Minutes for 1st half', { exact: true }).inputValue(), '25', 'queued value not shown')
    mock.down = false
    await context.setOffline(false)
    await until(page, () => season().period_minutes === 25, 'queued settings not sent')
    const order = [...new Map(calls(mock, 'set_match_settings').map((c) => [c.command_id, c])).values()].map((c) => [c.expected_version, c.format_preset ?? c.period_minutes])
    assert.deepEqual(order, [[1, '7-a-side'], [2, 25]])

    Object.assign(season(), { version: season().version + 1 })
    await page.getByLabel('Shootout', { exact: true }).uncheck()
    await status(page).getByRole('alert').getByText("Couldn't save", { exact: true }).waitFor()
    await button(page, 'Review this change').click()
    const sheet = page.getByRole('dialog')
    await sheet.getByText('Change the Match settings', { exact: true }).waitFor()
    const cols = await sheet.locator('section').evaluateAll((ss) => ss.map((s) => [...s.querySelectorAll('dt, dd')].map((d) => d.textContent)))
    assert.deepEqual(cols, [['Shootout', 'Off'], ['Shootout', 'On']])
    await context.close()
  }

  // --- Steps 5 and 6 (Story 1.11): the preset's line-up defaults show and Next saves them; a starter count of 0 says why
  // and isn't sent; a Staff role saves when ticked. Step 6: Next without a Structure says why and focuses it; groups
  // then knockout asks for the groups, qualifiers 0 or as many as the Teams per group say why and aren't sent; league
  // hides the groups, knockout only hides points and tie-breaks; tie-breaks start in the default order, Move down /
  // Remove / Add back each send the whole order, keep focus on the item and say what happened; Next finishes step 6;
  // reopened, the server's values show. A queued step 5 edit shows again offline. A tie-break conflict hands back in words.
  {
    const { context, mock, page } = await fresh()
    const id = await createVia(page, 'Gulmi Cup')
    const season = () => mock.rows.get(id).season[0]
    Object.assign(season(), { setup_step: 4, photo_consent: 'Photos may be posted.', starts_on: '2026-10-31', ends_on: '2026-11-14',
      registration_deadline: '2026-10-20', ...Object.fromEntries(SETTING_KEYS.map((k) => [k, PRESETS[0][k]])), format_preset: 'futsal' })
    await page.goto(base + `/t/${id}/setup/5`)
    await page.getByRole('heading', { name: 'Step 5 of 7 · Line-up rules' }).waitFor()
    const field = (name) => page.getByLabel(name, { exact: true })
    const sent = (cmd) => calls(mock, cmd).map(({ command_id: _c, cmd: _n, season_id: _s, ...a }) => a)
    assert.deepEqual([await field('Starters').inputValue(), await field('Maximum bench').inputValue()], ['5', '9'])
    const roles = page.getByRole('group', { name: 'Allowed Staff roles' }).getByRole('checkbox')
    assert.deepEqual(await roles.evaluateAll((cs) => cs.map((c) => `${c.labels[0].textContent}:${c.checked}`)),
      ['Manager:true', 'Coach:true', 'Assistant coach:false', 'Physio:false', 'Doctor:false', 'Kit manager:false'])
    await field('Starters').fill('0')
    await field('Starters').press('Tab')
    await page.getByText('Use a whole number from 1 to 11.', { exact: true }).waitFor()
    await field('Physio').check()
    await until(page, () => sent('set_lineup_rules').length === 1, 'role not sent')
    assert.deepEqual(sent('set_lineup_rules')[0], { expected_version: 1, staff_roles: ['manager', 'coach', 'physio'] })
    await button(page, 'Next').click()
    await page.waitForTimeout(200)
    assert.ok(await field('Starters').evaluate((el) => el === document.activeElement), 'Next did not focus starters')
    assert.equal(calls(mock, 'set_setup_step').filter((c) => c.step === 5).length, 0, 'step 5 finished with 0 starters')
    await field('Starters').fill('5')
    await button(page, 'Next').click()
    await page.getByRole('heading', { name: 'Step 6 of 7 · Structure' }).waitFor()
    await until(page, () => season().setup_step === 5 && season().starters === 5, 'step 5 not finished')
    assert.deepEqual(sent('set_lineup_rules')[1], { expected_version: 2, starters: 5, max_bench: 9 })

    await button(page, 'Next').click()
    await page.getByText('Pick a Structure.', { exact: true }).waitFor()
    assert.ok(await page.getByRole('radio', { name: 'Groups then knockout' }).evaluate((el) => el === document.activeElement), 'Next did not focus the Structure')
    await page.getByRole('radio', { name: 'Groups then knockout' }).check()
    await until(page, () => sent('set_structure').length === 1, 'structure not sent')
    assert.deepEqual(sent('set_structure')[0], { expected_version: 3, structure: 'groups_knockout' })
    assert.equal(await field('Points for a win').inputValue(), '3')
    const items = () => page.locator('ol.tiebreaks > li > .body').allTextContents()
    assert.deepEqual(await items(), ['1. Head-to-head points', '2. Head-to-head goal difference', '3. Shootout between the tied Teams',
      '4. Overall goal difference', '5. Goals scored'])
    await field('Number of groups').fill('2')
    await field('Teams per group').fill('4')
    await field('Qualifiers per group').fill('4')
    await field('Qualifiers per group').press('Tab')
    const tooMany = 'Use a whole number from 1 to 3: fewer Teams qualify than play in each group of 4.'
    await page.getByText(tooMany, { exact: true }).waitFor()
    await field('Qualifiers per group').fill('0')
    await field('Qualifiers per group').press('Tab')
    await page.getByText(tooMany, { exact: true }).waitFor()
    await page.waitForTimeout(200)
    assert.equal(sent('set_structure').some((c) => c.qualifiers_per_group != null), false, 'bad qualifiers sent')
    await field('Qualifiers per group').fill('2')
    await field('Qualifiers per group').press('Tab')
    await until(page, () => season().qualifiers_per_group === 2, 'qualifiers not saved')
    assert.deepEqual([season().group_count, season().teams_per_group], [2, 4])
    await field('Teams per group').fill('2')
    await field('Teams per group').press('Tab')
    await page.getByText('Use a whole number from 3 to 16: each group needs more Teams than the 2 who qualify.', { exact: true }).waitFor()
    await page.waitForTimeout(200)
    assert.equal(season().teams_per_group, 4, 'teams per group at the qualifiers sent')
    await field('Teams per group').fill('4')
    await field('Teams per group').press('Tab')

    await button(page, 'Move down Head-to-head points').click()
    await until(page, () => sent('set_structure').at(-1).tiebreaks, 'order not sent')
    assert.deepEqual(sent('set_structure').at(-1).tiebreaks, ['h2h_goal_difference', 'h2h_points', 'h2h_shootout', 'goal_difference', 'goals_scored'])
    assert.ok(await button(page, 'Move down Head-to-head points').evaluate((el) => el === document.activeElement), 'focus left the moved item')
    await page.getByText('Head-to-head points moved to number 2 of 5.', { exact: true }).waitFor()
    await button(page, 'Remove Goals scored').click()
    await until(page, () => season().tiebreaks.length === 4, 'remove not sent')
    assert.ok(await button(page, 'Add back Goals scored').evaluate((el) => el === document.activeElement), 'focus not on Add back')
    await button(page, 'Add back Goals scored').click()
    await until(page, () => season().tiebreaks.at(-1) === 'goals_scored', 'add back not sent')
    assert.ok(await button(page, 'Remove Goals scored').evaluate((el) => el === document.activeElement), 'focus not on the added item')
    assert.equal(await button(page, 'Move up Head-to-head goal difference').isDisabled(), true, 'first item can move up')

    await page.getByRole('radio', { name: 'League' }).check()
    await until(page, () => season().structure === 'league', 'league not sent')
    assert.equal(await field('Number of groups').count(), 0, 'league shows the groups')
    await field('Points for a win').waitFor()
    await page.getByRole('radio', { name: 'Knockout only' }).check()
    await until(page, () => season().structure === 'knockout', 'knockout not sent')
    assert.equal(await field('Points for a win').count() + await page.locator('ol.tiebreaks').count(), 0, 'knockout shows points or tie-breaks')
    await page.getByRole('radio', { name: 'Groups then knockout' }).check()
    assert.equal(await field('Qualifiers per group').inputValue(), '2')
    await button(page, 'Next').click()
    await page.waitForURL(onStep(7))
    await page.getByText('No Sponsors yet.', { exact: true }).waitFor()
    await until(page, () => season().setup_step === 6, 'step 6 not finished')

    await page.goto(base + `/t/${id}/setup/6`)
    await field('Qualifiers per group').waitFor()
    assert.ok(await page.getByRole('radio', { name: 'Groups then knockout' }).isChecked())
    assert.deepEqual((await items())[0], '1. Head-to-head goal difference')

    // A tie-break edit conflicts: the hand-back names it and shows both orders in words.
    Object.assign(season(), { version: season().version + 1, tiebreaks: ['goals_scored'] })
    await button(page, 'Move up Head-to-head points').click()
    await status(page).getByRole('alert').getByText("Couldn't save", { exact: true }).waitFor()
    await button(page, 'Review this change').click()
    const sheet = page.getByRole('dialog')
    await sheet.getByText('Change the tie-break order', { exact: true }).waitFor()
    const cols = await sheet.locator('section').evaluateAll((ss) => ss.map((s) => [...s.querySelectorAll('dt, dd')].map((d) => d.textContent)))
    assert.deepEqual(cols, [['Tie-breaks', 'Head-to-head points, Head-to-head goal difference, Shootout between the tied Teams, Overall goal difference, Goals scored'],
      ['Tie-breaks', 'Goals scored']])
    await sheet.getByRole('button', { name: 'Keep their version' }).click()
    await context.close()
  }

  // --- Step 5 offline: a queued role and starters show again after Back and Next, then replay in order.
  {
    const { context, mock, page } = await fresh()
    const id = await createVia(page, 'Gulmi Cup')
    const season = () => mock.rows.get(id).season[0]
    Object.assign(season(), { setup_step: 4, ...Object.fromEntries(SETTING_KEYS.map((k) => [k, PRESETS[2][k]])), format_preset: '7-a-side' })
    await page.goto(base + `/t/${id}/setup/5`)
    await page.getByLabel('Starters', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('Starters', { exact: true }).inputValue(), '7', '7-a-side default not shown')
    await context.setOffline(true)
    mock.down = true
    await page.getByLabel('Doctor', { exact: true }).check()
    await page.getByLabel('Starters', { exact: true }).fill('6')
    await button(page, 'Back').click()
    await page.getByRole('heading', { name: 'Step 4 of 7 · Format' }).waitFor()
    await button(page, 'Next').click()
    await page.getByRole('heading', { name: 'Step 5 of 7 · Line-up rules' }).waitFor()
    assert.equal(await page.getByLabel('Starters', { exact: true }).inputValue(), '6', 'queued starters not shown')
    assert.ok(await page.getByLabel('Doctor', { exact: true }).isChecked(), 'queued role not shown')
    mock.down = false
    await context.setOffline(false)
    await until(page, () => season().starters === 6 && season().staff_roles.includes('doctor'), 'queued line-up rules not sent')
    const order = [...new Map(calls(mock, 'set_lineup_rules').map((c) => [c.command_id, c])).values()].map((c) => c.expected_version)
    assert.deepEqual(order, [...order].sort((a, b) => a - b), 'not replayed in order')
    await context.close()
  }

  // --- Wizard header and defaults (UX-2): "New tournament", 1/7, a Save slot that moves nothing, the consent default saved by Next, the date hint.
  {
    const { context, mock, page } = await fresh()
    // Empty My tournaments: what happens next, one Primary, and where an invite goes.
    await page.goto(base + '/')
    await page.getByText('Set one up in 7 short steps: name, rules, dates, format, line-ups, structure and Sponsors. Teams then register with a link you share.', { exact: true }).waitFor()
    await page.getByText('Invited by another Organiser? Open the invite link they sent you on this phone.', { exact: true }).waitFor()
    assert.equal(await page.locator('main .ui-primary').count(), 1, 'one Primary on the empty list')
    await page.goto(base + '/new')
    await page.getByRole('heading', { name: 'Step 1 of 7 · Name & logo' }).waitFor()
    assert.equal(await page.locator('.wizard-name').textContent(), 'New tournament')
    assert.equal(await page.locator('.wizard-progress > div').evaluate((el) => Math.round(el.getBoundingClientRect().width / el.parentElement.getBoundingClientRect().width * 7)), 1, 'bar 1/7')
    await page.getByLabel('Tournament name').fill('Gulmi Cup')
    await page.getByLabel('Tournament name').press('Tab')
    await page.waitForURL(onStep(1))
    // A rename on the created Tournament: the Save status comes and goes in its slot, and the first field never moves.
    const first = () => page.getByLabel('Tournament name').evaluate((el) => el.getBoundingClientRect().y)
    const y0 = await first()
    await page.getByLabel('Tournament name').fill('Gulmi Gold Cup')
    await page.getByLabel('Tournament name').press('Tab')
    const seen = []
    for (let i = 0; i < 40; i++) {
      seen.push(await first())
      await page.waitForTimeout(50)
    }
    assert.ok(seen.every((y) => y === y0), `field moved while saving: ${[...new Set(seen)]}`)
    await status(page).getByText('Saved', { exact: true }).waitFor({ timeout: 15000 })
    assert.equal(await first(), y0, 'field moved when saved')
    assert.equal(await page.locator('body > .save-bar, #root > .save-bar').count(), 0, 'page-wide Save bar on a wizard route')
    assert.equal(await page.locator('.wizard-name').textContent(), 'Gulmi Gold Cup')
    const id = [...mock.rows.keys()][0]
    await button(page, 'Next').click()
    await page.getByRole('heading', { name: 'Step 2 of 7 · Description & rules' }).waitFor()
    await button(page, 'Next').click()
    await page.getByRole('heading', { name: 'Step 3 of 7 · Dates' }).waitFor()
    await until(page, () => /^Teams agree that photos/.test(mock.rows.get(id).season[0].photo_consent), 'consent default not saved')
    const hints = page.getByText('Shown to fans in BS and AD, like Saturday · Kartik 14, 2083 BS (31 Oct 2026).', { exact: true })
    await until(page, async () => (await hints.count()) === 3, 'date hint on each empty date')
    await page.getByLabel('Season starts').fill('2026-10-31')
    assert.equal(await page.getByText('Shown to fans in BS and AD', { exact: false }).count(), 2, 'hint replaced once set')
    await context.close()
  }

  // --- Laptop: content at most 960px, centred, sample beside the fields. Phone: one column, the bar fixed at the bottom.
  {
    const { context, page } = await fresh({ viewport: { width: 1280, height: 900 } })
    await createVia(page, 'Gulmi Cup')
    const box = await page.locator('main.wizard').boundingBox()
    assert.ok(box.width <= 960, `content ${box.width}px wide`)
    assert.ok(Math.abs(box.x - (1280 - box.x - box.width)) <= 1, 'content not centred')
    const fields = await page.locator('.wizard-fields').boundingBox()
    const sample = await page.locator('.sample .graphic-thumb').boundingBox()
    assert.ok(sample.x >= fields.x + fields.width && Math.abs(sample.y - fields.y) < 40, 'sample not beside the fields')
    assert.ok(Math.abs(sample.height / sample.width - 5 / 4) < 0.01, 'sample not 4:5')
    await page.setViewportSize({ width: 390, height: 844 })
    const [f, s] = [await page.locator('.wizard-fields').boundingBox(), await page.locator('.sample').boundingBox()]
    assert.ok(s.y >= f.y + f.height, 'phone: not one column')
    const bar = await page.locator('.wizard-bar').boundingBox()
    assert.equal(Math.round(bar.y + bar.height), 844, 'bar not at the bottom')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, 'horizontal scroll on phone')
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).scrollPaddingBottom), `${bar.height}px`, 'scroll-padding-bottom')
    await context.close()
  }
} finally {
  await browser.close()
  await server.close()
}
console.log('ok')
