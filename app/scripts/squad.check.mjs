// Story 2.3 Players and Staff check: on /register#<token> a Team manager adds, edits and removes Players (shirt number,
// date of birth in BS and AD, Photo consent with a parent or guardian's name for a minor) and Staff (only the roles the
// Line-up rules allow), sees Line-up rule refusals in words, sends the Team for review, works offline, and reads the
// Squad as text once closed. Every UI row of the spec's I/O matrix, in real Chrome with Supabase and Turnstile mocked by
// route interception. `npm run check:squad`. Needs Google Chrome.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'
import { formatDay } from '../src/domain/format.ts'

const SUPA = 'https://fake.supabase.co'
const ANON = '00000000-0000-4000-8000-0000000000a1'
const TEAM = '55555555-0000-4000-8000-000000000001'
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcde'
const OPEN_DAY = '2033-11-03'
const outDir = 'node_modules/.squad-dist'
Object.assign(process.env, { VITE_SUPABASE_URL: SUPA, VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fake', VITE_TURNSTILE_SITE_KEY: '1x00000000000000000000AA' })
await build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } })
const server = await preview({ logLevel: 'silent', build: { outDir }, preview: { port: 4189 } })
const base = server.resolvedUrls.local[0].replace(/\/$/, '')

// Kathmandu's today, the last day of being 17 (a minor) and the 18th birthday (an adult).
const [y, m, d] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kathmandu' }).format(new Date()).split('-').map(Number)
const iso = (t) => new Date(t).toISOString().slice(0, 10)
// On 29 Feb the 18th birthday falls on 1 Mar of a common year, as the server counts it.
const ADULT = m === 2 && d === 29 ? `${y - 18}-03-01` : iso(Date.UTC(y - 18, m - 1, d))
const MINOR = iso(Date.parse(ADULT) + 86_400_000)
const KID = '2012-05-01'

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
function session(id) {
  const exp = Math.floor(Date.now() / 1000) + 3600
  const jwt = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: id, exp, role: 'authenticated', aud: 'authenticated', is_anonymous: true })}.sig`
  const user = { id, aud: 'authenticated', role: 'authenticated', email: '', is_anonymous: true, app_metadata: {}, user_metadata: {},
    identities: [], created_at: '2026-11-08T00:00:00Z' }
  return { access_token: jwt, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: `rt-${id}`, user }
}

const browser = await chromium.launch({ channel: 'chrome' })
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }
const player = (id, name, shirt, dob, consent = false, givenBy = null) => ({ id, name, shirt, dob, consent, givenBy, version: 1 })

/**
 * A context with the Team manager's grant. mock.players / mock.staff: the Squad on the server; mock.rules: the Line-up
 * rules; mock.down: Supabase unreachable; mock.calls: every command body with cmd; mock.answers[cmd]: answers to give first.
 */
async function fresh({ deadline = OPEN_DAY, players = [], staff = [], roles = ['manager', 'coach'] } = {}) {
  const mock = {
    team: { id: TEAM, name: 'Friends Sporting Wing', code: 'FSW', kit_colour: null, status: 'invited', version: 1, logo_path: 'x/logo.webp', contact_phone: '9800000001', contact_email: null },
    form: { tournament_name: 'Gulmi Cup', season_number: 1, season_status: 'registration', registration_deadline: deadline },
    rules: { consent_statement: "Photos can be used on the Gulmi Cup's posts and stream.", starters: 2, max_bench: 1, staff_roles: roles },
    players, staff, terms: '', uploads: [], down: false, calls: [], answers: {}, candidates: [], history: [], historyFails: 0,
  }
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } })
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort())
  await context.route('https://challenges.cloudflare.com/**', (r) => r.fulfill({
    contentType: 'text/javascript', body: `window.turnstile = { render(el, o) { setTimeout(() => o.callback('tok')); return 'w' }, remove() {} }`,
  }))
  const json = (route, data, status = 200) => route.fulfill({ status, headers: cors, contentType: 'application/json', body: JSON.stringify(data) })
  await context.route(`${SUPA}/auth/v1/**`, (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    if (mock.down) return route.abort('internetdisconnected')
    return json(route, session(ANON))
  })
  await context.route(`${SUPA}/storage/v1/**`, (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    const path = decodeURIComponent(new URL(req.url()).pathname.replace('/storage/v1/object/', ''))
    if (req.method() === 'GET') return route.abort() // the Team's logo (FT-17)
    mock.uploads.push({ path, type: req.headers()['content-type'], bytes: req.postDataBuffer() })
    return json(route, { Key: path, Id: crypto.randomUUID() })
  })
  const ok = (extra = {}) => ({ ok: true, code: null, message: 'Done.', ...extra })
  const no = (code, message = 'No.') => ({ ok: false, code, message })
  await context.route(`${SUPA}/rest/v1/**`, (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    if (mock.down) return route.abort('internetdisconnected')
    const path = new URL(req.url()).pathname
    if (path === '/rest/v1/rpc/server_now') return json(route, new Date().toISOString())
    if (path === '/rest/v1/team') return json(route, [mock.team])
    if (path === '/rest/v1/rpc/registration_form') return json(route, [mock.form])
    if (path === '/rest/v1/rpc/registration_rules') return json(route, [mock.rules])
    if (path === '/rest/v1/rpc/registration_terms') return json(route, mock.terms ? [{ rules: mock.terms }] : [])
    if (path === '/rest/v1/squad_entry') {
      return json(route, mock.players.map((p) => ({ team_id: TEAM, shirt_number: p.shirt, positions: p.positions ?? [], player: { id: p.id, name: p.name, date_of_birth: p.dob, version: p.version,
        photo_consent: [{ consent_given: p.consent, given_by: p.givenBy, name_public: !!p.namePublic, name_given_by: p.nameGivenBy ?? null }] } })))
    }
    if (path === '/rest/v1/staff') return json(route, mock.staff.map((x) => ({ ...x, team_id: TEAM })))
    if (path === '/rest/v1/rpc/registration_eligibility') return json(route, [])
    if (path === '/rest/v1/rpc/player_history') {
      mock.calls.push({ ...JSON.parse(req.postData() ?? '{}'), cmd: 'player_history' })
      return mock.historyFails-- > 0 ? json(route, { message: 'boom' }, 500) : json(route, mock.history)
    }
    if (path === '/rest/v1/rpc/same_person_candidates') return (mock.calls.push({ ...JSON.parse(req.postData() ?? '{}'), cmd: 'same_person_candidates' }), json(route, mock.candidates))
    const a = JSON.parse(req.postData() ?? '{}')
    const cmd = path.replace('/rest/v1/rpc/', '')
    mock.calls.push({ ...a, cmd })
    const given = mock.answers[cmd]?.shift()
    if (given) return json(route, given)
    const max = mock.rules.starters + mock.rules.max_bench
    const p = mock.players.find((x) => x.id === a.player_id)
    const s = mock.staff.find((x) => x.id === a.staff_id)
    if (cmd === 'redeem_registration_link') return json(route, ok({ team_id: TEAM }))
    if (cmd === 'add_player') {
      if (mock.players.length + 1 > max) {
        return json(route, no('lineup_violation', `Squad can have at most ${max} Players. You have ${mock.players.length + 1}.`))
      }
      mock.players.push(player(a.player_id, a.name, a.shirt_number, a.date_of_birth, a.consent, a.consent ? a.given_by : null))
      return json(route, ok())
    }
    if (cmd === 'set_positions') {
      if (!p) return json(route, no('player_missing'))
      p.positions = a.positions
      return json(route, ok())
    }
    if (cmd === 'edit_player') {
      if (!p) return json(route, no('player_missing'))
      if (a.shirt_number != null && mock.players.some((x) => x !== p && x.shirt === a.shirt_number)) return json(route, no('shirt_taken'))
      Object.assign(p, Object.fromEntries(Object.entries({ name: a.name, shirt: a.shirt_number, dob: a.date_of_birth, consent: a.consent, givenBy: a.given_by })
        .filter(([, v]) => v != null)))
      if (!p.consent) p.givenBy = null
      p.version += 1
      return json(route, ok({ version: p.version }))
    }
    if (cmd === 'set_name_public') {
      if (!p) return json(route, no('player_missing'))
      p.nameGivenBy = a.name_public ? a.given_by : null
      p.namePublic = a.name_public
      return json(route, ok())
    }
    if (cmd === 'remove_player') {
      mock.players = mock.players.filter((x) => x.id !== a.player_id)
      return json(route, ok())
    }
    if (cmd === 'add_staff') {
      if (!mock.rules.staff_roles.includes(a.role)) return json(route, no('lineup_violation', `${a.role} isn't an allowed Staff role.`))
      mock.staff.push({ id: a.staff_id, name: a.name, role: a.role, version: 1 })
      return json(route, ok())
    }
    if (cmd === 'edit_staff') {
      Object.assign(s, Object.fromEntries(Object.entries({ name: a.name, role: a.role }).filter(([, v]) => v != null)))
      s.version += 1
      return json(route, ok({ version: s.version }))
    }
    if (cmd === 'remove_staff') {
      mock.staff = mock.staff.filter((x) => x.id !== a.staff_id)
      return json(route, ok())
    }
    if (cmd === 'submit_team') {
      if (mock.players.length < mock.rules.starters) {
        return json(route, no('lineup_violation', `Squad needs at least ${mock.rules.starters} Players. You have ${mock.players.length}.`))
      }
      mock.team.status = 'submitted'
      return json(route, ok())
    }
    return json(route, ok())
  })
  const page = await context.newPage()
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto(`${base}/register#${TOKEN}`)
  await page.getByText(deadline === OPEN_DAY ? `Open until ${formatDay(OPEN_DAY)}.` : 'To change anything now, ask the organiser.', { exact: true }).waitFor()
  return { context, mock, page }
}

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const text = (scope, t) => scope.getByText(t, { exact: true })
const calls = (mock, name) => mock.calls.filter((c) => c.cmd === name)
const until = async (page, fn, what, ms = 8000) => {
  for (const t = Date.now(); !(await fn()); await page.waitForTimeout(50)) if (Date.now() - t > ms) assert.fail(`timed out: ${what}`)
}
// FT-11: the add form lives in the "Add a player" sheet, which stays open between Players; the page behind it is inert.
const addForm = (page) => page.locator('form.squad-add').filter({ has: page.locator('input[name="player-name"]') })
const openAdd = async (page) => {
  if (!(await page.locator('dialog[open] input[name="player-name"]').count())) await page.getByRole('button', { name: 'Add a player', exact: true }).click()
  await addForm(page).getByLabel("Player's name", { exact: true }).waitFor()
}
const closeAdd = async (page) => {
  if (await page.locator('dialog[open] input[name="player-name"]').count()) await page.getByRole('button', { name: 'Finish adding players', exact: true }).click()
}
const scanImage = async (page) => Buffer.from(await page.evaluate(() => {
  const c = document.createElement('canvas')
  c.width = 400
  c.height = 300
  c.getContext('2d').fillRect(0, 0, 400, 300)
  return c.toDataURL('image/png').split(',')[1]
}), 'base64')
/** The document: type, number and (unless told not to) a scan, then waits for the scan to be read. */
const addDoc = async (page, f, { scan = true } = {}) => {
  await f.getByLabel('Document type').selectOption('emis')
  await fill(f, 'Document number', '430010249')
  if (scan) {
    await f.locator('input[type=file]').setInputFiles({ name: 'emis.png', mimeType: 'image/png', buffer: await scanImage(page) })
    await f.getByText('emis.png', { exact: true }).waitFor()
  }
}
const staffForm = (page) => page.locator('form.squad-add', { hasText: 'Add staff' })
const card = (page, name) => page.locator('.squad-card', { hasText: name })
const fill = async (scope, label, value) => {
  await scope.getByLabel(label, { exact: true }).fill(value)
  await scope.getByLabel(label, { exact: true }).blur()
}
const outbox = (page) => page.evaluate(() => new Promise((res) => {
  const r = indexedDB.open('tsl-outbox')
  r.onsuccess = () => {
    const q = r.result.transaction('entries').objectStore('entries').getAll()
    q.onsuccess = () => res(q.result.map((e) => ({ name: e.name, state: e.state })))
  }
}))
const noScroll = async (page) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, 'horizontal scroll')

