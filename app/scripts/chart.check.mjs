// FT-19 Teams chart and document check, on a laptop screen: unit asserts of what a Team still needs, the message to its manager and the
// WhatsApp number; then in real Chrome the chart (order, marks, totals, live update), the Team beside it, the fallback to the plain rows,
// the phone's unchanged rows, and the document check (Y, N, never accepted unseen, the return note). Supabase is mocked. `npm run check:chart`.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { build, createServer, preview } from 'vite'

const SUPA = 'https://fake.supabase.co'
Object.assign(process.env, { VITE_SUPABASE_URL: SUPA, VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fake' })

// --- Unit. The Supabase client reads the page's address when it is made.
globalThis.location = new URL('http://localhost/')
{
  const vite = await createServer({ logLevel: 'silent', server: { middlewareMode: true, ws: false }, appType: 'custom' })
  const { needsOf, managerMessage, waNumber, emptyProgress } = await vite.ssrLoadModule('/src/domain/teamProgress.ts')
  const pl = (n, docs) => Array.from({ length: n }, (_, i) => ({ id: `${i}`, name: `P${i + 1}`, shirt: i + 1, document: i < docs, toCheck: false }))
  const full = { ...emptyProgress, logo: true, phone: '9800000001', opened: true, players: pl(5, 5), staff: 0, signed: true }
  assert.deepEqual(needsOf(full, 5, 10), [], 'Staff must stay optional')
  assert.deepEqual(needsOf(emptyProgress, 5, 10), ['Logo', 'Contact', '5 more Players'])
  assert.deepEqual(needsOf(emptyProgress, null, null), ['Logo', 'Contact', '1 more Player'], 'an empty Team can never be sent')
  assert.deepEqual(needsOf({ ...full, players: pl(11, 10), signed: false }, 5, 10), ['1 too many Players', '1 document', 'Sign the rules'])
  assert.equal(managerMessage('A', { ...full, players: pl(6, 1), signed: false }, 5, 10, 'Tuesday', 'https://x/register#t'),
    'A still needs documents for P2, P3, P4 and 2 more Players and your signature on the rules. Registration closes Tuesday. Your form: https://x/register#t')
  assert.equal(managerMessage('A', full, 5, 10, null, null), 'A has everything it needs. Open your form and send it for review. Use your Registration link to open your form.')
  assert.match(managerMessage('A', emptyProgress, 5, 10, null, null), /^A's Registration link hasn't been opened yet\./)
  for (const [from, to] of [['9800000001', '9779800000001'], ['980-000 0001', '9779800000001'], ['+44 7700 900123', '447700900123'], ['00447700900123', '447700900123'],
    ['9779800000001', '9779800000001'], ['07700900123', null], [null, null]]) assert.equal(waNumber(from), to, String(from))
  await vite.close()
}

const ME = '00000000-0000-4000-8000-000000000001'
const T = '22222222-0000-4000-8000-000000000001'
const S = '22222222-0000-4000-8000-000000000009'
const id = (n) => `55555555-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`
const pid = (t, n) => `9${t}111111-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`
const RULES = 'Play fair.'
const outDir = 'node_modules/.chart-dist'
await build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } })
const server = await preview({ logLevel: 'silent', build: { outDir }, preview: { port: 4239 } })
const base = server.resolvedUrls.local[0].replace(/\/$/, '')
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const exp = Math.floor(Date.now() / 1000) + 3600
const session = { access_token: `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: ME, exp, role: 'authenticated', aud: 'authenticated' })}.sig`, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: 'rt',
  user: { id: ME, aud: 'authenticated', role: 'authenticated', email: 'org@example.com', email_confirmed_at: '2026-11-08T00:00:00Z', app_metadata: {}, user_metadata: {}, identities: [{ id: 'i1' }], created_at: '2026-11-08T00:00:00Z' } }
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }
const day = (n) => new Date(Date.now() + n * 86_400_000 + 20_700_000).toISOString().slice(0, 10) // Asia/Kathmandu
const ago = (n) => new Date(Date.now() - n * 86_400_000).toISOString()
const NAMES = ['Bikash Rana', 'Sagar Thapa', 'Nabin Gharti', 'Prem Khatri', 'Dipesh Kunwar', 'Suman Aryal', 'Roshan Pun', 'Anil Bhusal']

