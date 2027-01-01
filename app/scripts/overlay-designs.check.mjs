// The Overlay's designs (0087): every design in every scene in real Chrome at 1920x1080, with long school names, a light kit, a high score and a Team without a
// formation. Text stays in its box and the frame, no two Players overlap, a goal shows for 10 seconds and never when it was sent late, one Team at a time takes turns.
// Maidan and Kuna (0090) also run through their line-ups' moments: each starter alone with the name, then in place, a photo only where the state gives one, and the end stays.
// Supabase is mocked; `npm run check:overlay-designs`. OVERLAY_SAVE=<folder> also writes the pictures; OVERLAY_BACK=<image> puts one behind them.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'

const SUPA = 'https://fake.supabase.co'
const KEY = 'k3y-AbC_123456789012345678901234567890123'
const outDir = 'node_modules/.overlay-designs-dist'
Object.assign(process.env, { VITE_SUPABASE_URL: SUPA, VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fake' })
await build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } })
const server = await preview({ logLevel: 'silent', build: { outDir }, preview: { port: 4216 } })
const base = server.resolvedUrls.local[0].replace(/\/$/, '')
const save = process.env.OVERLAY_SAVE
if (save) mkdirSync(save, { recursive: true })
const back = process.env.OVERLAY_BACK && `data:image/jpeg;base64,${readFileSync(process.env.OVERLAY_BACK).toString('base64')}`

const people = ['Bikash Karki', 'Suman Thapa Magar', 'Dipesh Pandey', 'Prakash Gurung', 'Anish Rana', 'Kiran Aryal', 'Milan Shrestha', 'Nabin Khatri Chhetri', 'Sandesh Bhandari', 'Ramesh Budhathoki', 'Tilak Rai', 'Gopal Poudel', 'Laxman Kunwar', 'Hari Basnet', 'Jeevan Neupane', 'Umesh Darlami', 'Ishwor Khanal', 'Yam Gharti']
const list = (from, n) => people.slice(from, from + n).map((name, i) => ({ number: from + i + 1, name }))
const home = { code: 'SRSS', name: 'Shree Resunga Secondary School, Tamghas', kit: '#1f66d6', logo_path: null }
const away = { code: 'MKSS', name: 'Mahendra Kalika Model School', kit: '#ffffff', logo_path: null }
const goal = (side, name, number, minute, x = {}) => ({ side, name, number, minute, own_goal: false, at: null, ...x })
const moment = (kind, side, number, minute, x = {}) => ({ kind, side, number, name: people[number - 1], minute, card: null, on_name: null, on_number: null, at: new Date().toISOString(), ...x })
const sub = (off, on, x) => moment('sub', 'home', off, 57, { on_name: people[on - 1], on_number: on, ...x })
const seven = [3, 9, 17, 24, 31, 40, 52].map((m, i) => goal('home', people[8 + (i % 3)], 9 + (i % 3), m))
const clock = { running: false, anchor_at: null, elapsed_ms: 1_044_000, period: 1, interval: false, limit_ms: 1_800_000 }
const state = (design, x = {}) => ({
  match: { id: 'm1', status: 'live', periods: 2, rules: { foul_warning: 5, timeouts_per_period: 1, power_play_minutes: null }, home, away, score: { home: 1, away: 0 }, label: 'Round of 16', pens: null,
    goals: [goal('home', 'Sandesh Bhandari', 9, 17)], clock, period: 1, fouls: { home: 2, away: 5 }, timeouts: { home: 1, away: 0 }, ...x.match },
  scene: x.scene ?? 'score_bug', ads: x.ads ?? [], sponsors: [], sponsor: null, power_play: null, lineups: x.lineups ?? null,
  next_fixture: { home: home.code, away: away.code, home_name: home.name, away_name: away.name, home_kit: home.kit, away_kit: away.kit, home_logo: null, away_logo: null, label: 'Round of 16', venue: 'Chidichaur Ground, Tamghas', kickoff_at: '2027-01-06T05:15:00Z' },
  branding: { primary: x.primary ?? '#0b1f4d', secondary: x.secondary ?? '#f7941d', logo_path: 'logo.png', name: '7th Fourteen Star Cup Knockout Tournament', template: 'classic' },
  layout: { design, layers: { score_bug: { x: 3, y: 4, w: 40, visible: true }, ticker: { x: 5, y: 25, w: 34, visible: true }, popup: { x: 55, y: 55, w: 40, visible: true }, break: { x: 10, y: 10, w: 80, visible: true }, starting_soon: { x: 10, y: 10, w: 80, visible: true } } } })
