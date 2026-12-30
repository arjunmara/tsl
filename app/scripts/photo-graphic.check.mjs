// Graphics around a match-day photo (/t/:id/m/:id/photo): the crop maths, the Players offered, the PNG, a failed cut-out, and that
// nothing is uploaded or written. Real Chrome, Supabase mocked. `npm run check:photo-graphic`.
// PHOTO_DIR=<folder with result.jpg, player.jpg, home.jpg, away.jpg> uses real photos and the real model; PHOTO_SAVE=<folder> keeps the PNGs.
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { build, createServer, preview } from 'vite'

const SUPA = 'https://fake.supabase.co'
const id = (a, n) => `${String(a).repeat(8)}-0000-4000-8000-${String(n).padStart(12, '0')}`
const T = id(2, 1), S = id(2, 9), M = id(7, 1), NEXT = id(7, 2), HOME = id(5, 1), AWAY = id(5, 2), ORG = id(1, 1)
const { PHOTO_DIR, PHOTO_SAVE } = process.env
const outDir = `node_modules/.photo-dist${PHOTO_DIR ? '-real' : ''}`
Object.assign(process.env, { VITE_SUPABASE_URL: SUPA, VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fake', VITE_PLATFORM_NAME: 'Test Platform' })
delete process.env.VITE_APP_URL

// The crop: always inside the photo, always the frame's shape, whatever the framing.
{
  const dev = await createServer({ logLevel: 'silent', server: { middlewareMode: true }, appType: 'custom' })
  const { cropOf } = await dev.ssrLoadModule('/src/domain/image.ts')
  for (const [w, h] of [[2400, 1300], [900, 2400], [100, 100]]) for (const zoom of [0, 1, 2.5, 6]) for (const x of [-1, 0, 0.5, 1, 9]) {
    const c = cropOf(w, h, 1080, 1350, { x, y: x, zoom })
    assert.ok(c.sx >= 0 && c.sy >= 0 && c.sx + c.sw <= w + 1e-6 && c.sy + c.sh <= h + 1e-6, `crop leaves the photo: ${JSON.stringify({ w, h, zoom, x, c })}`)
    assert.ok(Math.abs(c.sw / c.sh - 0.8) < 1e-9, 'crop has the wrong shape')
  }
  await dev.close()
}

await build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } })
const server = await preview({ logLevel: 'silent', build: { outDir }, preview: { port: PHOTO_DIR ? 4214 : 4213 } })
const base = server.resolvedUrls.local[0].replace(/\/$/, '')
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const exp = Math.floor(Date.now() / 1000) + 3600
const session = { access_token: `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: ORG, email: 'org@example.com', exp, role: 'authenticated', aud: 'authenticated' })}.sig`, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: 'rt',
  user: { id: ORG, aud: 'authenticated', role: 'authenticated', email: 'org@example.com', email_confirmed_at: '2026-11-08T00:00:00Z', app_metadata: {}, user_metadata: {}, identities: [{ id: 'i1' }], created_at: '2026-11-08T00:00:00Z' } }
const TEAMS = [{ id: HOME, name: 'Sample Secondary School Tamghas', code: 'SCA', kit: '#1f66d6' }, { id: AWAY, name: 'Sample School B', code: 'SCB', kit: '#d4202a' }]
const pid = (t, n) => id(8, t * 100 + n)
const season = { id: S, number: 1, status: 'started', setup_step: 7, version: 1, venue: 'Chidichaur Ground, Tamghas', starts_on: '2027-01-06', ends_on: '2027-01-10' }
const match = (mid, status, extra) => ({ id: mid, stage: 'knockout', round: 'Round of 16', label: null, ord: 1, home_team_id: HOME, away_team_id: AWAY, home_src: null, away_src: null, kick_off: '2027-01-06T11:00:00+05:45',
  hg: null, ag: null, home_pens: null, away_pens: null, status, version: 2, ...extra })