/** A Team row as the chart reads it: n Players, the first `docs` with a document. */
const team = (n, name, status, players, docs, o = {}) => ({
  id: id(n), name, code: `T${n}`, kit_colour: '#1e9e3e', logo_path: null, status, returning_from: null, applied_contact: null, contact_phone: '9800000001', contact_email: null, return_note: null,
  registration_link: [{ id: id(n + 50), revoked_at: null }], version: 1, tournament_id: T, registration_grant: [{ created_at: ago(9) }], staff: [], terms_acceptance: [{ terms: RULES, signed_at: ago(2) }],
  squad_entry: Array.from({ length: players }, (_, i) => ({ shirt_number: i + 1, created_at: ago(2), player: { id: pid(n, i), name: NAMES[i],
    eligibility_record: i < docs ? [{ scan_name: 'a.jpg', scan_uploaded_at: ago(2), verified_at: null, created_at: ago(2) }] : [] } })), ...o,
})
const seasonOf = (status = 'registration') => ({ id: S, number: 1, status, setup_step: 7, version: 3, description: '', rules: RULES, photo_consent: 'Photos may be posted.', starts_on: day(9), ends_on: day(20),
  registration_deadline: day(5), starters: 5, max_bench: 3, staff_roles: ['manager'] })
const LOGO = `${T}/x/y.webp`
const all = () => [
  team(1, 'Approved FC', 'approved', 6, 6, { logo_path: LOGO }), team(2, 'Stuck FC', 'invited', 8, 3, { logo_path: LOGO, terms_acceptance: [], contact_email: 'm@example.com' }),
  team(3, 'Silent FC', 'invited', 0, 0, { registration_grant: [], contact_phone: null, terms_acceptance: [] }), team(4, 'Sent FC', 'submitted', 5, 5, { logo_path: LOGO }),
]
const browser = await chromium.launch({ channel: 'chrome' })
const shots = process.env.SHOTS
if (shots) mkdirSync(shots, { recursive: true })