const lineups = (h, a) => ({ home: { ...home, formation: h, starters: list(0, 11), bench: list(11, 7) }, away: { ...away, formation: a, starters: list(0, 11), bench: list(11, 7) } })
const five = (f) => ({ ...home, formation: f, starters: list(0, 5), bench: list(5, 9) })

const browser = await chromium.launch({ channel: 'chrome' })
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }
const shield = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="115"><path d="M50 3 95 14V62Q92 96 50 112 8 96 5 62V14Z" fill="#f7941d"/></svg>'
const ad = '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="300"><rect width="1200" height="300" fill="#0f8a5f"/><text x="600" y="180" text-anchor="middle" font-size="90" fill="#fff">Sponsor ad</text></svg>'

const face = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><path d="M20 420Q20 250 150 240 280 250 280 420Z" fill="#444"/><ellipse cx="150" cy="130" rx="70" ry="95" fill="#b98"/></svg>'

async function open(first) {
  const mock = { state: first, photos: [] }
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1920, height: 1080 } })
  // The real font is loaded, since widths are measured in it; with no internet the fallback is wider, and long text ends in "…" instead.
  await context.route(`${SUPA}/**`, (r) => {
    const path = new URL(r.request().url()).pathname
    if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors })
    if (path.includes('/player-photos/')) {
      mock.photos.push(path.split('/player-photos/')[1])
      return path.includes('broken') || mock.photos.filter((x) => x === mock.photos.at(-1)).length < 2 ? r.fulfill({ status: 400, headers: cors, body: '{}' }) : r.fulfill({ status: 200, headers: cors, contentType: 'image/svg+xml', body: face })
    }
    if (path.startsWith('/storage/')) return r.fulfill({ status: 200, headers: cors, contentType: 'image/svg+xml', body: path.includes('ad') ? ad : shield })
    return r.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(path.endsWith('server_now') ? new Date().toISOString() : path.endsWith('overlay_by_key') ? mock.state : null) })
  })
  await context.routeWebSocket(/\/realtime\/v1\/websocket/, () => {})
  const p = await context.newPage()
  const errors = []
  p.on('pageerror', (e) => errors.push(String(e)))
  await p.goto(`${base}/overlay/${KEY}`)
  if (back) await p.addStyleTag({ content: `#root { position: fixed; inset: 0; background: url(${back}) center / cover }` })
  return { p, context, errors, mock }
}

/** What is wrong with the picture: text wider than its box or off the frame, Players over each other, pale text on its own fill. */
const faults = (p) => p.evaluate(() => {
  const out = []
  const family = document.querySelector('.cl-maidan') ? /Gabarito/ : document.querySelector('.cl-kuna') ? /Overpass/ : /Barlow Condensed/
  const real = [...document.fonts].some((f) => family.test(f.family) && f.status === 'loaded')
  for (const e of document.querySelectorAll('.ovd *')) {
    const own = [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())
    if (!own) continue
    const range = document.createRange(); range.selectNodeContents(e)
    const b = range.getBoundingClientRect()
    if ((real || !e.matches('[data-fit]')) && (b.left < -1 || b.top < -1 || b.right > 1921 || b.bottom > 1081)) out.push(`off the frame: ${e.textContent}`)
    if (real && e.matches('[data-fit]') && b.width > parseFloat(getComputedStyle(e).maxWidth) + 2) out.push(`too wide: ${e.textContent}`)
    if (e.namespaceURI.endsWith('xhtml') && parseFloat(getComputedStyle(e).fontSize) < 16) out.push(`too small: ${e.textContent}`)
  }
  const boxes = [...document.querySelectorAll('[data-spot]')].map((e) => [e.textContent, e.lastElementChild.getBoundingClientRect(), e.firstElementChild.getBoundingClientRect()])
  const hit = (x, y) => x.left < y.right && x.right > y.left && x.top < y.bottom && x.bottom > y.top
  boxes.forEach(([a, x], i) => boxes.forEach(([b, x2, y], j) => { if (i !== j && (hit(x, y) || hit(x, x2))) out.push(`${a} over ${b}`) }))
  for (const s of document.querySelectorAll('.ovd-side')) {
    const c = s.getBoundingClientRect(), v = document.querySelector('.ovd-board').getBoundingClientRect(), h = document.querySelector('.ovd-board header').getBoundingClientRect()
    if (c.top < h.bottom - 1 || c.bottom > v.bottom + 1) out.push(`a Team's side does not fit: ${Math.round(c.top)} to ${Math.round(c.bottom)}`)
    const next = document.querySelector('[data-ads], [data-kickoff]')?.getBoundingClientRect()
    if (next && c.bottom > next.top + 1) out.push('a Team\'s side is over what is under it')
  }
  return out
})