const matches = [match(M, 'finished', { hg: 2, ag: 1 }), match(NEXT, 'scheduled', {})]
const goal = (n, team, player, minute, assist = null) => ({ id: id(9, n), kind: 'goal', period: 1, minute, entered_at: '2027-01-06T05:30:00Z', home: null, away: null, team_id: team, player_id: player, assist_id: assist, own_goal: false, version: 1 })
const consoleFor = (mid) => {
  const m = matches.find((x) => x.id === mid)
  const done = m.status === 'finished'
  return { match: { ...m, season_id: S, tournament_id: T, season_status: 'started', mom_player_id: done ? pid(1, 1) : null, fair_player_id: null },
    rules: { starters: 11, max_bench: 7, periods: 2, extra_time_periods: 0, period_minutes: 30, extra_time_minutes: 5, substitutions: 'rolling' },
    clock: { running: false, anchor_at: null, elapsed_ms: 0, period: done ? 2 : 0, interval: false }, score: { home: m.hg ?? 0, away: m.ag ?? 0 },
    events: done ? [goal(3, HOME, pid(1, 1), 52), goal(2, AWAY, pid(2, 1), 38), goal(1, HOME, pid(1, 2), 17, pid(1, 1))] : [], holder: null, held: false, on_air: false,
    teams: TEAMS.map((t, i) => ({ team_id: t.id, name: t.name, code: t.code, registered_kit: t.kit, side: i ? 'away' : 'home', lineup: null, last_lineup: null,
      squad: [{ player_id: pid(i + 1, 1), name: ['Ramesh Magar', 'Kiran Oli'][i], shirt: 10 }, { player_id: pid(i + 1, 2), name: ['Suman Thapa', 'Bikash Rana'][i], shirt: 9 }] })) }
}
// Six scorers for five rows: two level at the top, two level at the cut.
const SCORERS = [[pid(1, 1), HOME, 4, 'Ramesh Magar'], [pid(2, 1), AWAY, 4, 'Kiran Oli'], [pid(1, 2), HOME, 3, 'Suman Bahadur Thapa Kshetri'], [pid(2, 2), AWAY, 2, 'Bikash Rana'], [pid(1, 3), HOME, 1, 'Anil Gharti'], [pid(2, 3), AWAY, 1, 'Dinesh Pun']]
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }
const READS = /^(server_now|console_match|season_paid|template_design_for|match_sides|standings|takeover_requests|season_top_scorers)$/

const browser = await chromium.launch({ channel: 'chrome' })
const writes = []
async function open(mid, init) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 }, acceptDownloads: true })
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (r) => (PHOTO_SAVE ? r.continue() : r.abort()))
  await context.route(`${SUPA}/**`, (r) => {
    const q = r.request(), url = new URL(q.url()), path = url.pathname
    const json = (x) => r.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(x) })
    if (q.method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors })
    if (path.startsWith('/auth/')) return json(session)
    if (path.startsWith('/storage/') && q.method() === 'GET') return r.fulfill({ status: 200, headers: cors, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"><circle cx="30" cy="30" r="28" fill="#f7941d"/></svg>' })
    const name = path.split('/').at(-1)
    if (!(q.method() === 'GET' || q.method() === 'HEAD' || (path.includes('/rpc/') && READS.test(name)))) writes.push(`${q.method()} ${path}`)
    if (name === 'server_now') return json(new Date().toISOString())
    if (name === 'tournament') return json([{ id: T, name: '7th 14 Star Cup', brand_primary: '#0b1f4d', brand_secondary: '#f7941d', logo_path: 'logo.svg', version: 1, template: 'classic', season: [season] }])
    if (name === 'season') return json(url.searchParams.get('select') === 'venue' ? { venue: season.venue } : [season])
    if (name === 'match') return json(matches)
    if (name === 'team') return json(TEAMS.map((t) => ({ id: t.id, name: t.name, code: t.code, kit_colour: t.kit, logo_path: t.id === HOME ? 'x/home.webp' : null, status: 'approved', registration_link: [] })))
    if (name === 'sponsor') return json([{ id: id(6, 1), caption: 'Alpha Traders', logo_path: 'a.svg', ad_path: null, sort: 0, version: 1 }])
    if (name === 'season_top_scorers') return json(SCORERS.map(([p, t, goals]) => ({ player_id: p, team_id: t, goals })))
    if (name === 'squad_entry') return json(SCORERS.map(([p, t, , n]) => ({ team_id: t, shirt_number: 9, player: { id: p, name: n } })))
    if (name === 'season_paid') return json(true)
    if (name === 'console_match') return json(consoleFor(JSON.parse(q.postData()).p_match_id))
    return json([])
  })
  await context.addInitScript((v) => localStorage.setItem('sb-fake-auth-token', v), JSON.stringify(session))
  if (init) await context.addInitScript(init)
  const p = await context.newPage()
  p.on('pageerror', (e) => assert.fail(`page error: ${e.message}`))
  await p.goto(`${base}/t/${T}/m/${mid}/photo`)
  await p.getByRole('group', { name: 'Kind of Graphic' }).waitFor()
  return p
}
// A drawn photo and mask: a "person" ellipse in the middle.
const stub = () => { window.tslSegment = async (c) => Float32Array.from({ length: c.width * c.height }, (_, i) => (((i % c.width) / c.width - 0.5) ** 2 * 6 + (Math.floor(i / c.width) / c.height - 0.6) ** 2 * 4 < 0.5 ? 1 : 0)) }
const maker = await browser.newPage()
const drawn = Buffer.from(await maker.evaluate(() => {
  const c = Object.assign(document.createElement('canvas'), { width: 1200, height: 900 }), g = c.getContext('2d')
  g.fillStyle = '#3a7a3a'; g.fillRect(0, 0, 1200, 900); g.fillStyle = '#e0b080'; g.beginPath(); g.ellipse(600, 540, 220, 330, 0, 0, 7); g.fill()
  return c.toDataURL('image/png').split(',')[1]
}), 'base64')
await maker.close()
const photo = (n) => (PHOTO_DIR && existsSync(`${PHOTO_DIR}/${n}.jpg`) ? `${PHOTO_DIR}/${n}.jpg` : { name: `${n}.png`, mimeType: 'image/png', buffer: drawn })
const seg = PHOTO_DIR ? undefined : stub
async function png(p, name) {
  const b = p.getByRole('button', { name: /^Download this Graphic/ })
  await b.waitFor({ timeout: 30000 })
  const [d] = await Promise.all([p.waitForEvent('download'), b.click()])
  const path = await d.path()
  const buf = readFileSync(path)
  assert.deepEqual([buf.readUInt32BE(16), buf.readUInt32BE(20)], [1080, 1350])
  if (PHOTO_SAVE) copyFileSync(path, `${PHOTO_SAVE}/${name}.png`)
  // Not blank: the photo made it into the PNG (iOS and blob: pictures are where this breaks).
  const colours = await p.evaluate(async (s) => {
    const i = new Image(); i.src = `data:image/png;base64,${s}`; await i.decode()
    const g = Object.assign(document.createElement('canvas'), { width: 1080, height: 1350 }).getContext('2d'); g.drawImage(i, 0, 0)
    return new Set(Array.from({ length: 60 }, (_, k) => g.getImageData(60 + (k % 10) * 100, 220 + Math.floor(k / 10) * 100, 1, 1).data.slice(0, 3).join())).size
  }, buf.toString('base64'))
  assert.ok(colours > 3, `${name}: the photo is missing from the PNG`)
  return d.suggestedFilename()
}
const zoomTo = (p, label, v) => p.getByRole('slider').nth(label).fill(String(v))
const fits = (p) => p.locator('.photo-graphic').evaluate((root) => {
  const box = root.getBoundingClientRect(), k = box.width / 1080
  return [...root.querySelectorAll('.photo-bottom > *, .photo-top > *, .photo-team span, .photo-surname span, .photo-name, .photo-of span')].filter((n) => {
    const r = n.getBoundingClientRect()
    return r.left < box.left + 20 * k || r.right > box.right - 20 * k || r.top < box.top || r.bottom > box.bottom - 20 * k
  }).map((n) => `${n.className || n.parentElement.className}: ${n.textContent}`)
})