// FT-11: a Player's or Staff card opens as a pop-up; any card already open is closed first.
const closeCards = async (page) => { for (const x of await page.locator('dialog[open][data-stackable] .ui-sheet-close').all()) await x.click() }
const openCard = async (c) => (await closeCards(c.page()), await c.locator('.squad-open').click())

try {
  // --- Add player: form checks in words first; then one add_player with every field, listed, Save status visible.
  {
    const { context, mock, page } = await fresh()
    await text(page, 'Players · 0').waitFor()
    await text(page, 'From 2 to 3 Players: 2 starters and up to 1 on the bench.').waitFor()
    await openAdd(page)
    const f = addForm(page)
    await button(f, 'Add this Player').click()
    await text(f, "Add the Player's name.").waitFor()
    await text(f, 'Add a shirt number from 1 to 99.').waitFor()
    await text(f, 'Add the date of birth.').waitFor()
    assert.equal(calls(mock, 'add_player').length, 0)
    await fill(f, "Player's name", 'Sita KC')
    await fill(f, 'Shirt number', '7')
    await fill(f, 'Date of birth', ADULT)
    await text(f, formatDay(ADULT)).waitFor() // BS and AD under the field
    await text(f, "Photos can be used on the Gulmi Cup's posts and stream.").waitFor()
    await f.getByLabel('Photo consent given').check()
    // Exactly 18 today: an adult names whoever gives consent.
    await button(f, 'Add this Player').click()
    await text(f, 'Add the name of the person giving consent.').waitFor()
    assert.equal(calls(mock, 'add_player').length, 0)
    await fill(f, 'Name of the person giving consent', 'Sita KC')
    // Only the document's number is required (0086): the type starts as EMIS number, with the others offered; the scan is optional.
    await button(f, 'Add this Player').click()
    await text(f, 'Add the document number.').waitFor()
    assert.equal(calls(mock, 'add_player').length, 0)
    const type = f.getByLabel('Document type')
    assert.equal(await type.inputValue(), 'emis')
    assert.deepEqual(await type.locator('option').allTextContents(), ['EMIS number', 'Birth certificate', 'Citizenship', 'Passport'])
    await text(f, 'Document scan (optional)').waitFor()
    await type.selectOption('citizenship')
    await fill(f, 'Document number', '430010249')
    await button(f, 'Add this Player').click()
    await until(page, async () => calls(mock, 'add_player').length === 1, 'add_player not sent')
    const [a] = calls(mock, 'add_player')
    assert.deepEqual([a.team_id, a.name, a.shirt_number, a.date_of_birth, a.consent, a.given_by], [TEAM, 'Sita KC', 7, ADULT, true, 'Sita KC'])
    assert.match(a.player_id, /^[0-9a-f-]{36}$/)
    await text(page, 'Sita KC added.').waitFor()
    const [d] = calls(mock, 'add_eligibility')
    assert.deepEqual([d.document_type, d.document_number, d.scan_path], ['citizenship', '430010249', undefined])
    assert.equal(await f.locator('[aria-invalid="true"], .ui-error').count(), 0, 'the emptied sheet shows errors after an add')
    await card(page, 'Sita KC').getByText('photo consent: Sita KC').waitFor()
    await text(page, 'Players · 1').waitFor()
    assert.equal(await page.locator('.save-bar').count(), 1, 'no Save status')
    assert.equal(await f.getByLabel("Player's name", { exact: true }).inputValue(), '', 'form not emptied')
    // Shirt numbers are unique in the Team, said before sending.
    await fill(f, 'Shirt number', '7')
    await text(f, 'Shirt number 7 is already used by Sita KC. Choose another number.').waitFor()

    // Minor (the day before the 18th birthday): the name field asks for a parent or guardian; nothing sent without it.
    await fill(f, "Player's name", 'Bisho Basnet')
    await fill(f, 'Shirt number', '9')
    await fill(f, 'Date of birth', MINOR)
    await f.getByLabel('Photo consent given').check()
    await button(f, 'Add this Player').click()
    await text(f, "Add the parent or guardian's name.").waitFor()
    assert.equal(calls(mock, 'add_player').length, 1)
    await fill(f, "Parent or guardian's name", 'Mina Basnet')
    await addDoc(page, f)
    await button(f, 'Add this Player').click()
    await card(page, 'Bisho Basnet').getByText('photo consent: Mina Basnet').waitFor()
    await closeAdd(page)
    assert.equal(calls(mock, 'add_player')[1].given_by, 'Mina Basnet')

    // Edit: each field saves on leaving it, versioned by the Player.
    const c = card(page, 'Bisho Basnet')
    await openCard(c)
    await fill(c, "Player's name", 'Bisho B')
    await until(page, async () => calls(mock, 'edit_player').length === 1, 'name edit not sent')
    const [e] = calls(mock, 'edit_player')
    assert.deepEqual([e.player_id, e.name, e.expected_version, e.team_id], [mock.players[1].id, 'Bisho B', 1, TEAM])
    await fill(card(page, 'Bisho B'), 'Shirt number', '7')
    await text(card(page, 'Bisho B'), 'Shirt number 7 is already used by Sita KC. Choose another number.').waitFor()
    // The server refusing a shirt number: words in the card, nothing left waiting.
    mock.answers.edit_player = [{ ok: false, code: 'shirt_taken', message: 'No.' }]
    await fill(card(page, 'Bisho B'), 'Shirt number', '10')
    await text(card(page, 'Bisho B'), 'That shirt number is already used in this Team. Choose another number.').waitFor()
    await until(page, async () => (await outbox(page)).length === 0, 'refused change kept')
    // Withdraw consent, then give it again: a minor needs the guardian's name again.
    await card(page, 'Bisho B').getByLabel('Photo consent given').uncheck()
    await until(page, async () => calls(mock, 'edit_player').some((x) => x.consent === false), 'consent not withdrawn')
    await card(page, 'Bisho B').getByText('no photo consent').waitFor()
    const before = calls(mock, 'edit_player').length
    await card(page, 'Bisho B').getByLabel('Photo consent given').check()
    await text(card(page, 'Bisho B'), "Add the parent or guardian's name.").waitFor()
    assert.equal(calls(mock, 'edit_player').length, before, 'consent sent without a name')
    await fill(card(page, 'Bisho B'), "Parent or guardian's name", 'Hari Basnet')
    await until(page, async () => calls(mock, 'edit_player').some((x) => x.consent === true && x.given_by === 'Hari Basnet'), 'consent not sent')
    await card(page, 'Bisho B').getByText('photo consent: Hari Basnet').waitFor()

    // A consenting adult whose date of birth makes them a minor: the guardian's name is asked for, and both go in one change.
    const sita = card(page, 'Sita KC')
    await openCard(sita)
    const sent = calls(mock, 'edit_player').length
    await fill(sita, 'Date of birth', KID)
    await text(sita, "Add the parent or guardian's name.").waitFor()
    assert.equal(calls(mock, 'edit_player').length, sent, 'date of birth sent without the guardian')
    await fill(sita, "Parent or guardian's name", 'Gita KC')
    await until(page, async () => calls(mock, 'edit_player').length === sent + 1, 'date of birth and guardian not sent')
    const flip = calls(mock, 'edit_player').at(-1)
    assert.deepEqual([flip.date_of_birth, flip.consent, flip.given_by], [KID, true, 'Gita KC'])
    await sita.getByRole('button', { name: "Close Sita KC's card", exact: true }).first().click()

    // Squad full: the server's reasons in words; nothing waits.
    await openAdd(page)
    await fill(f, "Player's name", 'Yugal KC')
    await fill(f, 'Shirt number', '11')
    await fill(f, 'Date of birth', KID)
    await addDoc(page, f)
    await button(f, 'Add this Player').click()
    await text(f, 'Yugal KC added.').waitFor()
    await fill(f, "Player's name", 'Extra')
    await fill(f, 'Shirt number', '12')
    await fill(f, 'Date of birth', KID)
    await addDoc(page, f)
    await button(f, 'Add this Player').click()
    await text(f, 'Squad can have at most 3 Players. You have 4.').waitFor()
    await until(page, async () => (await outbox(page)).length === 0, 'refused add kept')
    assert.equal(await card(page, 'Extra').count(), 0)
    await closeAdd(page)

    // Remove through a Confirm sheet naming the Player.
    await openCard(card(page, 'Yugal KC'))
    await page.getByRole('button', { name: 'Remove Yugal KC from the Squad' }).click()
    await button(page, 'Remove Yugal KC').click()
    await until(page, async () => calls(mock, 'remove_player').length === 1, 'remove not sent')
    assert.equal(calls(mock, 'remove_player')[0].expected_version, 1)
    await until(page, async () => (await card(page, 'Yugal KC').count()) === 0, 'removed Player still shown')
    await noScroll(page)
    await context.close()
  }

  // --- Name on the public page (FT-6): asked for a minor only; one set_name_public after add_player with the guardian's name; the card changes it later.
  {
    const { context, mock, page } = await fresh()
    await openAdd(page)
    const f = addForm(page)
    const consentBox = (scope) => scope.getByLabel(/name on the public tournament page/)
    await fill(f, 'Date of birth', ADULT)
    assert.equal(await consentBox(f).count(), 0, 'asked for an adult')
    await fill(f, 'Date of birth', MINOR)
    await text(f, 'Name on the public page').waitFor()
    await fill(f, "Player's name", 'Bisho Basnet')
    await fill(f, 'Shirt number', '9')
    await consentBox(f).check()
    await button(f, 'Add this Player').click()
    await text(f, "Add the parent or guardian's name.").waitFor()
    assert.equal(calls(mock, 'add_player').length, 0)
    await fill(f, 'Parent or guardian who agrees to the name', 'Mina Basnet')
    await addDoc(page, f)
    await button(f, 'Add this Player').click()
    await until(page, async () => calls(mock, 'set_name_public').length === 1, 'set_name_public not sent')
    const [add] = calls(mock, 'add_player')
    const [pub] = calls(mock, 'set_name_public')
    assert.deepEqual([add.consent, pub.player_id, pub.name_public, pub.given_by, pub.team_id], [false, add.player_id, true, 'Mina Basnet', TEAM])
    assert.deepEqual(mock.calls.map((c) => c.cmd).filter((c) => c === 'add_player' || c === 'set_name_public'), ['add_player', 'set_name_public'])
    await closeAdd(page)
    const c = card(page, 'Bisho Basnet')
    await openCard(c)
    const own = c.getByLabel("Show Bisho Basnet's name on the public tournament page")
    await own.waitFor()
    assert.equal(await own.isChecked(), true, 'the saved consent is not shown')
    await own.click()
    await until(page, async () => calls(mock, 'set_name_public').length === 2, 'withdrawal not sent')
    assert.deepEqual([calls(mock, 'set_name_public')[1].name_public, calls(mock, 'edit_player').length], [false, 0])
    await context.close()
  }
  // --- Staff: only the allowed roles are offered; add, change role, remove. No roles allowed: words, no form.
  {
    const { context, mock, page } = await fresh()
    const f = staffForm(page)
    assert.deepEqual(await f.getByLabel('Role').locator('option').allTextContents(), ['Manager', 'Coach'])
    await button(f, 'Add this Staff member').click()
    await text(f, "Add the Staff member's name.").waitFor()
    await fill(f, "Staff member's name", 'Ram Thapa')
    await f.getByLabel('Role').selectOption('coach')
    await button(f, 'Add this Staff member').click()
    await until(page, async () => calls(mock, 'add_staff').length === 1, 'add_staff not sent')
    assert.deepEqual([calls(mock, 'add_staff')[0].name, calls(mock, 'add_staff')[0].role], ['Ram Thapa', 'coach'])
    await text(page, 'Ram Thapa added as Coach.').waitFor()
    assert.equal(await page.locator('form.squad-add [aria-invalid="true"]').count(), 0, 'the emptied Staff form shows errors after an add')
    const c = card(page, 'Ram Thapa')
    await openCard(c)
    await c.getByLabel('Role').selectOption('manager')
    await until(page, async () => calls(mock, 'edit_staff').length === 1, 'role change not sent')
    assert.deepEqual([calls(mock, 'edit_staff')[0].role, calls(mock, 'edit_staff')[0].expected_version], ['manager', 1])
    await page.getByRole('button', { name: 'Remove Ram Thapa from the Staff' }).click()
    await button(page, 'Remove Ram Thapa').click()
    await until(page, async () => calls(mock, 'remove_staff').length === 1, 'remove_staff not sent')
    await context.close()
  }
  {
    const { context, page } = await fresh({ roles: [] })
    await text(page, 'The Line-up rules allow no Staff for this Season.').waitFor()
    assert.equal(await staffForm(page).count(), 0)
    await context.close()
  }

  // --- Send for review: too few Players is refused in words; with enough, Submitted.
  {
    const { context, mock, page } = await fresh({ players: [player('91111111-0000-4000-8000-000000000001', 'Sita KC', 7, ADULT)] })
    await button(page, 'Send this Team for review').click()
    await page.getByRole('alert').filter({ hasText: 'Squad needs at least 2 Players. You have 1.' }).waitFor()
    assert.equal(mock.team.status, 'invited')
    mock.players.push(player('91111111-0000-4000-8000-000000000002', 'Anup Karki', 8, KID))
    await page.reload()
    await button(page, 'Send this Team for review').click()
    await text(page, 'Submitted').waitFor()
    await text(page, 'Sent for review. You can still change the Squad until the deadline.').waitFor()
    assert.equal(calls(mock, 'submit_team').length, 1, 'too few Players sent anyway')
    assert.equal(await button(page, 'Send this Team for review').count(), 0)
    await context.close()
  }

  // --- FT-10: with rules, the Team signs first. The rules show, Send stays disabled until agreed, named and signed, then the
  // PNG uploads to registration-signatures, accept_terms runs, then submit_team. Without rules nothing is asked.
  {
    const { context, mock, page } = await fresh({ players: [player('91111111-0000-4000-8000-000000000001', 'Sita KC', 7, ADULT), player('91111111-0000-4000-8000-000000000002', 'Anup Karki', 8, KID)] })
    assert.equal(await page.getByRole('region', { name: 'Tournament rules' }).count(), 0, 'rules shown without any')
    mock.terms = '1. Play fair.\n2. If a Player is found not to belong to the Team, the Team is knocked out.'
    await page.reload()
    await page.getByRole('region', { name: 'Tournament rules' }).waitFor()
    assert.ok((await page.getByRole('region', { name: 'Tournament rules' }).innerText()).includes('knocked out'))
    const send = button(page, 'Send this Team for review')
    assert.equal(await send.isDisabled(), true, 'Send enabled before signing')
    await page.getByLabel('I have read the rules and agree to them on behalf of Friends Sporting Wing.').check()
    assert.equal(await send.isDisabled(), true, 'Send enabled without a name')
    await page.getByLabel('Your full name', { exact: true }).fill('Ram Sharma')
    assert.equal(await send.isDisabled(), true, 'Send enabled without a signature')
    const pad = page.getByLabel('Signature box: draw your signature with a finger')
    const box = await pad.boundingBox()
    await page.mouse.move(box.x + 20, box.y + 60)
    await page.mouse.down()
    await page.mouse.move(box.x + 120, box.y + 30, { steps: 5 })
    await page.mouse.move(box.x + 220, box.y + 90, { steps: 5 })
    await page.mouse.up()
    await until(page, async () => !(await send.isDisabled()), 'Send stays disabled after signing')
    await button(page, 'Clear the signature').click()
    assert.equal(await send.isDisabled(), true, 'Send enabled after clearing')
    await page.mouse.move(box.x + 20, box.y + 60)
    await page.mouse.down()
    await page.mouse.move(box.x + 200, box.y + 40, { steps: 5 })
    await page.mouse.up()
    await send.click()
    await text(page, 'Submitted').waitFor({ timeout: 5000 }).catch(async () => assert.fail(`not submitted: ${JSON.stringify(mock.calls.map((c) => c.cmd))} ${mock.uploads.length} ${(await page.locator('main').innerText()).slice(-400)}`))
    // The pill already shows while the command is on its way.
    await until(page, async () => calls(mock, 'submit_team').length === 1, 'submit_team not sent')
    assert.deepEqual(mock.calls.map((c) => c.cmd).filter((c) => c === 'accept_terms' || c === 'submit_team'), ['accept_terms', 'submit_team'])
    const a = calls(mock, 'accept_terms')[0]
    assert.equal(a.signer_name, 'Ram Sharma')
    assert.ok(/^[^/]+\/[^/]+\/[0-9a-f-]{36}\.png$/.test(a.signature_path) && a.signature_path.includes(TEAM), a.signature_path)
    assert.equal(mock.uploads.length, 1)
    assert.ok(mock.uploads[0].path.startsWith('registration-signatures/'), mock.uploads[0].path)
    assert.ok(mock.uploads[0].bytes.includes(Buffer.from('PNG')), 'not a PNG')
    await context.close()
  }

  // --- Offline: an added Player shows at once and after a reload, then sends; a Line-up refusal on replay comes back
  // in the hand-back sheet with the reasons in words.
  {
    const { context, mock, page } = await fresh({ players: [player('91111111-0000-4000-8000-000000000001', 'Sita KC', 7, ADULT)] })
    mock.down = true
    await openAdd(page)
    const f = addForm(page)
    await fill(f, "Player's name", 'Offline Player')
    await fill(f, 'Shirt number', '5')
    await fill(f, 'Date of birth', KID)
    await addDoc(page, f)
    await button(f, 'Add this Player').click()
    await card(page, 'Offline Player').waitFor()
    await page.getByText(/2 changes waiting to send/).first().waitFor() // the Player and their document
    await page.reload()
    await card(page, 'Offline Player').waitFor()
    mock.down = false
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await until(page, async () => mock.players.some((p) => p.name === 'Offline Player'), 'queued add not sent')
    mock.down = true
    await openAdd(page)
    await fill(f, "Player's name", 'Too Many')
    await fill(f, 'Shirt number', '6')
    await fill(f, 'Date of birth', KID)
    await addDoc(page, f)
    await button(f, 'Add this Player').click()
    await card(page, 'Too Many').waitFor()
    await closeAdd(page)
    mock.rules.max_bench = 0
    mock.down = false
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await button(page, 'Review this change').click()
    await text(page, 'Squad can have at most 2 Players. You have 3.').waitFor()
    await context.close()
  }

  // --- Offline: renames, consent withdrawn, removals, Staff changes and Send for review show at once and after a reload,
  // while they wait.
  {
    const P = (n) => `91111111-0000-4000-8000-00000000000${n}`
    const { context, mock, page } = await fresh({ players: [player(P(1), 'Sita KC', 7, ADULT, true, 'Sita KC'), player(P(2), 'Anup Karki', 8, KID),
      player(P(3), 'Yugal KC', 9, KID)], staff: [{ id: 'a1', name: 'Ram Thapa', role: 'coach', version: 1 }] })
    mock.down = true
    await openCard(card(page, 'Sita KC'))
    await fill(card(page, 'Sita KC'), "Player's name", 'Sita K')
    await card(page, 'Sita K').getByLabel('Photo consent given').uncheck()
    await openCard(card(page, 'Yugal KC'))
    await page.getByRole('button', { name: 'Remove Yugal KC from the Squad' }).click()
    await button(page, 'Remove Yugal KC').click()
    await openCard(card(page, 'Ram Thapa'))
    await card(page, 'Ram Thapa').getByLabel('Role').selectOption('manager')
    await closeCards(page)
    await fill(staffForm(page), "Staff member's name", 'Hari Pun')
    await button(staffForm(page), 'Add this Staff member').click()
    await button(page, 'Send this Team for review').click()
    await page.getByText(/6 changes waiting to send/).first().waitFor()
    await page.reload()
    await card(page, 'Sita K').getByText('no photo consent').waitFor()
    assert.equal(await card(page, 'Yugal KC').count(), 0, 'removed Player shown')
    await until(page, async () => (await card(page, 'Ram Thapa').locator('.squad-open').textContent()).includes('Manager'), `role not shown: ${await card(page, 'Ram Thapa').locator('.squad-open').textContent()}`)
    await card(page, 'Hari Pun').waitFor()
    await text(page, 'Submitted').waitFor()
    mock.down = false
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await until(page, async () => mock.team.status === 'submitted' && mock.players.length === 2 && mock.staff.length === 2, 'queued changes not sent')
    await context.close()
  }

  // --- Same person (Story 6.3): leaving the name field asks about an earlier Player of that name; Yes sends add_player then suggest_same_person with the same id,
  // No (or ignoring) sends only add_player; no match shows no question.
  for (const answer of ['Yes, same person', 'No, a different person', null]) {
    const { context, mock, page } = await fresh()
    mock.candidates = [{ player_id: '61111111-0000-4000-8000-000000000002', name: 'Ramesh Chudara', team_code: 'FSW', season_number: 7 }]
    await openAdd(page)
    const f = addForm(page)
    await fill(f, "Player's name", ' ramesh chudara ')
    await text(f, 'Same person as Ramesh Chudara (FSW, Season 7)?').waitFor()
    assert.equal(calls(mock, 'same_person_candidates').length, 1)
    assert.deepEqual(calls(mock, 'same_person_candidates')[0].p_name, 'ramesh chudara')
    if (answer) await button(f, answer).click()
    await fill(f, 'Shirt number', '4')
    await fill(f, 'Date of birth', ADULT)
    await addDoc(page, f)
    await button(f, 'Add this Player').click()
    await until(page, async () => calls(mock, 'add_player').length === 1, 'add_player not sent')
    if (answer === 'Yes, same person') {
      await until(page, async () => calls(mock, 'suggest_same_person').length === 1, 'suggest_same_person not sent')
      const [s] = calls(mock, 'suggest_same_person')
      assert.equal(s.player_id, calls(mock, 'add_player')[0].player_id)
      assert.equal(s.candidate_id, '61111111-0000-4000-8000-000000000002')
      assert.deepEqual(mock.calls.map((c) => c.cmd).filter((c) => c === 'add_player' || c === 'suggest_same_person'), ['add_player', 'suggest_same_person'])
    } else {
      await page.waitForTimeout(300)
      assert.equal(calls(mock, 'suggest_same_person').length, 0)
    }
    await context.close()
  }
  {
    const { context, mock, page } = await fresh()
    await openAdd(page)
    await fill(addForm(page), "Player's name", 'Nobody Known')
    await until(page, async () => calls(mock, 'same_person_candidates').length === 1, 'lookup not called')
    assert.equal(await page.getByText(/^Same person as/).count(), 0)
    await context.close()
  }

  // --- Closed: Players and Staff as text with the consent's name, no date of birth, no inputs or buttons.
  {
    const { context, page } = await fresh({ deadline: '2026-11-03', players: [player('91111111-0000-4000-8000-000000000001', 'Bisho Basnet', 7, KID, true, 'Mina Basnet'),
      player('91111111-0000-4000-8000-000000000002', 'Dinesh Shrees', 8, ADULT)], staff: [{ id: 'a1', name: 'Ram Thapa', role: 'coach', version: 1 }] })
    await text(page, 'Bisho Basnet · #7 · no document · photo consent: Mina Basnet').waitFor()
    await text(page, 'Dinesh Shrees · #8 · no document · no photo consent').waitFor()
    await text(page, 'Ram Thapa · Coach').waitFor()
    assert.equal(await page.locator('input, textarea, select').count(), 0, 'inputs on a closed form')
    assert.deepEqual(await page.locator('button:not(.lang-toggle)').allInnerTexts(), ["Show Bisho Basnet's history", "Show Dinesh Shrees's history"], 'only history buttons on a closed form')
    assert.equal(await page.getByText(/2012|Baisakh 1[89], 2069/).count(), 0, 'date of birth shown on a closed form')
    await context.close()
  }

  // --- Player history (Story 6.4): open and close, totals, award words, empty and failed states, retry, no page scroll; the same on a closed Squad.
  {
    const row = (season, code, g, a, yc, rc, mom, fair, awards) => ({ season_number: season, team_code: code, team_name: code, goals: g, assists: a, yellow_cards: yc, red_cards: rc,
      mom, fair_player: fair, awards })
    const P = '91111111-0000-4000-8000-0000000000a1'
    for (const closed of [false, true]) {
      const { context, mock, page } = await fresh({ deadline: closed ? '2026-11-03' : OPEN_DAY, players: [player(P, 'Ramesh Chudara', 7, ADULT)] })
      mock.history = [row(8, 'KTM', 2, 1, 1, 0, 0, 0, []), row(7, 'FSW', 3, 0, 0, 0, 1, 0, ['player_of_tournament', 'best_goalkeeper'])]
      const scope = closed ? page.locator('li', { hasText: 'Ramesh Chudara' }) : card(page, 'Ramesh Chudara')
      if (!closed) await openCard(card(page, 'Ramesh Chudara'))
      await button(scope, "Show Ramesh Chudara's history").click()
      await button(scope, "Hide Ramesh Chudara's history").waitFor()
      const toggle = button(scope, "Hide Ramesh Chudara's history")
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
      await scope.locator('table').waitFor()
      assert.ok(await page.locator(`[id="${await toggle.getAttribute('aria-controls')}"] table`).count())
      await text(scope, 'G goals · A assists · YC yellow cards · RC red cards · MoM Man of the Match · FP Fair Player').waitFor()
      assert.equal(await scope.locator('thead abbr[title="Goals"]').count(), 1)
      assert.equal(calls(mock, 'player_history')[0].p_player_id, P)
      const tr = scope.locator('tbody tr')
      assert.deepEqual(await tr.allInnerTexts(), ['8\tKTM\t2\t1\t1\t0\t0\t0\t-', '7\tFSW\t3\t0\t0\t0\t1\t0\tPlayer of the Tournament, Best Goalkeeper'])
      assert.equal((await scope.locator('tfoot tr').innerText()).replace(/\s+/g, ' '), 'Career 5 1 1 0 1 0 Player of the Tournament, Best Goalkeeper')
      await noScroll(page)
      await button(scope, "Hide Ramesh Chudara's history").click()
      assert.equal(await scope.locator('table').count(), 0)
      await context.close()
    }
    // Empty, then failed (a server error) with Load the history again, then offline.
    const { context, mock, page } = await fresh({ players: [player(P, 'Ramesh Chudara', 7, ADULT)] })
    const scope = card(page, 'Ramesh Chudara')
    await openCard(scope)
    await button(scope, "Show Ramesh Chudara's history").click()
    await text(scope, 'No history found.').waitFor()
    await button(scope, "Hide Ramesh Chudara's history").click()
    mock.historyFails = 1
    mock.history = [row(1, 'FSW', 1, 0, 0, 0, 0, 0, [])]
    await button(scope, "Show Ramesh Chudara's history").click()
    await text(scope, "Can't load the history. Try loading it again").waitFor()
    await button(scope, 'Load the history again').click()
    await scope.locator('tbody tr').waitFor()
    await button(scope, "Hide Ramesh Chudara's history").click()
    await context.setOffline(true)
    await button(scope, "Show Ramesh Chudara's history").click()
    await text(scope, "Can't load the history. Try loading it again").waitFor()
    await context.close()
  }

  // --- FT-11: positions (several per Player) go after add_player, in a fixed order, and change from the card; the row lists them.
  {
    const { context, mock, page } = await fresh()
    await openAdd(page)
    const f = addForm(page)
    await fill(f, "Player's name", 'Ram Thapa')
    await fill(f, 'Shirt number', '1')
    await fill(f, 'Date of birth', ADULT)
    await f.getByLabel('Forward', { exact: true }).check()
    await f.getByLabel('Goalkeeper', { exact: true }).check()
    await addDoc(page, f)
    await button(f, 'Add this Player').click()
    await until(page, async () => calls(mock, 'add_eligibility').length === 1, 'document not sent')
    const [add] = calls(mock, 'add_player')
    const [pos] = calls(mock, 'set_positions')
    const [doc] = calls(mock, 'add_eligibility')
    assert.deepEqual([pos.player_id, pos.positions], [add.player_id, ['GK', 'FW']])
    assert.deepEqual([doc.player_id, doc.document_type, doc.document_number, doc.scan_name], [add.player_id, 'emis', '430010249', 'emis.png'])
    assert.deepEqual(mock.calls.map((c) => c.cmd).filter((c) => ['add_player', 'set_positions', 'add_eligibility'].includes(c)), ['add_player', 'set_positions', 'add_eligibility'])
    await text(f, 'Ram Thapa added.').waitFor()
    assert.equal(await f.getByLabel('Goalkeeper', { exact: true }).isChecked(), false, 'sheet not emptied for the next Player')
    await closeAdd(page)
    await card(page, 'Ram Thapa').getByText('· Goalkeeper, Forward').waitFor()
    const c = card(page, 'Ram Thapa')
    await openCard(c)
    await c.getByLabel('Defender', { exact: true }).check()
    await until(page, async () => calls(mock, 'set_positions').length === 2, 'card change not sent')
    assert.deepEqual(calls(mock, 'set_positions')[1].positions, ['GK', 'DF', 'FW'])
    await context.close()
  }

  // --- Story 6.5: a copied Player has no shirt number; the Squad shows the name alone (no "#", no "null") and the number field is empty.
  {
    const { context, mock, page } = await fresh({ players: [player('p-copy', 'Dilson Sunar', null, ADULT), player('p-num', 'Sita KC', 7, ADULT)] })
    await text(page, 'Players · 2').waitFor()
    const body = await page.locator('main').innerText()
    assert.ok(body.includes('Dilson Sunar'), 'both Players are listed')
    assert.ok((await card(page, 'Sita KC').locator('.squad-open').textContent()).includes('#7 Sita KC'), 'the number is not read with the name')
    assert.ok(!/Dilson Sunar\s*·\s*#/.test(body) && !body.includes('null') && !body.includes('NaN'), `a null shirt number is shown: ${body}`)
    await openCard(card(page, 'Dilson Sunar'))
    assert.equal(await card(page, 'Dilson Sunar').getByLabel('Shirt number', { exact: true }).inputValue(), '')
    assert.equal(calls(mock, 'edit_player').length, 0)
    await context.close()
  }

  // --- FT-11: the progress card counts from the form and opens a Player missing a document; quick add sends the good rows and keeps the bad.
  {
    const { context, mock, page } = await fresh({ players: [player('p-num', 'Sita KC', 7, ADULT)] })
    const prog = page.locator('.squad-progress')
    await text(prog, '1 / 3').waitFor()
    await text(prog, '1 more needed').waitFor()
    await button(prog, "Add Sita KC's document").click()
    await page.locator('#player-p-num dialog[open]').waitFor()
    // A first position moves the card to its group: the pop-up stays open.
    await page.locator('#player-p-num dialog[open]').getByLabel('Goalkeeper', { exact: true }).check()
    await until(page, async () => calls(mock, 'set_positions').length === 1, 'position not sent')
    await text(page.locator('.squad-grid'), 'Goalkeepers').waitFor()
    assert.equal(await page.locator('#player-p-num dialog[open]').count(), 1, 'the pop-up closed when the card changed group')
    await button(page, "Close Sita KC's card").first().click()
    await button(page, 'Add several players at once').click()
    const d = page.locator('dialog[open]')
    const row = async (n, name, shirt) => {
      const g = d.getByRole('group', { name: `Player ${n}`, exact: true })
      await g.getByLabel("Player's name").fill(name)
      await g.getByLabel('Shirt number').fill(shirt)
      await g.getByLabel('Date of birth').fill(ADULT)
    }
    await row(1, 'Ram Thapa', '1')
    await row(2, 'Hari BK', '1')
    await row(3, 'Gita Rana', '7')
    await button(d, 'Add another player row').click()
    await row(4, 'Mina KC', '9')
    await button(d, 'Add these players').click()
    await text(d, '1 added. Fix the rows below.').waitFor()
    assert.equal(await d.getByText('Shirt number 1 is used twice in this list.').count(), 2)
    await text(d, 'Shirt number 7 is already used by Sita KC. Choose another number.').waitFor()
    assert.deepEqual(calls(mock, 'add_player').map((a) => [a.name, a.shirt_number, a.consent]), [['Mina KC', 9, false]])
    await d.getByRole('group', { name: 'Player 2', exact: true }).getByLabel('Shirt number').fill('2')
    await d.getByRole('group', { name: 'Player 3', exact: true }).getByLabel('Shirt number').fill('3')
    await button(d, 'Add these players').click()
    // The server's Squad limit (3) refuses the last two: they stay in the list with its reason, the first is added.
    await until(page, async () => (await d.getByText('Squad can have at most 3 Players. You have 4.').count()) === 2, 'refused rows not kept')
    await text(d, '1 added. Fix the rows below.').waitFor()
    assert.deepEqual(await d.getByLabel("Player's name").evaluateAll((es) => es.map((e) => e.value)), ['Hari BK', 'Gita Rana'])
    const adds = calls(mock, 'add_player')
    assert.deepEqual(adds.map((a) => a.name), ['Mina KC', 'Ram Thapa', 'Hari BK', 'Gita Rana'])
    assert.equal(new Set(adds.map((a) => a.player_id)).size, 4)
    await noScroll(page)
    await context.close()
  }

  console.log('ok')
} finally {
  await browser.close()
  server.httpServer.close()
}