const now = () => new Date().toISOString()
const OLD = ['broadcast', 'light', 'teams', 'glass'], CLEAN = ['maidan', 'kuna']
/** Holds every animation of the page at `s` seconds. */
const seek = (p, s) => p.evaluate((ms) => document.getAnimations().forEach((a) => { a.pause(); a.currentTime = ms }), s * 1000)
/** The line-up as it stands: the texts to be read, texts over each other or off the frame, and photos over each other. */
const stand = (p) => p.evaluate(() => {
  const seen = (e) => { let o = 1; for (let x = e; x && x !== document.body; x = x.parentElement) o *= Number(getComputedStyle(x).opacity); return o > 0.4 }
  const hit = (a, b) => a.left < b.right - 2 && a.right > b.left + 2 && a.top < b.bottom - 2 && a.bottom > b.top + 2
  const texts = []
  for (const e of document.querySelectorAll('.cl *')) {
    if (!e.namespaceURI.endsWith('xhtml') || ![...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) || !seen(e)) continue
    if (e.closest('[data-bench]') && !e.matches('[data-bench]')) continue
    const r = document.createRange(); r.selectNodeContents(e)
    const b = r.getBoundingClientRect(), c = e.getBoundingClientRect(), pad = (b.height - parseFloat(getComputedStyle(e).fontSize)) / 2
    // The letters, not the line's empty space; a clipped line ends with its box.
    texts.push([e.textContent, { left: b.left, right: Math.min(b.right, e.matches('.cl-one') ? c.right : 1e9), top: b.top + Math.max(0, pad), bottom: b.bottom - Math.max(0, pad) }])
  }
  const out = texts.filter(([, b]) => b.left < 20 || b.top < 10 || b.right > 1900 || b.bottom > 1070).map(([t]) => `off the frame: ${t}`)
  texts.forEach(([a, x], i) => texts.slice(i + 1).forEach(([b, y]) => hit(x, y) && out.push(`${a} over ${b}`)))
  const figs = [...document.querySelectorAll('[data-figure]')].filter(seen).map((e) => { const b = e.getBoundingClientRect(), m = b.width * 0.1; return { left: b.left + m, right: b.right - m, top: b.top, bottom: b.bottom, w: b.width } })
  return { out, texts: texts.map(([t]) => t), figs, over: figs.flatMap((a, i) => figs.slice(i + 1).filter((b) => hit(a, b))).length }
})
const scenes = {
  bug: (d) => state(d),
  goal: (d) => state(d, { match: { goals: [goal('home', 'Sandesh Bhandari', 9, 17, { at: now() })] } }),
  'goal-own': (d) => state(d, { match: { score: { home: 0, away: 1 }, goals: [goal('away', null, null, 38, { own_goal: true, at: now() })] } }),
  'card-yellow': (d) => state(d, { match: { goals: [], moments: [moment('card', 'away', 8, 44, { card: 'yellow' })] } }),
  'card-second': (d) => state(d, { match: { goals: [], moments: [moment('card', 'home', 10, 71, { card: 'yellow' }), moment('card', 'home', 10, 71, { card: 'second_yellow', at: new Date(Date.now() + 200).toISOString() })] } }),
  'sub-one': (d) => state(d, { match: { goals: [], moments: [sub(7, 14)] } }),
  'sub-four': (d) => state(d, { match: { goals: [], moments: [sub(8, 12), sub(2, 13), sub(10, 14), sub(11, 16)] } }),
  // A goal wins over a card of the same moment; an old card is no news.
  'goal-over-card': (d) => state(d, { match: { goals: [goal('home', 'Sandesh Bhandari', 9, 17, { at: now() })], moments: [moment('card', 'away', 8, 17, { card: 'red' })] } }),
  'bug-old-card': (d) => state(d, { match: { moments: [moment('card', 'away', 8, 17, { card: 'red', at: new Date(Date.now() - 60000).toISOString() })] } }),
  lineups: (d) => state(d, { scene: 'lineups', lineups: lineups('4-3-3', '4-4-2') }),
  'lineups-4231': (d) => state(d, { scene: 'lineups', lineups: lineups('4-2-3-1', null) }),
  'lineups-532': (d) => state(d, { scene: 'lineups', lineups: lineups('5-3-2', '4-1-4-1') }),
  'lineups-none': (d) => state(d, { scene: 'lineups', lineups: lineups(null, null) }),
  'lineups-futsal': (d) => state(d, { scene: 'lineups', lineups: { home: five('1-2-1'), away: { ...five('2-2'), ...away, code: 'MKSS' } } }),
  half: (d) => state(d, { scene: 'break', ads: ['ad.png'], match: { clock: { ...clock, interval: true } } }),
  full: (d) => state(d, { scene: 'break', match: { status: 'finished', clock: { ...clock, running: false, anchor_at: now() }, score: { home: 2, away: 1 }, goals: [goal('home', 'Sandesh Bhandari', 9, 17), goal('home', 'Ramesh Budhathoki', 10, 52), goal('away', null, null, 38, { own_goal: true })] } }),
  'full-pens': (d) => state(d, { scene: 'break', ads: ['ad.png'], match: { status: 'finished', clock: { ...clock, running: false, anchor_at: now() }, score: { home: 7, away: 7 }, pens: { home: 4, away: 3 }, goals: [...seven, ...seven.map((g) => ({ ...g, side: 'away' }))] } }),
  soon: (d) => state(d, { scene: 'starting_soon' }),
  'soon-light-brand': (d) => state(d, { scene: 'starting_soon', primary: '#ffd21f', secondary: '#d4202a' }),
}