try {
  await Promise.all([
    (async () => { // Result: score, scorers and sponsor.
      const p = await open(M, seg)
      await p.locator('input[type=file]').setInputFiles(photo('result'))
      await p.locator('.photo-graphic').waitFor({ timeout: 20000 })
      assert.equal(await p.getByRole('checkbox', { name: 'Remove the background' }).count(), 0)
      await p.getByLabel('Presented by (optional)').selectOption('Alpha Traders')
      assert.equal(await png(p, 'result'), 'SCA-v-SCB-result-photo.png')
      assert.deepEqual(await p.locator('.photo-num').allTextContents(), ['2', '1'])
      assert.deepEqual(await p.locator('.photo-goals li').allTextContents(), ['Suman Thapa 17′', 'Ramesh Magar 52′', 'Kiran Oli 38′'])
      assert.match(await p.locator('.photo-crest img').getAttribute('src'), /\/team-logos\/x\/home\.webp$/, 'a Team logo from another bucket')
      assert.deepEqual(await fits(p), [], 'text leaves the Graphic')
      await p.context().close()
    })(),
    (async () => { // Player: everyone, those who did something first; the name stands behind the cut-out.
      const p = await open(M, seg)
      await p.getByRole('radio', { name: 'One Player with a big name' }).check()
      assert.deepEqual(await p.getByLabel('Player', { exact: true }).locator('option').allTextContents(), ['Ramesh Magar · SCA · Man of the Match', 'Suman Thapa · SCA', 'Kiran Oli · SCB', 'Bikash Rana · SCB'])
      await p.locator('input[type=file]').setInputFiles(photo('player'))
      await zoomTo(p, 0, PHOTO_DIR ? process.env.PLAYER_ZOOM ?? 1 : 1.2)
      await p.waitForFunction(() => document.querySelectorAll('.photo-graphic .photo-full').length === 2, null, { timeout: 30000 })
      const order = await p.locator('.photo-graphic').evaluate((r) => [...r.children].map((n) => n.className))
      assert.ok(order.indexOf('photo-word') > order.indexOf('photo-full') && order.indexOf('photo-word') < order.lastIndexOf('photo-full'), `layers: ${order}`)
      assert.deepEqual(await p.locator('.photo-stat').allTextContents(), ['1Goal', '1Assist'])
      assert.deepEqual(await fits(p), [], 'text leaves the Graphic')
      assert.equal(await png(p, 'player'), 'SCA-v-SCB-ramesh-magar-photo.png')
      await p.context().close()
    })(),
    (async () => { // Preview of a Match not played yet: no Result kind, two photos needed.
      const p = await open(NEXT, seg)
      assert.equal(await p.getByRole('radio', { name: 'Result with a photo' }).count(), 0)
      await p.getByRole('radio', { name: 'Match preview with two Players' }).check()
      const files = p.locator('input[type=file]')
      await files.nth(0).setInputFiles(photo('home'))
      await p.getByText('Add both photos to see the Graphic.').waitFor()
      await files.nth(1).setInputFiles(photo('away'))
      await p.getByLabel('Presented by (optional)').selectOption('Alpha Traders')
      await p.locator('.photo-half-img').nth(1).waitFor({ timeout: 30000 })
      const [name, dates] = await p.evaluate(() => ['.photo-name-away', '.photo-when'].map((q) => document.querySelector(q).getBoundingClientRect()).map((b) => [b.top, b.bottom]))
      assert.ok(name[1] < dates[0], 'the dates cover the away Team')
      assert.deepEqual(await fits(p), [], 'text leaves the Graphic')
      assert.equal(await png(p, 'preview'), 'SCA-v-SCB-preview-photo.png')
      await p.context().close()
    })(),
    (async () => { // Top scorers: five rows, shared ranks, the level one that did not fit is counted. Then Did you know?, which needs its text.
      const p = await open(NEXT, seg)
      await p.getByRole('radio', { name: 'Top scorers with a photo' }).check()
      await p.locator('input[type=file]').setInputFiles(photo('home'))
      await p.locator('.photo-table').waitFor({ timeout: 20000 })
      assert.deepEqual(await p.locator('.photo-row').evaluateAll((l) => l.map((r) => `${r.firstElementChild.textContent} ${r.querySelector('.photo-team').textContent} ${r.lastElementChild.textContent}`)),
        ['1 Kiran Oli 4', '1 Ramesh Magar 4', '3 Suman Bahadur Thapa Kshetri 3', '4 Bikash Rana 2', '5 Anil Gharti 1'])
      await p.getByText('and 1 more on 1 goal', { exact: true }).waitFor()
      await p.getByLabel('Presented by (optional)').selectOption('Alpha Traders')
      assert.deepEqual(await fits(p), [], 'text leaves the Graphic')
      assert.equal(await png(p, 'scorers'), 'top-scorers-photo.png')
      await p.getByRole('radio', { name: 'Did you know? with a photo' }).check()
      await p.locator('input[type=file]').setInputFiles(photo('result'))
      await p.getByText('Write the fact to see the Graphic.').waitFor({ timeout: 20000 })
      await p.getByLabel('The fact', { exact: true }).fill('x'.repeat(400))
      assert.equal((await p.getByLabel('The fact', { exact: true }).inputValue()).length, 200)
      await p.locator('.photo-fact-text').waitFor()
      assert.deepEqual(await fits(p), [], 'a long fact leaves the Graphic')
      await p.getByLabel('The fact', { exact: true }).fill('This is a made-up fact about the tournament, only here to show how the text sits on the photo.')
      assert.equal(await png(p, 'fact'), 'did-you-know-photo.png')
      await p.context().close()
    })(),
    (async () => { // No clear person: it says so and uses the whole photo.
      const p = await open(M, () => { window.tslSegment = async (c) => new Float32Array(c.width * c.height) })
      await p.getByRole('radio', { name: 'One Player with a big name' }).check()
      await p.locator('input[type=file]').setInputFiles(photo('none'))
      await p.getByText("Couldn't find a clear person").waitFor({ timeout: 20000 })
      await png(p, 'no-cutout')
      assert.equal(await p.locator('.photo-graphic .photo-full').count(), 1)
      await p.context().close()
    })(),
  ])
  assert.deepEqual(writes, [], 'something was uploaded or written')
  console.log('photo graphic ok')
} finally {
  await browser.close()
  await server.close()
}
