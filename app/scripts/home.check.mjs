// Story 1.12 home check: the Tournament home (App bar, Tab bar, remembered tab) and Settings sections in real Chrome,
// every UI row of the spec's I/O matrix. Supabase is mocked by route interception: the tournament read, the presets and
// every command (recorded, answered ok with the row's next version). The app is built with a fake Supabase URL into
// node_modules/.home-dist. `npm run check:home`. Needs Google Chrome.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'

const SUPA = 'https://fake.supabase.co'
const ME = '00000000-0000-4000-8000-000000000001'
const T = '22222222-0000-4000-8000-000000000001'
const T2 = '22222222-0000-4000-8000-000000000002'
const T3 = '22222222-0000-4000-8000-000000000003'
const outDir = 'node_modules/.home-dist'
Object.assign(process.env, { VITE_SUPABASE_URL: SUPA, VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fake' })
delete process.env.VITE_TURNSTILE_SITE_KEY
delete process.env.VITE_APP_URL
await build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } })
const server = await preview({ logLevel: 'silent', build: { outDir }, preview: { port: 4184 } })
const base = server.resolvedUrls.local[0].replace(/\/$/, '')

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
function session() {
  const exp = Math.floor(Date.now() / 1000) + 3600
  const email = 'org@example.com'
  const jwt = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: ME, email, exp, role: 'authenticated', aud: 'authenticated' })}.sig`
  const user = { id: ME, aud: 'authenticated', role: 'authenticated', email, email_confirmed_at: '2026-11-08T00:00:00Z', app_metadata: {}, user_metadata: {}, identities: [{ id: 'i1' }], created_at: '2026-11-08T00:00:00Z' }
  return { access_token: jwt, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: 'rt', user }
}

const FUTSAL = { key: 'futsal', label: 'Futsal', sort: 1, confirmed: true, futsal_rules: true, periods: 2, period_minutes: 20, clock: 'stopped',
  half_time_minutes: 15, extra_time: true, extra_time_periods: 2, extra_time_minutes: 5, shootout: true, substitutions: 'rolling',
  max_substitutions: null, foul_warning: 5, timeouts_per_period: 1, power_play_minutes: 2, starters: 5, max_bench: 9 }
const tournament = (id, name, setupStep) => ({
  id, name, brand_primary: '#0a1a3f', brand_secondary: '#f58220', logo_path: null, version: 1,
  season: [{ id: `${id.slice(0, -1)}9`, number: 1, status: 'setup', setup_step: setupStep, version: 1, description: '', rules: '', photo_consent: '',
    starts_on: null, ends_on: null, registration_deadline: null, format_preset: null, starters: null, max_bench: null, staff_roles: ['manager', 'coach'],
    structure: null, group_count: null, teams_per_group: null, qualifiers_per_group: null, points_win: 3, points_draw: 1, points_loss: 0,
    tiebreaks: ['h2h_points', 'h2h_goal_difference', 'h2h_shootout', 'goal_difference', 'goals_scored'] }],
})

const browser = await chromium.launch({ channel: 'chrome' })
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }

/** A signed-in context; mock.calls: every command body (cmd: its name); mock.down: Supabase unreachable. */
async function fresh({ viewport = { width: 390, height: 844 }, setupStep = 3, blockTabStorage = false } = {}) {
  const done = tournament(T3, 'Done Cup', 7)
  done.season[0].status = 'registration'
  const mock = { rows: [tournament(T, 'Gulmi Cup', setupStep), tournament(T2, 'Hill Cup', 0), done], calls: [], down: false }
  const context = await browser.newContext({ serviceWorkers: 'block', viewport })
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort())
  const json = (route, data) => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(data) })
  await context.route(`${SUPA}/auth/v1/**`, (route) =>
    route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers: cors }) : json(route, session()))
  await context.route(`${SUPA}/rest/v1/**`, async (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    if (mock.down) return route.abort('internetdisconnected')
    const path = new URL(req.url()).pathname
    if (path === '/rest/v1/tournament') return json(route, mock.rows)
    if (path === '/rest/v1/format_preset') return json(route, [FUTSAL])
    if (mock.readDelay && req.method() === 'GET') await new Promise((r) => setTimeout(r, mock.readDelay))
    if (mock.read?.[path]) return json(route, mock.read[path](new URL(req.url()).searchParams.get('season_id') ?? '', new URL(req.url()).searchParams))
    if (path === '/rest/v1/sponsor' || path === '/rest/v1/custom_template' || path === '/rest/v1/team' || path === '/rest/v1/draw_slot') return json(route, [])
    if (path === '/rest/v1/rpc/server_now') return json(route, new Date().toISOString())
    // Any other read (match, season) has no rows here.
    if (req.method() === 'GET') return json(route, [])
    const a = JSON.parse(req.postData())
    const cmd = path.replace('/rest/v1/rpc/', '')
    mock.calls.push({ ...a, cmd })
    if (cmd === 'new_season' && mock.failNext) {
      mock.failNext = false
      return route.fulfill({ status: 500, headers: cors, contentType: 'application/json', body: '{"message":"boom"}' })
    }
    if (cmd === 'new_season') {
      if (mock.delay) await new Promise((r) => setTimeout(r, mock.delay))
      const t = mock.rows.find((x) => x.id === a.tournament_id)
      const src = t.season.reduce((m, x) => (x.number > m.number ? x : m))
      t.season.push({ ...src, id: a.season_id, number: src.number + 1, status: 'setup', setup_step: 2, version: 1, starts_on: null, ends_on: null, registration_deadline: null })
    }
    const row = a.season_id ? mock.rows.flatMap((t) => t.season).find((s) => s.id === a.season_id) : mock.rows.find((t) => t.id === a.tournament_id)
    if (row && cmd !== 'set_setup_step') {
      row.version++
      for (const [k, v] of Object.entries(a)) if (k in row && v != null && k !== 'version') row[k] = v
    }
    return json(route, { ok: true, code: null, message: 'Done.', ...(row ? { version: row.version } : {}) })
  })
  await context.addInitScript((v) => localStorage.setItem('sb-fake-auth-token', v), JSON.stringify(session()))
  if (blockTabStorage) {
    await context.addInitScript(() => {
      const get = Storage.prototype.getItem
      const set = Storage.prototype.setItem
      Storage.prototype.getItem = function (k) { if (String(k).startsWith('tsl-tab:')) throw new Error('blocked'); return get.call(this, k) }
      Storage.prototype.setItem = function (k, v) { if (String(k).startsWith('tsl-tab:')) throw new Error('blocked'); return set.call(this, k, v) }
    })
  }
  const page = await context.newPage()
  await page.emulateMedia({ colorScheme: 'light' })
  return { context, mock, page }
}

const button = (page, name) => page.getByRole('button', { name, exact: true })
const tab = (page, name) => page.getByRole('tab', { name, exact: true })
const selected = async (page) => page.getByRole('tab', { selected: true }).textContent()
const calls = (mock, name) => mock.calls.filter((c) => c.cmd === name)
const until = async (page, fn, what, ms = 8000) => {
  for (const t = Date.now(); !(await fn()); await page.waitForTimeout(50)) if (Date.now() - t > ms) assert.fail(`timed out: ${what}`)
}
const noScroll = async (page, w) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), w, `horizontal scroll at ${w}px`)

try {
  // --- Open home: App bar (logo circle, name, Season line, icon buttons), three equal tabs with Matches selected,
  // "Continue setup" on Matches, no Save status while nothing is pending. My tournaments' card opens it.
  {
    const { context, page } = await fresh()
    await page.goto(base + '/')
    await button(page, 'Open Gulmi Cup').click()
    await page.waitForURL((u) => u.pathname === `/t/${T}`)
    const bar = page.locator('header.home-bar')
    await bar.getByRole('heading', { name: 'Gulmi Cup' }).waitFor()
    assert.equal((await bar.locator('summary').textContent()).trim(), 'Season 1 · Setup ▾')
    const logo = await bar.locator('.home-logo').evaluate((el) => [el.getBoundingClientRect().width, getComputedStyle(el).borderRadius, el.textContent])
    assert.deepEqual([logo[0], logo[2]], [32, 'G'], 'logo not a 32px initial')
    assert.ok(parseFloat(logo[1]) >= 16, 'logo not round')
    // On a phone the tabs and Settings sit at the bottom of the screen, and stay there on the other pages (FT-17).
    await page.locator('.phone-dock').getByRole('button', { name: 'Open settings', exact: true }).waitFor()
    const dock = await page.locator('.phone-dock').boundingBox()
    assert.deepEqual([Math.round(dock.x), Math.round(dock.width), Math.round(dock.y + dock.height)], [0, 390, 844], 'bottom bar not at the bottom')
    await bar.getByRole('button', { name: 'Back to My tournaments', exact: true }).waitFor()
    assert.equal(await page.locator('.save-bar').count(), 1, 'more than one Save status')
    assert.ok(await page.locator('.home-bar .save-bar-empty').count(), 'Save status shown with nothing pending')
    assert.equal(await page.getByRole('tab').count(), 3)
    assert.equal(await selected(page), 'Matches')
    assert.deepEqual(await page.getByRole('tab').evaluateAll((ts) => ts.map((t) => t.getAttribute('aria-selected'))), ['true', 'false', 'false'])
    const look = await page.getByRole('tab').evaluateAll((ts) => ts.map((t) => {
      const s = getComputedStyle(t)
      return [Math.round(t.getBoundingClientRect().width), s.fontWeight, s.boxShadow !== 'none']
    }))
    assert.ok(look.every(([w]) => Math.abs(w - look[0][0]) <= 1), 'tabs not equal')
    assert.deepEqual(look.map(([, w, u]) => [w, u]), [['800', true], ['600', false], ['600', false]], 'tab weights or underline')
    const panel = page.getByRole('tabpanel')
    await panel.getByText('Setup of Season 1 is at step 4 of 7.', { exact: true }).waitFor()
    await panel.getByRole('button', { name: 'Continue setup' }).waitFor()
    // Season switcher opens and says what it holds.
    await bar.locator('summary').click()
    await bar.getByText('Season 1 · Setup · current', { exact: true }).waitFor()
    assert.ok(await button(page, 'Start new season').isDisabled(), 'Start new season enabled while Season 1 is in setup')
    await bar.getByText('Season 1 is still running. Finish it before starting Season 2.', { exact: true }).waitFor()
    await noScroll(page, 390)
    // The other pages keep the bar: Settings is marked, and a tab opens its list (FT-17).
    await button(page, 'Open settings').click()
    await page.waitForURL((u) => u.pathname === `/t/${T}/settings`)
    const nav = page.getByRole('navigation', { name: 'Tournament', exact: true })
    assert.equal(await nav.getByRole('button', { name: 'Open settings' }).getAttribute('aria-current'), 'true')
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/settings.png` })
    await nav.getByRole('button', { name: 'Open Teams' }).click()
    await page.getByRole('tab', { name: 'Teams', selected: true }).waitFor()
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/home.png` })
    await page.getByRole('tab', { name: 'Matches' }).click()
    await panel.getByRole('button', { name: 'Continue setup' }).click()
    await page.waitForURL((u) => u.pathname === `/t/${T}/setup/4`)
    await page.goto(base + `/t/${T}`)
    await bar.getByRole('button', { name: 'Back to My tournaments' }).click()
    await page.getByRole('heading', { name: 'My tournaments' }).waitFor()
    // Registration open: the Matches tab says what comes next, no setup.
    await button(page, 'Open Done Cup').click()
    await page.getByRole('tabpanel').getByText('Record the draw once you know the Teams. They can register later.', { exact: true }).waitFor()
    assert.equal(await button(page, 'Continue setup').count(), 0, 'Continue setup after setup')
    await context.close()
  }

  // --- Remember tab per Tournament, keyboard tabs (roving focus), Matches default for another Tournament.
  {
    const { context, page } = await fresh()
    await page.goto(base + `/t/${T}`)
    await tab(page, 'Teams').click()
    // This Season has no consent statement or dates yet, so the Teams tab asks for setup first (Story 2.1).
    await page.getByText('Finish setup before adding Teams: add the photo-consent statement and the Season dates.', { exact: true }).waitFor()
    await page.reload()
    await tab(page, 'Teams').waitFor()
    assert.equal(await selected(page), 'Teams', 'tab not remembered')
    assert.deepEqual(await page.getByRole('tab').evaluateAll((ts) => ts.map((t) => t.tabIndex)), [-1, 0, -1], 'roving tabindex')
    await tab(page, 'Teams').focus()
    await page.keyboard.press('ArrowRight')
    assert.equal(await selected(page), 'Graphics')
    assert.ok(await tab(page, 'Graphics').evaluate((el) => el === document.activeElement), 'ArrowRight did not move focus')
    await page.keyboard.press('ArrowRight')
    assert.equal(await selected(page), 'Matches', 'ArrowRight did not wrap')
    await page.keyboard.press('End')
    assert.equal(await selected(page), 'Graphics')
    await page.keyboard.press('Home')
    assert.equal(await selected(page), 'Matches')
    await page.keyboard.press('ArrowLeft')
    assert.equal(await selected(page), 'Graphics', 'ArrowLeft did not wrap')
    await page.goto(base + `/t/${T2}`)
    await tab(page, 'Matches').waitFor()
    assert.equal(await selected(page), 'Matches', 'another Tournament did not start on Matches')
    await context.close()
  }

  // --- Storage blocked: the home still opens on Matches and tabs still switch.
  {
    const { context, page } = await fresh({ blockTabStorage: true })
    await page.goto(base + `/t/${T}`)
    await tab(page, 'Matches').waitFor()
    assert.equal(await selected(page), 'Matches')
    await tab(page, 'Graphics').click()
    assert.equal(await selected(page), 'Graphics')
    await context.close()
  }

  // --- Settings edit: the section is the wizard step without Next; a changed number sends only itself, no
  // set_setup_step; an invalid one says why and isn't sent; Back returns to the Settings list.
  {
    const { context, mock, page } = await fresh()
    mock.readDelay = 700
    await page.goto(base + `/t/${T}`)
    await page.locator('div.skeleton-card').waitFor()
    assert.equal(await button(page, 'Open settings').count(), 0, 'a Settings button that moves once the page has loaded')
    mock.readDelay = 0
    await button(page, 'Open settings').click()
    await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
    await button(page, 'Reset tournament').waitFor() // it shows once the Season is read
    const list = await page.locator('.home-list .ui-button:visible').allTextContents()
    assert.deepEqual(list, ['Change name and logo', 'Change description and rules', 'Change dates', 'Change Format', 'Change Line-up rules',
      'Change Structure', 'Change Sponsors', 'Manage Scorers', 'Open the Overlay link', 'Turn on the public page', 'Choose a graphics template', 'Manage co-organisers', 'Open Seasons', 'Open the plan', 'Open the Activity log', 'Reset tournament'])
    assert.deepEqual(await page.locator('.home h2').filter({ hasText: /^(Season setup|Match day and stream|People and plan)$/ }).allTextContents(), ['Season setup', 'Match day and stream', 'People and plan'])
    assert.equal(await page.locator('.home-bar .home-logo').count(), 1, 'Tournament identity in the Settings bar')
    await button(page, 'Change Structure').click()
    await page.getByRole('heading', { name: 'Settings · Structure' }).waitFor()
    assert.equal(await button(page, 'Next').count(), 0, 'Next shown in Settings')
    // A table needs a Structure: pick League (saved on change), then edit points.
    await page.getByRole('radio', { name: 'League' }).check()
    const win = page.getByLabel('Points for a win', { exact: true })
    await win.fill('12')
    await win.press('Tab')
    await page.getByText('Use a whole number from 0 to 9.', { exact: true }).waitFor()
    await win.fill('4')
    await win.press('Tab')
    await until(page, () => calls(mock, 'set_structure').length === 2, 'points not sent')
    const sent = calls(mock, 'set_structure').map(({ command_id: _c, cmd: _n, season_id: _s, expected_version: _v, ...x }) => x)
    assert.deepEqual(sent, [{ structure: 'league' }, { points_win: 4 }])
    await button(page, 'Back to settings').click()
    await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
    await page.waitForTimeout(300)
    assert.equal(calls(mock, 'set_setup_step').length, 0, 'Settings sent set_setup_step')
    assert.equal(calls(mock, 'set_structure').length, 2, 'Back resent')
    // The wizard step shows the same values.
    await page.goto(base + `/t/${T}/settings/structure`)
    assert.equal(await page.getByLabel('Points for a win', { exact: true }).inputValue(), '4')
    await button(page, 'Back to settings').click()
    await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
    // Every section's Back returns to Settings, sending no step.
    for (const [label, heading] of [['Change name and logo', 'Name & logo'], ['Change Format', 'Format'], ['Change Line-up rules', 'Line-up rules'],
      ['Change dates', 'Dates']]) {
      await button(page, label).click()
      await page.getByRole('heading', { name: `Settings · ${heading}` }).waitFor()
      await button(page, 'Back to settings').click()
      await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
    }
    assert.equal(calls(mock, 'set_setup_step').length, 0, 'a section sent set_setup_step')
    // Opened from the list, a section's Back steps back in history, so the browser's Back never reopens a section.
    await page.goBack()
    await until(page, () => !/\/settings\/\w/.test(new URL(page.url()).pathname), 'browser Back reopened a section')
    await page.goto(base + `/t/${T}/settings`)
    await button(page, 'Back to tournament home').click()
    await page.waitForURL((u) => u.pathname === `/t/${T}`)
    await context.close()
  }

  // --- Section past progress: setup at step 1, Settings → Line-up rules opens (no redirect to step 1). Enter in the
  // Tournament name in Settings neither navigates nor sends a step; leaving it saves the name.
  {
    const { context, mock, page } = await fresh({ setupStep: 1 })
    await page.goto(base + `/t/${T}/settings/lineup`)
    await page.getByRole('heading', { name: 'Settings · Line-up rules' }).waitFor()
    assert.equal(await page.getByLabel('Starters', { exact: true }).inputValue(), '', 'no preset picked yet: no default')
    assert.equal(new URL(page.url()).pathname, `/t/${T}/settings/lineup`)
    await page.goto(base + `/t/${T}/settings/name`)
    const name = page.getByLabel('Tournament name')
    await name.waitFor()
    await name.fill('Gulmi Gold Cup')
    await name.press('Enter')
    await name.press('Tab')
    await until(page, () => calls(mock, 'set_tournament_branding').length === 1, 'name not saved')
    assert.equal(new URL(page.url()).pathname, `/t/${T}/settings/name`, 'Enter navigated')
    assert.equal(calls(mock, 'set_setup_step').length, 0, 'Enter sent a step')
    assert.equal(calls(mock, 'set_tournament_branding')[0].name, 'Gulmi Gold Cup')
    await page.goto(base + `/t/${T}/settings/unknown`)
    await page.waitForURL((u) => u.pathname === `/t/${T}/settings`)
    await context.close()
  }

  // --- Pending change: offline edits in Settings sections; the Save status shows once, on the section page and inside the
  // App bar of the Settings list and of the home. The home opens offline from its last read, with the queued name.
  {
    const { context, mock, page } = await fresh()
    await page.goto(base + `/t/${T}`)
    await page.getByRole('tab', { name: 'Matches' }).waitFor()
    await button(page, 'Open settings').click()
    await button(page, 'Change description and rules').click()
    await page.getByLabel('Rules', { exact: true }).waitFor()
    await context.setOffline(true)
    mock.down = true
    await page.getByLabel('Rules', { exact: true }).fill('Fair play.')
    await page.getByLabel('Rules', { exact: true }).press('Tab')
    const waiting = (n) => `Offline · ${n} ${n === 1 ? 'change' : 'changes'} waiting to send. They'll send when the signal is back.`
    await page.locator('.save-bar').getByText(waiting(1), { exact: true }).waitFor()
    assert.equal(await page.locator('.save-bar').count(), 1, 'Save status not once on a section')
    await button(page, 'Back to settings').click()
    await page.locator('header.home-bar .save-bar').getByText(waiting(1), { exact: true }).waitFor()
    assert.equal(await page.locator('.save-bar').count(), 1, 'Save status twice on Settings')
    await button(page, 'Change name and logo').click()
    await page.getByLabel('Tournament name').fill('Gulmi Offline Cup')
    await page.getByLabel('Tournament name').press('Tab')
    await button(page, 'Back to settings').click()
    await button(page, 'Back to tournament home').click()
    await page.locator('header.home-bar .save-bar').getByText(waiting(2), { exact: true }).waitFor()
    assert.equal(await page.locator('.save-bar').count(), 1, 'Save status twice on home')
    await page.locator('header.home-bar').getByRole('heading', { name: 'Gulmi Offline Cup' }).waitFor()
    await tab(page, 'Matches').waitFor()
    mock.down = false
    await context.setOffline(false)
    await until(page, () => calls(mock, 'set_season_rules').length > 0, 'rules not sent')
    await context.close()
  }

  // --- Unknown id: not a UUID or not on the server; offline first load says why and offers to try again.
  {
    const { context, mock, page } = await fresh()
    for (const p of ['/t/not-a-uuid', '/t/22222222-0000-4000-8000-000000000007', '/t/not-a-uuid/settings', '/t/22222222-0000-4000-8000-000000000007/settings',
      '/t/22222222-0000-4000-8000-000000000007/settings/dates']) {
      await page.goto(base + p)
      await page.getByText("This tournament isn't available.", { exact: true }).waitFor()
    }
    await page.goto(base + '/')
    await page.getByRole('heading', { name: 'My tournaments' }).waitFor()
    await context.setOffline(true)
    mock.down = true
    await page.evaluate((t) => history.pushState({}, '', `/t/${t}`), T)
    await page.evaluate(() => dispatchEvent(new PopStateEvent('popstate')))
    await page.getByText("Can't reach the server. Check your signal and try again.", { exact: true }).waitFor({ timeout: 15000 })
    mock.down = false
    await context.setOffline(false)
    await button(page, 'Try loading again').click()
    await page.getByRole('tab', { name: 'Matches' }).waitFor()
    await context.close()
  }

  // --- New Season (Story 6.1): switcher lists Seasons newest first; Cancel sends nothing; confirm sends exactly one new_season and
  // opens the wizard at Dates, empty; a past Season opens read-only; Settings -> Seasons lists the same order.
  {
    const { context, page, mock } = await fresh()
    const t = mock.rows[0]
    Object.assign(t.season[0], { status: 'finished', setup_step: 7, format_preset: 'futsal', description: 'Last year', starts_on: '2026-01-01', ends_on: '2026-02-01', registration_deadline: '2026-01-01' })
    await page.goto(base + `/t/${T}`)
    const bar = page.locator('header.home-bar')
    await bar.locator('summary').click()
    await button(page, 'Start new season').click()
    await page.getByRole('heading', { name: 'Copy branding, rules, Format and Structure from Season 1?' }).waitFor()
    await button(page, 'Cancel').click()
    assert.equal(calls(mock, 'new_season').length, 0, 'Cancel sent new_season')
    // A server error keeps the ids: the retry sends the same command and Season ids.
    mock.failNext = true
    await button(page, 'Start new season').click()
    await button(page, 'Copy and continue').click()
    await until(page, async () => calls(mock, 'new_season').length === 1, 'first new_season')
    await page.getByText('Something went wrong. Try again.').waitFor()
    mock.delay = 800
    await button(page, 'Start new season').click()
    await button(page, 'Copy and continue').click()
    await page.getByText('Starting Season 2…', { exact: true }).waitFor()
    assert.ok(await button(page, 'Start new season').isDisabled(), 'Start new season enabled while busy')
    await page.waitForURL((u) => u.pathname === `/t/${T}/setup/3`)
    const [c1, c2] = calls(mock, 'new_season')
    assert.equal(calls(mock, 'new_season').length, 2, 'new_season not sent once per try')
    assert.deepEqual([c2.command_id, c2.season_id], [c1.command_id, c1.season_id], 'retry used new ids')
    await page.getByRole('heading', { name: 'Step 3 of 7 · Dates' }).waitFor()
    assert.equal(await page.getByLabel('Season starts').inputValue(), '', 'dates copied')
    assert.equal(t.season[0].version, 1, 'source Season changed')
    await page.goto(base + `/t/${T}/settings/rules?season=${T3}`)
    await page.getByText("This tournament isn't available.", { exact: true }).waitFor()
    await page.goto(base + `/t/${T}/settings/seasons`)
    await page.getByRole('heading', { name: 'Seasons', exact: true }).waitFor()
    assert.deepEqual(await page.locator('.home-list h2').allTextContents(), ['Season 2 · Setup · current', 'Season 1 · Finished'])
    await button(page, 'Open Season 1 settings').click()
    await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
    assert.equal(await button(page, 'Manage Scorers').count(), 0, 'Tournament-level rows shown for a past Season')
    await button(page, 'Change description and rules').click()
    await page.getByText('Season 1 · Finished · read-only', { exact: true }).waitFor()
    assert.ok((await page.locator('fieldset.wizard-fields').evaluateAll((f) => f.every((x) => x.disabled))), 'past Season editable')
    assert.equal(await page.getByLabel('Description').inputValue(), 'Last year')
    await button(page, 'Back to settings').click()
    await page.waitForURL((u) => u.search.includes('season='))
    await context.close()
  }

  // --- Past Seasons open read-only (Story 6.4b): Season 1 (finished) beside Season 2 (registration); ?season= shows Season 1's data and
  // keeps the param on every link; no command is sent; unknown id is unavailable; the latest id is the plain view; offline after one visit.
  {
    const { context, page, mock } = await fresh()
    const S1 = `${T.slice(0, -1)}9`
    const S2 = '22222222-0000-4000-8000-0000000000a2'
    const MA = '33333333-0000-4000-8000-00000000000a'
    const TA = '44444444-0000-4000-8000-00000000000a'
    const TB = '44444444-0000-4000-8000-00000000000b'
    const t = mock.rows[0]
    Object.assign(t.season[0], { status: 'finished', setup_step: 7, format_preset: 'futsal', description: 'Last year' })
    t.season.push({ ...t.season[0], id: S2, number: 2, status: 'registration', description: 'This year', version: 1 })
    const team = (id, name, code, sid) => ({ id, name, code, kit_colour: '#ff0000', status: 'approved', returning_from: null, registration_link: [], season_id: sid })
    mock.read = {
      '/rest/v1/team': (sid) => (sid === `eq.${S1}` ? [team(TA, 'Old Reds', 'ORD', S1), team(TB, 'Old Blues', 'OBL', S1)] : [team('44444444-0000-4000-8000-00000000000c', 'New Greens', 'NGR', S2)]),
      // An old link without ?season= looks the Match's own Season up by id.
      '/rest/v1/match': (sid, q) => q.get('id') === `eq.${MA}` ? { season_id: S1 } : (sid === `eq.${S1}` ? [{ id: MA, stage: 'league', round: 'Round 1', label: null, ord: 1, home_team_id: TA, away_team_id: TB, home_src: null, away_src: null,
        kick_off: '2026-01-10T10:00:00Z', version: 1, status: 'finished', hg: 2, ag: 1, home_pens: null, away_pens: null }] : []),
    }
    // An old link without ?season= (newer Season exists) opens the Match and its pack in their own Season.
    await page.goto(base + `/t/${T}/m/${MA}`)
    await page.waitForURL((u) => u.pathname === `/t/${T}/m/${MA}` && u.search === `?season=${S1}`)
    await page.goto(base + `/t/${T}/m/${MA}/pack`)
    await page.waitForURL((u) => u.pathname.endsWith('/pack') && u.search === `?season=${S1}`)
    await page.goto(base + `/t/${T}?season=${S1}`)
    const bar = page.locator('header.home-bar')
    await bar.locator('summary').filter({ hasText: 'Season 1 · Finished · read-only' }).waitFor()
    await page.locator('.match-card').first().waitFor()
    assert.equal(await page.getByText('New Greens').count(), 0, "Season 2's Team shown in Season 1")
    for (const name of ['Start the Season', 'Arrange fixtures', 'Suggest fixtures', 'Score this match', 'Add Team']) assert.equal(await page.getByRole('button', { name: new RegExp(name) }).count(), 0, `${name} shown in a past Season`)
    await bar.locator('summary').click()
    await button(page, 'Open Season 2').waitFor()
    assert.equal(await button(page, 'Open Season 1').count(), 0, 'Open offered for the Season being viewed')
    // Match card and detail keep the param; no kick-off form or Result editing.
    await page.locator('.match-card').first().click()
    await page.waitForURL((u) => u.pathname === `/t/${T}/m/${MA}` && u.search === `?season=${S1}`)
    await page.getByRole('link', { name: 'Open the post-match pack' }).waitFor()
    assert.ok((await page.getByRole('link', { name: 'Open the post-match pack' }).getAttribute('href')).endsWith(`/pack?season=${S1}`))
    assert.equal(await page.getByRole('button', { name: /kick|result|score/i }).count(), 0, 'edit controls on a past Match')
    await page.getByRole('link', { name: 'Open the post-match pack' }).click()
    await page.waitForURL((u) => u.pathname.endsWith('/pack') && u.search === `?season=${S1}`)
    await button(page, 'Back to the Match').click()
    await page.waitForURL((u) => u.pathname === `/t/${T}/m/${MA}` && u.search === `?season=${S1}`)
    await button(page, 'Back to the Matches').click()
    await page.waitForURL((u) => u.pathname === `/t/${T}` && u.search === `?season=${S1}`)
    // Teams: open and back keep the param.
    await tab(page, 'Teams').click()
    assert.equal(await page.getByRole('button', { name: /Share link/ }).count(), 0, 'Share link shown in a past Season')
    await button(page, 'Open Old Blues').click()
    await page.waitForURL((u) => u.pathname === `/t/${T}/teams/${TB}` && u.search === `?season=${S1}`)
    assert.equal(await page.getByRole('button', { name: /link/i }).count(), 0, 'link controls on a past Team')
    await button(page, 'Open settings').click()
    await page.waitForURL((u) => u.pathname === `/t/${T}/settings` && u.search === `?season=${S1}`)
    // Back to the current Season: plain URL, Season 2 as before.
    await page.goto(base + `/t/${T}?season=${S1}`)
    await bar.locator('summary').click()
    await button(page, 'Open Season 2').click()
    await page.waitForURL((u) => u.pathname === `/t/${T}` && u.search === '')
    await bar.locator('summary').filter({ hasText: /^Season 2 · Registration ▾$/ }).waitFor()
    // Latest id behaves as no param; unknown or foreign id is unavailable.
    await page.goto(base + `/t/${T}?season=${S2}`)
    await bar.locator('summary').filter({ hasText: /^Season 2 · Registration ▾$/ }).waitFor()
    await page.goto(base + `/t/${T}?season=garbage`)
    await page.getByText("This tournament isn't available.", { exact: true }).waitFor()
    await page.goto(base + `/t/${T}?season=55555555-0000-4000-8000-000000000001`)
    await page.getByText("This tournament isn't available.", { exact: true }).waitFor()
    // Offline after one visit in this page load (client-side navigation keeps the cache).
    await page.goto(base + `/t/${T}?season=${S1}`)
    await bar.locator('summary').filter({ hasText: 'read-only' }).waitFor()
    await button(page, 'Back to My tournaments').click()
    mock.down = true
    await context.setOffline(true)
    await page.goBack()
    await bar.locator('summary').filter({ hasText: 'Season 1 · Finished · read-only' }).waitFor()
    assert.deepEqual(mock.calls.map((c) => c.cmd).filter((c) => !['standings', 'match_sides', 'console_match'].includes(c)), [], 'a command was sent from a past Season')
    await context.close()
  }

  // --- The copied TSL Season 1 (Story 6.6): group Matches with no labels, knockout Matches with labels, null shirt numbers, a Final 4-1 to the champion.
  {
    const { context, page, mock } = await fresh()
    const S1 = `${T.slice(0, -1)}9`
    const S2 = '22222222-0000-4000-8000-0000000000a2'
    const id = (n) => `44444444-0000-4000-8000-0000000000${n}`
    const teams = [[id(11), 'Four Star Warriors', 'FSW'], [id(12), 'Resunga Eight', 'RE8'], [id(13), 'Da Boys', 'DAB'], [id(14), 'PTB Guys', 'PTB']]
    const mk = (n, stage, round, label, h, a, hg, ag) => ({ id: `33333333-0000-4000-8000-0000000000${n}`, stage, round, label, ord: n - 20, home_team_id: id(h), away_team_id: id(a), home_src: null, away_src: null,
      kick_off: null, version: 1, status: 'finished', hg, ag, home_pens: null, away_pens: null })
    const ms = [mk(21, 'group', 'Group A', null, 11, 13, 2, 0), mk(22, 'group', 'Group B', null, 12, 14, 1, 0), mk(23, 'knockout', 'SF', 'SF1', 11, 14, 3, 1),
      mk(24, 'knockout', 'SF', 'SF2', 12, 13, 2, 0), mk(25, 'knockout', 'Final', 'Final', 11, 12, 4, 1)]
    const t = mock.rows[0]
    Object.assign(t.season[0], { status: 'finished', setup_step: 7, format_preset: 'futsal', structure: 'groups_knockout' })
    t.season.push({ ...t.season[0], id: S2, number: 2, status: 'registration', version: 1 })
    const row = (r, _i, grp, pos, p, w, d, l, gf, ga, pts) => ({ grp, pos, team_id: id(r), p, w, d, l, gf, ga, gd: gf - ga, pts, group_done: true, provisional: false, shootout_with: null })
    mock.read = {
      '/rest/v1/team': (sid) => (sid === `eq.${S1}` ? teams.map(([i, name, code]) => ({ id: i, name, code, kit_colour: '#ff0000', status: 'approved', returning_from: null, registration_link: [], season_id: S1 })) : []),
      '/rest/v1/match': (sid) => (sid === `eq.${S1}` ? ms : []),
      '/rest/v1/season': () => [{ fixtures_published_at: '2026-01-01T00:00:00Z' }],
      '/rest/v1/squad_entry': () => [{ team_id: id(11), shirt_number: null, player: { id: id(31), name: 'Dilson Sunar' } }],
      '/rest/v1/rpc/standings': () => [row(11, 0, 1, 1, 1, 1, 0, 0, 2, 0, 3), row(13, 0, 1, 2, 1, 0, 0, 1, 0, 2, 0), row(12, 0, 2, 1, 1, 1, 0, 0, 1, 0, 3), row(14, 0, 2, 2, 1, 0, 0, 1, 0, 1, 0)],
      '/rest/v1/rpc/match_sides': () => ms.map((m) => ({ match_id: m.id, home_team_id: m.home_team_id, away_team_id: m.away_team_id })),
      '/rest/v1/rpc/season_top_scorers': () => [{ player_id: id(31), team_id: id(11), goals: 1 }],
    }
    await page.goto(base + `/t/${T}?season=${S1}`)
    await page.locator('header.home-bar summary').filter({ hasText: 'Season 1 · Finished · read-only' }).waitFor()
    const final = page.locator('.match-card').filter({ hasText: 'Final' })
    await final.waitFor()
    const text = await final.first().innerText()
    assert.ok(/FSW/.test(text) && /RE8/.test(text) && text.includes('4–1'), `Final card: ${text}`)
    assert.equal(await page.locator('.match-card').filter({ hasText: 'Group A' }).first().innerText().then((x) => x.includes('2–0') && !/null|undefined/.test(x)), true, 'group Match card')
    await tab(page, 'Graphics').click()
    await page.locator('.graphics-grid [aria-label="Champions, Gulmi Cup Season 1: Four Star Warriors."]').waitFor()
    assert.equal(await page.getByText(/null|undefined/).count(), 0, 'null shown for a copied Season')
    await context.close()
  }

  // --- Widths: tablet lists in two columns; laptop content at most 960px, centred; no horizontal scroll anywhere.
  {
    const { context, page } = await fresh({ viewport: { width: 800, height: 900 } })
    await page.goto(base + `/t/${T}/settings`)
    await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
    const [a, b] = await page.locator('.home-list > li').evaluateAll((ls) => ls.slice(0, 2).map((l) => l.getBoundingClientRect().toJSON()))
    assert.ok(Math.abs(a.y - b.y) < 1 && b.x > a.x, 'tablet: not two columns')
    await noScroll(page, 800)
    await page.setViewportSize({ width: 390, height: 844 })
    const [c, d] = await page.locator('.home-list > li').evaluateAll((ls) => ls.slice(0, 2).map((l) => l.getBoundingClientRect().toJSON()))
    assert.ok(d.y > c.y, 'phone: not one column')
    await noScroll(page, 390)
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.goto(base + `/t/${T}`)
    await tab(page, 'Matches').waitFor()
    const box = await page.locator('main.home').boundingBox()
    assert.ok(box.width <= 960, `content ${box.width}px wide`)
    assert.ok(Math.abs(box.x - (1280 - box.x - box.width)) <= 1, 'content not centred')
    await noScroll(page, 1280)
    await context.close()
  }
} finally {
  await browser.close()
  await server.close()
}
console.log('ok')