async function fresh({ width = 1440, teams = all(), status = 'registration' } = {}) {
  const season = seasonOf(status)
  const mock = { teams, chartFails: false, scanFails: false, calls: [], answers: {}, reads: [], records: teams.flatMap((t) => t.squad_entry.flatMap((e, i) => (e.player.eligibility_record.length
    ? [{ id: e.player.id.replace(/^9/, 'b'), player_id: e.player.id, document_type: 'citizenship', document_number: `44-02-${i}`, scan_name: 'a.jpg', scan_path: `${T}/${t.id}/${e.player.id}/s.webp`, scan_uploaded_at: ago(2), verified_at: null, version: 3 }] : []))) }
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height: 900 } })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (r) => (shots ? r.continue() : r.abort()))
  const json = (route, data, s = 200) => route.fulfill({ status: s, headers: cors, contentType: 'application/json', body: JSON.stringify(data) })
  const pre = (route) => route.request().method() === 'OPTIONS'
  await context.route(`${SUPA}/auth/v1/**`, (route) => (pre(route) ? route.fulfill({ status: 204, headers: cors }) : json(route, session)))
  await context.route(`${SUPA}/storage/v1/**`, (route) => {
    if (pre(route)) return route.fulfill({ status: 204, headers: cors })
    const path = new URL(route.request().url()).pathname
    if (route.request().method() === 'POST') return json(route, { signedURL: `${path.replace('/storage/v1', '')}?token=t` })
    if (mock.scanFails) return route.fulfill({ status: 404, headers: cors })
    return route.fulfill({ status: 200, headers: cors, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500"><rect width="800" height="500" fill="#ddd"/></svg>' })
  })
  await context.route(`${SUPA}/rest/v1/**`, async (route) => {
    const req = route.request()
    if (pre(route)) return route.fulfill({ status: 204, headers: cors })
    const url = new URL(req.url())
    const path = url.pathname.replace('/rest/v1/', '')
    if (path === 'tournament') return json(route, [{ id: T, name: 'Resunga Open Cup', brand_primary: '#0a1a3f', brand_secondary: '#f58220', logo_path: null, version: 1, season: [season] }])
    if (path === 'team') {
      const chart = url.searchParams.get('select').includes('registration_grant')
      if (chart) mock.reads.push(decodeURIComponent(url.search))
      if (chart && mock.chartFails) return json(route, { message: 'boom' }, 500)
      return json(route, mock.teams.map((t) => ({ ...t, tournament: { name: 'Resunga Open Cup' }, season })))
    }
    if (path === 'squad_entry') {
      const t = mock.teams.find((x) => `eq.${x.id}` === url.searchParams.get('team_id'))
      return json(route, (t?.squad_entry ?? []).map((e) => ({ team_id: t.id, shirt_number: e.shirt_number, positions: [],
        player: { id: e.player.id, name: e.player.name, date_of_birth: '2004-07-27', version: 1, photo_path: null, is_cutout: null, photo_consent: [] } })))
    }
    if (path === 'eligibility_record') return json(route, mock.records)
    if (path === 'rpc/server_now') return json(route, new Date().toISOString())
    if (req.method() === 'GET') return json(route, [])
    const a = JSON.parse(req.postData() ?? '{}')
    const cmd = path.replace('rpc/', '')
    mock.calls.push({ ...a, cmd })
    const given = mock.answers[cmd]?.shift()
    if (given) return (await new Promise((r) => setTimeout(r, 600)), json(route, given))
    if (cmd === 'verify_eligibility') Object.assign(mock.records.find((r) => r.player_id === a.player_id), { verified_at: ago(0), version: 4 })
    if (cmd === 'withdraw_team') mock.teams = mock.teams.map((t) => (t.id === a.team_id ? { ...t, status: 'withdrawn' } : t))
    if (cmd === 'delete_team') mock.teams = mock.teams.filter((t) => t.id !== a.team_id)
    if (cmd === 'return_team') Object.assign(mock.teams.find((t) => t.id === a.team_id), { status: 'returned', return_note: a.note })
    return json(route, { ok: true, code: null, message: 'Done.' })
  })
  await context.addInitScript(([v, link]) => (localStorage.setItem('sb-fake-auth-token', v), localStorage.setItem(link, 'tok')), [JSON.stringify(session), `tsl-link:${id(52)}`])
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  if (process.env.DEBUG) page.on('pageerror', (e) => console.log('PAGE', e.message)).on('console', (m) => m.type() === 'error' && console.log('CONSOLE', m.text()))
  await page.emulateMedia({ colorScheme: 'light' })
  return { context, mock, page }
}
const button = (at, name) => at.getByRole('button', { name, exact: true })
const calls = (mock, name) => mock.calls.filter((c) => c.cmd === name)
const until = async (page, fn, what, ms = 8000) => {
  for (const t = Date.now(); !(await fn()); await page.waitForTimeout(50)) if (Date.now() - t > ms) assert.fail(`timed out: ${what}`)
}
const teamsTab = async (page) => (await page.goto(`${base}/t/${T}`), await page.getByRole('tab', { name: 'Teams' }).click())
const row = (page, name) => page.locator('.team-chart tbody tr', { hasText: name })
const shot = async (page, name) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png` }) }

const cases = {
  async chart() {
    const { context, mock, page } = await fresh()
    await teamsTab(page)
    await page.getByRole('heading', { name: '2 of 4 Teams are in, and 5 days are left' }).waitFor()
    assert.deepEqual(await page.locator('.chart-team').allInnerTexts(), ['Sent FC', 'Stuck FC', 'Silent FC', 'Approved FC'], 'those that need the Organiser are not first')
    // No personal numbers: the document number and date of birth are never asked for.
    const select = new URLSearchParams(mock.reads[0]).get('select')
    assert.ok(!/document_number|date_of_birth/.test(select), select)
    const stuck = row(page, 'Stuck FC')
    assert.deepEqual([await stuck.locator('td').nth(2).locator('i.on').count(), await stuck.locator('td').nth(3).locator('i.on').count(), await stuck.locator('td').nth(3).locator('i.due').count()], [8, 3, 5])
    await stuck.getByText('5 documents, Sign the rules', { exact: true }).waitFor()
    await row(page, 'Silent FC').getByText("Hasn't opened the link", { exact: true }).waitFor()
    assert.equal(await row(page, 'Approved FC').locator('.due, .chart-tick-due').count(), 0, 'an approved Team shows gaps')
    assert.deepEqual((await page.locator('.team-chart tfoot tr > *').allInnerTexts()).slice(0, 7), ['Still missing', '1', '1', '5 Players in 1 Team', '5 documents in 1 Team', '', '2'])
    await shot(page, 'chart')
    // Live: a document added elsewhere fills its mark without a refresh.
    mock.teams[1].squad_entry[3].player.eligibility_record = [{ scan_name: 'b.jpg', scan_uploaded_at: ago(0), verified_at: null, created_at: ago(0) }]
    await until(page, async () => (await stuck.locator('td').nth(3).locator('i.on').count()) === 4, 'the chart did not update itself', 14_000)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'the page scrolls sideways')
    await button(page, 'Review Sent FC').click()
    await page.waitForURL(`**/teams/${id(4)}`)
    await context.close()
  },
  async beside() {
    const { context, mock, page } = await fresh()
    await teamsTab(page)
    await button(page, "Message Stuck FC's manager").click()
    const side = page.getByRole('complementary', { name: 'Stuck FC' })
    assert.equal(await page.evaluate(() => document.activeElement.dataset.team), id(2), 'the focus was lost with the button')
    await side.getByText(/^Stuck FC still needs documents for Prem Khatri, Dipesh Kunwar, Suman Aryal and 2 more Players and your signature on the rules\. Registration closes .* Your form: .*\/register#tok$/).waitFor()
    assert.match(await side.getByRole('link', { name: 'Send in WhatsApp' }).getAttribute('href'), /^https:\/\/wa\.me\/9779800000001\?text=Stuck%20FC/)
    assert.match(await side.getByRole('link', { name: 'Send by email' }).getAttribute('href'), /^mailto:m%40example\.com\?subject=/)
    await button(side, 'Copy message').click()
    await side.getByText('Message copied.').waitFor()
    assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^Stuck FC still needs/)
    await shot(page, 'beside')
    // The arrow keys go down the Teams with the open one following; Escape closes it and gives the focus back.
    await button(page, 'Show Stuck FC').focus()
    await page.keyboard.press('ArrowDown')
    const silent = page.getByRole('complementary', { name: 'Silent FC' })
    await silent.getByText("This device doesn't have the Team's link, so the message can't include it.").waitFor()
    assert.match(await silent.getByRole('link', { name: 'Send in WhatsApp' }).getAttribute('href'), /^https:\/\/wa\.me\/\?text=/)
    await button(silent, 'Copy message').focus()
    await page.keyboard.press('Escape')
    await silent.waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => document.activeElement.dataset.team), id(3), 'focus not given back')
    // Delete team, asked first: Escape closes only the question; a refusal is said in the panel; deleted, the row and the panel go.
    await button(page, 'Show Silent FC').click()
    assert.deepEqual(await silent.getByRole('group', { name: 'Remove this Team' }).getByRole('button').allTextContents(), ['Withdraw team', 'Delete team'])
    await button(silent, 'Delete team').click()
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    assert.equal(await silent.count(), 1, 'Escape closed the panel with the question')
    assert.equal(calls(mock, 'delete_team').length, 0, 'deleted without asking')
    mock.answers.delete_team = [{ ok: false, code: 'season_started', message: 'No.' }]
    await button(silent, 'Delete team').click()
    await button(page, 'Delete Silent FC').click()
    await silent.getByRole('alert').waitFor()
    await page.emulateMedia({ colorScheme: 'dark' })
    await shot(page, 'beside-dark')
    await button(silent, 'Delete team').click()
    await button(page, 'Delete Silent FC').click()
    await page.getByText('Silent FC is deleted.', { exact: true }).waitFor()
    await button(page, 'Show Silent FC').waitFor({ state: 'detached' })
    assert.equal(await silent.count(), 0)
    assert.equal(calls(mock, 'delete_team').at(-1).team_id, id(3))
    await button(page, 'Add a Team').click()
    assert.equal(await page.evaluate(() => document.activeElement.name), 'team-name')
    await context.close()
  },
  async fallback() {
    const a = await fresh()
    a.mock.chartFails = true
    await teamsTab(a.page)
    await button(a.page, 'Open Stuck FC').waitFor()
    assert.equal(await a.page.locator('.team-chart').count(), 0)
    await a.context.close()
    const b = await fresh({ width: 390 })
    await teamsTab(b.page)
    await button(b.page, 'Open Stuck FC').waitFor()
    assert.equal(b.mock.reads.length, 0, 'a phone reads the chart')
    await b.context.close()
    const c = await fresh({ status: 'started' })
    await teamsTab(c.page)
    await button(c.page, 'Show Stuck FC').click()
    await button(c.page, 'Open Team page').waitFor()
    // After the start a Team can only be withdrawn, asked first; then the panel closes and the row says Withdrawn.
    assert.equal(await button(c.page, 'Delete team').count(), 0, 'a Team can be deleted after the start')
    await c.page.getByRole('group', { name: 'Remove this Team' }).getByRole('button', { name: 'Withdraw team', exact: true }).click()
    assert.equal(calls(c.mock, 'withdraw_team').length, 0, 'withdrawn without asking')
    await button(c.page, 'Withdraw Stuck FC').click()
    await c.page.getByText(/^Stuck FC is withdrawn/).waitFor()
    await c.page.getByRole('complementary', { name: 'Stuck FC' }).waitFor({ state: 'detached' })
    await c.page.getByRole('row', { name: /Stuck FC/ }).getByText('Withdrawn', { exact: true }).waitFor()
    assert.deepEqual(Object.keys(calls(c.mock, 'withdraw_team')[0]).filter((k) => k !== 'command_id' && k !== 'cmd'), ['team_id'])
    assert.equal(await c.page.locator('.team-chart .due, .chart-tick-due, .team-chart tfoot').count(), 0, 'gaps still chased after the start')
    await c.context.close()
  },
  async unseen() {
    // A manager's document whose photo is missing is not offered for checking; one on a Team sent from paper is.
    const teams = all()
    const { context, mock, page } = await fresh({ teams })
    for (const r of mock.records) Object.assign(r, { scan_path: null, scan_name: null })
    await page.goto(`${base}/t/${T}/teams/${id(2)}`)
    await page.getByText('Players · 8', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: /^Check \d+ document/ }).count(), 0, 'a document without its photo can be accepted')
    await page.goto(`${base}/t/${T}/teams/${id(4)}`)
    await button(page, 'Check 5 documents').click()
    await page.getByText(/^No scan: this document was entered from paper/).waitFor()
    // An EMIS number without a scan is looked up by hand, and refused in words about the number.
    for (const r of mock.records) r.document_type = 'emis'
    await page.reload()
    await button(page, 'Check 5 documents').click()
    await page.getByText(/^No scan needed: look up this EMIS number/).waitFor()
    await button(page, 'Ask for a corrected number').click()
    await button(page, "The EMIS number wasn't found").click()
    await page.getByText('1 to send again').waitFor()
    await context.close()
  },
  async documents() {
    const { context, mock, page } = await fresh()
    await page.goto(`${base}/t/${T}/teams/${id(4)}`)
    await button(page, 'Check 5 documents').click()
    const d = page.getByRole('dialog', { name: 'Sent FC: check the documents' })
    await until(page, () => d.locator('.doc-page img').evaluate((i) => i.complete && i.naturalWidth > 0), 'scan not shown')
    await d.getByText('44-02-0', { exact: true }).waitFor()
    await shot(page, 'documents')
    await page.keyboard.press('y')
    await until(page, () => calls(mock, 'verify_eligibility').length === 1, 'Y did not accept')
    assert.deepEqual([calls(mock, 'verify_eligibility')[0].player_id, calls(mock, 'verify_eligibility')[0].expected_version], [pid(4, 0), 3])
    await d.getByText('4 left', { exact: true }).waitFor()
    await d.getByText('44-02-1', { exact: true }).waitFor()
    // A scan that can't be shown is never accepted, by key or button.
    mock.scanFails = true
    await d.getByRole('button', { name: /Nabin Gharti/ }).click()
    await button(d, 'Load the document again').waitFor()
    await page.keyboard.press('y')
    await page.waitForTimeout(300)
    assert.equal(calls(mock, 'verify_eligibility').length, 1, 'accepted unseen')
    mock.scanFails = false
    await button(d, 'Load the document again').click()
    await until(page, () => d.locator('.doc-page img').evaluate((i) => i.complete && i.naturalWidth > 0), 'scan not loaded again')
    await until(page, async () => await button(d, 'It matches, show the next one').isEnabled(), 'still blocked')
    // Escape backs out of the reasons only; closing the sheet keeps a reason; a mistaken one is taken back.
    await page.keyboard.press('n')
    await button(d, 'The photo is blurred').waitFor()
    await page.keyboard.press('Escape')
    await button(d, 'It matches, show the next one').waitFor()
    await page.keyboard.press('n')
    await button(d, 'Part of it is cut off').click()
    await button(d, 'Close the document check').click()
    await button(page, 'Check 4 documents').click()
    await d.getByText('1 to send again', { exact: true }).waitFor()
    await button(d, 'Check Nabin Gharti again').click()
    await until(page, async () => await button(d, 'It matches, show the next one').isEnabled(), 'not shown again')
    // Changed by the manager meanwhile: said here, not accepted, and no second sheet offers to send it unseen.
    mock.answers.verify_eligibility = [{ ok: false, code: 'version_conflict', message: 'Changed.', conflict: { table: 'eligibility_record', row_id: 'x', current_version: 9, current: {}, changed_by: null, changed_at: ago(0) } }]
    await page.keyboard.press('y')
    await d.getByText('This document changed while you were checking it. Look at it again.', { exact: true }).waitFor()
    await d.getByText('4 left', { exact: true }).waitFor()
    mock.calls.splice(mock.calls.findLastIndex((c) => c.cmd === 'verify_eligibility'), 1)
    // Keys wait until the changed document has been read again.
    await until(page, () => button(d, 'It matches, show the next one').isEnabled(), 'not read again')
    await page.keyboard.press('n')
    await button(d, 'The photo is blurred').click()
    for (let n = 2; n <= 4; n++) {
      await until(page, async () => await button(d, 'It matches, show the next one').isEnabled() && await d.locator('.doc-page img').count() === 1, 'next not ready')
      await button(d, 'It matches, show the next one').click()
      await until(page, () => calls(mock, 'verify_eligibility').length === n, `document ${n} not accepted`)
    }
    await d.getByText('3 of 4 documents accepted.', { exact: true }).waitFor()
    assert.equal(await d.getByLabel('Note for the Team manager').inputValue(), 'Please send these documents again. The photo is blurred: Nabin Gharti.')
    // A refused return keeps the note and says why.
    mock.answers.return_team = [{ ok: false, code: 'not_authorized', message: 'No.' }]
    await button(d, 'Send note and return team').click()
    await d.locator('.ui-error, [role="alert"]').first().waitFor()
    assert.match(await d.getByLabel('Note for the Team manager').inputValue(), /blurred: Nabin Gharti/)
    mock.calls.splice(mock.calls.findIndex((c) => c.cmd === 'return_team'), 1)
    await button(d, 'Send note and return team').click()
    await until(page, () => calls(mock, 'return_team').length === 1, 'not returned')
    assert.equal(calls(mock, 'return_team')[0].team_id, id(4))
    await d.waitFor({ state: 'hidden' })
    await page.locator('.team-page').getByText('Returned', { exact: true }).first().waitFor()
    await context.close()
  },
}
try {
  const only = process.argv[2]
  const ran = await Promise.allSettled(Object.entries(cases).filter(([k]) => !only || k === only).map(([k, f]) => f().catch((e) => { throw new Error(`${k}: ${e.message}`) })))
  const bad = ran.filter((r) => r.status === 'rejected').map((r) => r.reason.message)
  assert.equal(bad.length, 0, bad.join('\n---\n'))
} finally {
  await browser.close()
  await server.close()
}
console.log('ok')