try {
  const problems = []
  await Promise.all([...OLD, ...CLEAN].map(async (d) => {
    for (const [name, make] of Object.entries(scenes)) {
      const { p, context, errors } = await open(make(d))
      await p.locator(`[data-design="${d}"]`).first().waitFor({ timeout: 10000 })
      await p.evaluate(() => document.fonts.ready)
      await p.waitForTimeout(700)
      problems.push(...[...(await faults(p)), ...errors].map((x) => `${d} ${name}: ${x}`))
      const goals = await p.locator('[data-goal]').count()
      if (goals !== (name.startsWith('goal') ? 1 : 0)) problems.push(`${d} ${name}: ${goals} goals shown`)
      const other = [await p.locator('[data-card]').count(), await p.locator('[data-sub] [data-sub]').count()]
      const want = [name.startsWith('card') ? 1 : 0, name === 'sub-one' ? 1 : name === 'sub-four' ? 4 : 0]
      if (String(other) !== String(want)) problems.push(`${d} ${name}: cards and substitutions ${other}, not ${want}`)
      if (name === 'card-second' && (await p.locator('[data-card-icon="second_yellow"]').count()) !== 1) problems.push(`${d}: the second yellow is not shown`)
      if (name === 'lineups' && OLD.includes(d) && (await p.locator('[data-spot]').count()) !== (d === 'light' ? 22 : 11)) problems.push(`${d}: Players missing from the pitch`)
      if (save) await p.screenshot({ path: `${save}/${d}-${name}.png` })
      await context.close()
    }
  }))
  assert.deepEqual(problems, [])

  // The line-ups of Maidan and Kuna at the moments that matter: INTRO 2.5 s, 3 s for each starter, 12 s for the whole Team, then the other Team, then both for good.
  await Promise.all(CLEAN.flatMap((d) => ['lineups', 'lineups-4231', 'lineups-532', 'lineups-none', 'lineups-futsal'].map(async (name) => {
    const s = scenes[name](d), { home: h, away: a } = s.lineups
    const { p, context, errors } = await open(s)
    await p.locator('[data-scene="lineups"]').waitFor()
    await p.evaluate(() => document.fonts.ready)
    const turn = (x) => 2.5 + 3 * x.starters.length + 12
    const look = async (at, what, figs, texts) => {
      await seek(p, at)
      const r = await stand(p)
      problems.push(...r.out.map((x) => `${d} ${name} ${what}: ${x}`))
      if (r.figs.length !== figs) problems.push(`${d} ${name} ${what}: ${r.figs.length} Players shown, not ${figs}`)
      if (r.over) problems.push(`${d} ${name} ${what}: Players over each other`)
      for (const t of texts) if (!r.texts.includes(t)) problems.push(`${d} ${name} ${what}: "${t}" is not shown`)
      if (save) await p.screenshot({ path: `${save}/${d}-${name}-${what}.png` })
    }
    await look(1.5, 'a-home', 0, [h.name])
    for (const n of [0, Math.floor(h.starters.length / 2), h.starters.length - 1]) await look(2.5 + 3 * n + 1.5, `b-player${n + 1}`, n + 1, [h.starters[n].name])
    await look(turn(h) - 2, 'c-team', h.starters.length, [h.name, 'Substitutes', h.bench.at(-1).name])
    await look(turn(h) + 2.5 + 3 + 1.5, 'd-away2', 2, [a.starters[1].name])
    await look(turn(h) + turn(a) - 2, 'e-team', a.starters.length, [a.name])
    // Ten minutes on, both Teams still stand.
    await look(turn(h) + turn(a) + 600, 'f-end', h.starters.length + a.starters.length, ['Line-ups', h.name, a.name])
    const art = await p.locator('.cl-last .cl-art').evaluateAll((a) => a.map((e) => e.getBoundingClientRect().height))
    if (d === 'maidan' && h.formation && a.formation && name !== 'lineups-none' && art[0] !== 1080) problems.push(`${d} ${name}: no pitch at the end`)
    const font = await p.locator('.cl h1').first().evaluate((e) => getComputedStyle(e).fontFamily)
    if (!font.includes(d === 'maidan' ? 'Gabarito' : 'Overpass')) problems.push(`${d}: the font is ${font}`)
    problems.push(...errors.map((x) => `${d} ${name}: ${x}`))
    await context.close()
  })))
  assert.deepEqual(problems, [])

  // Photos: asked for only where the state gives a path; each is tried three times (here the first try always fails); one that can't be read, and a Player without one, wears the numbered shirt. News of the state restarts nothing.
  await Promise.all(CLEAN.map(async (d) => {
    const s = scenes.lineups(d)
    s.lineups.home.starters[0].photo = 't/h/p1/a.webp'
    s.lineups.home.starters[1].photo = 't/h/p2/broken.webp'
    s.lineups.home.starters[2].photo = null
    const { p, context, mock } = await open(s)
    await p.locator('[data-photo]').waitFor({ state: 'attached' })
    await p.waitForTimeout(4500)
    assert.deepEqual(mock.photos.sort(), ['t/h/p1/a.webp', 't/h/p1/a.webp', ...Array(3).fill('t/h/p2/broken.webp')])
    assert.deepEqual([await p.locator('[data-photo]').count(), await p.locator('[data-shirt]').count()], [1, 21])
    await seek(p, 4)
    assert.deepEqual((await stand(p)).texts.includes('1'), true, 'no number beside the photo')
    if (save) { await p.screenshot({ path: `${save}/${d}-photo.png` }) }
    await context.close()
  }))

  // Turns, the end of a goal, and a goal that arrived late.
  await Promise.all([
    (async () => {
      const { p, context } = await open(scenes.lineups('glass'))
      await p.locator('[data-lineup="home"]').waitFor()
      await p.locator('[data-lineup="away"]').waitFor({ timeout: 13000 })
      await context.close()
    })(),
    (async () => {
      const { p, context } = await open(scenes.goal('teams'))
      await p.locator('[data-goal]').waitFor()
      await p.locator('[data-goal]').waitFor({ state: 'detached', timeout: 13000 })
      assert.equal(await p.locator('[data-bug]').count(), 1, 'the score bug went with the goal')
      await context.close()
    })(),
  ])
  console.log('overlay designs ok')
} finally {
  await browser.close()
  await server.close()
}
