import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { clockText, reachedLimit } from '../../domain/clock'
import { formatDate, inZone } from '../../domain/format'
import { DEFAULT_LAYOUT, logoUrl, starterPhoto, type Design, type LineupSide, type OverlayGoal, type OverlayMoment, type OverlayState } from '../../domain/overlay'
import { contrast, mix, token } from '../../ui/brand'
import type { Part } from './designs'
import { Ads, Arrow, bugLines, CardIcon, elapsedMs, look, periodLabel, px, teamOf, words, type News, type Team } from './parts'
import './clean.css'

// The two clean designs (0090): Maidan, thin white pitch lines on green, and Kuna, white with a quarter circle of each kit in the corners.
// Their line-ups present the starters one at a time, so a commentator can read out the squads, and end with both Teams on one screen.
type CleanDesign = 'maidan' | 'kuna'
export const isClean = (d: Design): d is CleanDesign => d === 'maidan' || d === 'kuna'

type Look = { design: CleanDesign; bg: string; fg: string; chip: (kit: string | null) => { background: string; color: string }; wide: number }
function lookOf(state: OverlayState, design: CleanDesign): Look {
  const { t, primary, chip } = look(state)
  const green = design === 'maidan'
  // wide: the mean width of a letter, in ems. Kuna's ink is the brand's first colour where it reads on white.
  return { design, chip, bg: green ? token('--overlay-maidan') : t.white, fg: green ? t.white : contrast(primary, t.white) >= 4.5 ? primary : t.navy, wide: green ? 0.55 : 0.59 }
}

/** Overpass sets a dot tight against the next word, so in Kuna a wider space follows it. */
const dots = (l: Look, text: string) => (l.design === 'kuna' ? text.replaceAll('· ', '·\u2002') : text)
/** The size at which `text` fits `lines` lines of `w`; wrapped lines are never full, so they count for less. */
const sizeFor = (l: Look, text: string, w: number, max: number, lines = 1) => Math.max(18, Math.min(max, (w * lines * (lines > 1 ? 0.78 : 1)) / (Math.max(text.length, 1) * l.wide)))
const Txt = ({ l, text, w, max, lines = 1, style }: { l: Look; text: string; w: number; max: number; lines?: number; style?: CSSProperties }) =>
  <span data-fit className={lines === 1 ? 'cl-txt cl-one' : 'cl-txt'} style={{ fontSize: px(sizeFor(l, text, w, max, lines)), maxWidth: px(w), ...style }}>{dots(l, text)}</span>
/** A paragraph's size, so that it fills at most `w` by `h`. */
const paraSize = (l: Look, chars: number, w: number, h: number, max: number) => Math.max(18, Math.min(max, Math.sqrt((w * h * 0.8) / (Math.max(chars, 1) * l.wide * 1.3))))

const Bar = ({ l, kit, up }: { l: Look; kit: string | null; up?: boolean }) => <i className={up ? 'cl-bar cl-up' : 'cl-bar'} style={{ background: l.chip(kit).background }} />
const Logo = ({ state, size }: { state: OverlayState; size: number }) => {
  const path = state.branding?.logo_path
  return path ? <img src={logoUrl(path)} alt="" style={{ height: px(size), maxWidth: px(size * 1.4), objectFit: 'contain' }} onError={(e) => (e.currentTarget.style.display = 'none')} /> : null
}
/** The Tournament's logo and name, with the Match's label under it. */
const Head = ({ state, l, label, mid }: { state: OverlayState; l: Look; label?: string | null; mid?: boolean }) => {
  const name = state.branding?.name
  return (
    <header className="cl-row" style={{ position: 'absolute', top: px(50), left: px(72), right: px(mid ? 72 : 1240), height: px(124), justifyContent: mid ? 'center' : undefined, gap: px(20) }}>
      <Logo state={state} size={104} />
      <div>{name && <Txt l={l} text={name} w={mid ? 900 : 470} max={42} lines={mid ? 1 : 2} style={{ fontWeight: 700 }} />}{label && <Txt l={l} text={label} w={470} max={34} style={{ fontWeight: 600 }} />}</div>
    </header>)
}

/** One part of a clean design, sized like the other designs: its own box for the score bug, else the whole frame. */
export function CleanPart({ design, part, state, news }: { design: CleanDesign; part: Part; state: OverlayState; news?: News }) {
  const l = lookOf(state, design)
  const width = part === 'score_bug' ? DEFAULT_LAYOUT.layers.score_bug.w * 19.2 : 1920
  const inside = part === 'score_bug' ? <Bug state={state} l={l} /> : part === 'news' ? news && <Strap key={news.at} state={state} news={news} l={l} />
    : part === 'lineups' ? state.lineups && <Lineups state={state} l={l} both={state.lineups} /> : <Board state={state} l={l} soon={part === 'starting_soon'} />
  return (
    <div data-design={design} data-part={part} className="ovd-box">
      <div className={`ovd cl cl-${design}`} style={{ ['--p' as string]: `calc(100cqw / ${width})`, ['--bg' as string]: l.bg, ['--fg' as string]: l.fg, ['--line' as string]: mix(l.bg, l.fg, design === 'maidan' ? 0.4 : 0.24), ['--ring' as string]: mix(l.bg, l.fg, design === 'maidan' ? 0.85 : 0.3) }}>{inside}</div>
    </div>)
}

function Bug({ state, l }: { state: OverlayState; l: Look }) {
  const m = state.match!
  const ms = elapsedMs(m.clock)
  const lines = bugLines(m, state, ms)
  const timeUp = m.status === 'live' && m.period >= 1 && !m.clock.interval && reachedLimit(ms, m.clock.limit_ms, m.clock.added)
  return (
    <div data-bug style={{ position: 'absolute', maxWidth: '100%' }}>
      <div className="cl-row cl-panel cl-bug">
        <Logo state={state} size={62} />
        <span className="cl-row" data-team="home"><Bar l={l} kit={m.home.kit} up />{m.home.code}</span>
        <span className="cl-row cl-score"><b data-score>{m.score.home}</b><i>-</i><b data-score>{m.score.away}</b></span>
        <span className="cl-row" data-team="away">{m.away.code}<Bar l={l} kit={m.away.kit} up /></span>
        <span className="cl-clock"><b data-clock>{clockText(ms, m.clock.limit_ms, m.clock.added)}</b><small data-period>{timeUp ? 'Time up' : periodLabel(m.period, m.periods)}</small></span>
      </div>
      {lines.length > 0 && <div data-layers className="cl-row cl-panel cl-lines">{lines.map((x) => <span key={x}>{dots(l, x)}</span>)}</div>}
    </div>)
}

/** A goal, a card or one Team's substitutions, at the bottom left for 10 seconds. */
function Strap({ state, news, l }: { state: OverlayState; news: News; l: Look }) {
  const team = teamOf(state.match!, news.side)
  const { word, number, name } = words(news)
  const one = (on: boolean, who: string | null, no: number | null) => <span className="cl-row" style={{ gap: px(16) }}><Arrow on={on} size={40} ink={l.fg} /><b style={{ minWidth: px(52), fontSize: px(40) }}>{no ?? ''}</b><Txt l={l} text={who ?? 'Player'} w={480} max={42} /></span>
  // One substitution reads down, on over off; more take a line each.
  const line = (x: OverlayMoment, n: number) => <div key={n} data-sub className="cl-row" style={{ flexDirection: news.kind === 'sub' && news.subs.length === 1 ? 'column' : 'row', alignItems: 'flex-start', gap: `${px(8)} ${px(44)}` }}>
    {one(true, x.on_name, x.on_number)}{one(false, x.name, x.number)}</div>
  return (
    <div {...{ [`data-${news.kind}`]: '' }} className="ovd-in cl-row cl-panel cl-strap">
      <Bar l={l} kit={team.kit} up />
      {news.kind === 'card' && <CardIcon card={news.card.card} size={96} ink={l.fg} />}
      <b style={{ fontSize: px(60) }}>{news.kind === 'goal' && 'GOAL '}{news.minute}′</b>
      <div className="cl-tx">{news.kind === 'sub' ? <div style={{ display: 'grid', gap: px(8) }}>{news.subs.map(line)}</div>
        : <><Txt l={l} text={number === null ? name : `${number} ${name}`} w={900} max={54} /><Txt l={l} text={news.kind === 'goal' ? team.name : `${word} · ${team.name}`} w={900} max={32} style={{ fontWeight: 600 }} /></>}</div>
    </div>)
}

/** Half a pitch on its side, as Maidan's art. */
const HalfPitch = ({ x }: { x: number }) => (
  <svg className="cl-art" viewBox="0 0 1920 1080" aria-hidden="true"><g transform={`translate(${x} -90)`}><rect width="1500" height="1260" />
    <path d="M750 0V1260M0 252H225V1008H0M1500 252H1275V1008H1500M0 454H75V806H0M1500 454H1425V806H1500" /><circle cx="750" cy="630" r="214" /></g></svg>)
const Corners = ({ l, kits }: { l: Look; kits: (string | null)[] }) => (
  <svg className="cl-art" viewBox="0 0 1920 1080" aria-hidden="true">{kits.map((k, i) => <circle key={i} cx={i * 1920} cy="1080" r="330" style={{ fill: l.chip(k).background }} />)}</svg>)

/** The scorers of a Team in one paragraph. */
const Scorers = ({ l, goals, w, h }: { l: Look; goals: OverlayGoal[]; w: number; h: number }) => {
  // Nine lines of names never fit: the first eight, then a count.
  const list = goals.slice(0, goals.length > 9 ? 8 : 9).map((g) => `${g.own_goal ? 'Own goal' : g.name ?? 'Goal'} ${g.minute}′`)
  if (goals.length > 9) list.push(`and ${goals.length - 8} more`)
  return list.length ? <div className="cl-para" style={{ width: px(w), fontSize: px(paraSize(l, list.join(', ').length, w, h, 36)) }}>{list.join(', ')}</div> : null
}

/** Starting soon; half-time, break or full time with the scorers. */
function Board({ state, l, soon }: { state: OverlayState; l: Look; soon: boolean }) {
  const m = state.match
  const f = state.next_fixture
  const green = l.design === 'maidan'
  const teams: [Team, Team] | null = soon ? (f ? [{ code: f.home, name: f.home_name ?? f.home, kit: f.home_kit ?? null }, { code: f.away, name: f.away_name ?? f.away, kit: f.away_kit ?? null }] : null)
    : m ? [teamOf(m, 'home'), teamOf(m, 'away')] : null
  const head = <Head state={state} l={l} label={soon ? f?.label : m?.label} mid={!green} />
  const corners = !green && teams && <Corners l={l} kits={[teams[0].kit, teams[1].kit]} />
  if (soon) {
    const at = f?.kickoff_at ? inZone(f.kickoff_at) : null
    const when = [at ? `${formatDate(at.date)} · ${at.time} Nepal time` : f ? 'Time to be announced' : '', f?.venue ?? ''].filter(Boolean)
    return (
      <div className="cl-full">
        {green ? <HalfPitch x={1180} /> : corners}{head}
        <div className={green ? '' : 'cl-mid'} style={{ position: 'absolute', left: px(green ? 72 : 96), right: px(green ? 770 : 96), top: px(290) }}>
          <h1 data-scene="starting_soon" style={{ fontSize: px(green ? 136 : 124) }}>Starting soon</h1>
          {teams && (green ? <div style={{ display: 'grid', gap: px(26), marginTop: px(52) }}>{teams.map((x, i) => <div key={i} data-side={i ? 'away' : 'home'} className="cl-row" style={{ gap: px(26) }}><Bar l={l} kit={x.kit} up /><Txt l={l} text={x.name} w={1000} max={76} lines={2} /></div>)}</div>
            : <div className="cl-row" style={{ gap: px(30), marginTop: px(64), justifyContent: 'center' }}><span data-side="home" style={{ flex: 1, textAlign: 'right' }}><Txt l={l} text={teams[0].name} w={800} max={72} lines={2} style={{ marginLeft: 'auto' }} /></span><i style={{ fontSize: px(40) }}>v</i><span data-side="away" style={{ flex: 1, textAlign: 'left' }}><Txt l={l} text={teams[1].name} w={800} max={72} lines={2} /></span></div>)}
          {when.length > 0 && <div data-kickoff className="cl-when">{when.map((x) => <Txt key={x} l={l} text={x} w={green ? 1060 : 1700} max={40} style={green ? undefined : { margin: '0 auto' }} />)}</div>}
        </div>
      </div>)
  }
  if (!m || !teams) return null
  const word = m.status === 'finished' ? 'Full time' : m.clock.interval && m.periods === 2 && m.period === 1 ? 'Half-time' : 'Break'
  const goals = (i: number) => (m.goals ?? []).filter((g) => g.side === (i ? 'away' : 'home'))
  const score = [m.score.home, m.score.away]
  const ads = state.ads ?? []
  const pens = m.pens && <div data-pens className="cl-tag">{m.pens.home}-{m.pens.away} on penalties</div>
  const title = <h1 data-scene="break" style={{ fontSize: px(green ? 124 : 68) }}>{word}</h1>
  if (green) return (
    <div className="cl-full">
      <HalfPitch x={-760} />{head}
      {ads.length > 0 && <div className="cl-row" style={{ ['--u' as string]: px(6.9), position: 'absolute', left: px(72), top: px(330), width: px(760), height: px(420), justifyContent: 'center' }}><Ads paths={ads} /></div>}
      <div style={{ position: 'absolute', left: px(940), top: px(pens ? 118 : 230), width: px(896) }}>
        {pens}{title}
        {teams.map((x, i) => (
          <div key={i} data-side={i ? 'away' : 'home'} className="cl-row cl-side" style={i ? { borderTop: `${px(2)} solid var(--line)` } : undefined}>
            <div style={{ flex: 1 }}><Bar l={l} kit={x.kit} /><Txt l={l} text={x.name} w={590} max={60} lines={2} style={{ marginTop: px(12) }} /><Scorers l={l} goals={goals(i)} w={590} h={92} /></div>
            <b data-score style={{ fontSize: px(230), lineHeight: 0.9 }}>{score[i]}</b>
          </div>))}
      </div>
    </div>)
  const small = ads.length > 0
  const num = Math.max(...score) > 9 ? 240 : small ? 270 : 350
  return (
    <div className="cl-full">
      {corners}{head}
      <div className="cl-mid" style={{ position: 'absolute', left: px(500), right: px(500), top: px(small ? 190 : 260) }}>
        {title}
        <div className="cl-row" style={{ justifyContent: 'center', gap: px(44), fontSize: px(num), lineHeight: 1, marginTop: px(small ? 20 : 40) }}><b data-score>{score[0]}</b><i className="cl-dash" /><b data-score>{score[1]}</b></div>
        {pens}
      </div>
      {teams.map((x, i) => (
        <div key={i} data-side={i ? 'away' : 'home'} className={i ? 'cl-end' : ''} style={{ position: 'absolute', [i ? 'right' : 'left']: px(96), top: px(small ? 310 : 440), width: px(390) }}>
          <Bar l={l} kit={x.kit} /><Txt l={l} text={x.name} w={390} max={56} lines={3} style={{ marginTop: px(16) }} /><Scorers l={l} goals={goals(i)} w={390} h={small ? 200 : 120} />
        </div>))}
      {small && <div className="cl-row" style={{ ['--u' as string]: px(7), position: 'absolute', left: px(400), right: px(400), bottom: px(56), justifyContent: 'center' }}><Ads paths={ads} /></div>}
    </div>)
}

// --- The line-ups -----------------------------------------------------------------------------------

// Seconds. A Team's turn: its name, PER for each starter (large at the side, then to their place), then all of them with the substitutes. After both turns the last
// screen stays until the scene is changed. Every move is a CSS animation with a delay, so a new state in between restarts nothing.
const INTRO = 2.5, PER = 3, HOLD = 12, FLY = PER - 0.85
const turnOf = (s: LineupSide) => INTRO + PER * s.starters.length + HOLD
const OUT = 'cubic-bezier(.16,1,.3,1)', IO = 'cubic-bezier(.65,0,.35,1)'
const run = (name: string, at: number, d: number, ease = OUT, fill = 'forwards') => `${name} ${d}s ${ease} ${Math.max(0, at).toFixed(2)}s ${fill}`
/** Comes on at `at` and, with `off`, goes at `off`. */
const show = (at: number, off?: number, d = 0.5): CSSProperties => ({ animation: [run('cl-on', at, d, OUT, 'both'), ...(off === undefined ? [] : [run('cl-off', off, 0.3, IO)])].join(', ') })

type Spot = { u: number; v: number; row: number; rows: number; n: number }
/** Where each starter stands: u across (0 the left of the picture), v down. Without a formation they stand in plain rows and nobody is given a position. */
function spotsOf(s: LineupSide): { spots: Spot[]; formed: boolean } {
  const n = s.starters.length
  const own = s.formation ? [1, ...s.formation.split('-').map(Number)] : []
  const formed = own.length > 1 && own.reduce((a, b) => a + b, 0) === n
  const rows = formed ? own : Array.from({ length: Math.ceil(n / 4) }, (_, i) => Math.min(4, n - 4 * i))
  const [from, to] = formed || rows.length > 3 ? [0.885, 0.135] : [0.25, 0.8]
  // In a formation No. 2 plays on the right, as in the other designs.
  return { formed, spots: rows.flatMap((k, row) => Array.from({ length: k }, (_, j) => {
    const u = k === 1 ? 0.5 : k === 2 ? 0.32 + j * 0.36 : k === 3 ? 0.17 + j * 0.33 : (j + 0.5) / k
    return { u: formed ? 1 - u : u, v: rows.length === 1 ? 0.5 : from + ((to - from) * row) / (rows.length - 1), row, rows: rows.length, n: k }
  })) }
}
const position = (p: Spot) => (p.row === 0 ? 'Goalkeeper' : p.row === 1 ? 'Defender' : p.row === p.rows - 1 ? 'Forward' : 'Midfielder')
const initial = (name: string) => {
  const w = name.trim().split(/\s+/)
  return w.length > 1 ? `${[...w[0]!][0]}. ${w.at(-1)}` : name
}

/** The starters' cut-outs by path, as they arrive. One that can't be read leaves the numbered shirt. */
function usePhotos(both: { home: LineupSide; away: LineupSide }) {
  const [urls, setUrls] = useState<Record<string, string>>({})
  const asked = useRef(new Set<string>())
  const made = useRef<string[]>([])
  const gone = useRef(false)
  const want = [...both.home.starters, ...both.away.starters].flatMap((p) => p.photo ?? []).join('\n')
  useEffect(() => {
    for (const path of want.split('\n').filter((p) => p && !asked.current.has(p))) {
      asked.current.add(path)
      void starterPhoto(path).then((url) => {
        if (!url) return
        if (gone.current) return URL.revokeObjectURL(url)
        made.current.push(url)
        setUrls((u) => ({ ...u, [path]: url }))
      })
    }
  }, [want])
  useEffect(() => {
    const list = made.current
    gone.current = false
    return () => {
      gone.current = true
      list.forEach((u) => URL.revokeObjectURL(u))
    }
  }, [])
  return urls
}

const Shirt = ({ no, kit }: { no: number | null; kit: { background: string; color: string } }) => (
  <svg viewBox="0 0 200 200" aria-hidden="true" data-shirt><path d="M60 26 84 18Q100 34 116 18L140 26 186 62 164 98 148 88V200H52V88L36 98 14 62Z" fill={kit.background} stroke={kit.color} strokeOpacity=".4" strokeWidth="3" />
    <text x="100" y="146" textAnchor="middle" fontSize="78" fontWeight="800" fill={kit.color}>{no ?? ''}</text></svg>)

const X = 690, Y = 34, W = 1158, H = 1010
const Pitch = ({ style }: { style: CSSProperties }) => (
  <svg className="cl-art" viewBox="0 0 1920 1080" aria-hidden="true" style={style}><rect x={X} y={Y} width={W} height={H} />
    <path d={`M${X} ${Y + H / 2}h${W}M${X + W * 0.22} ${Y + H}v${-H * 0.17}h${W * 0.56}v${H * 0.17}M${X + W * 0.22} ${Y}v${H * 0.17}h${W * 0.56}v${-H * 0.17}`} /><circle cx={X + W / 2} cy={Y + H / 2} r="120" /></svg>)

function Lineups({ state, l, both }: { state: OverlayState; l: Look; both: { home: LineupSide; away: LineupSide } }) {
  const photos = usePhotos(both)
  const sides = useMemo(() => [both.home, both.away].map((s) => ({ s, ...spotsOf(s) })), [both])
  const starts = [0, turnOf(both.home)]
  const end = starts[1]! + turnOf(both.away)
  // Maidan ends on one pitch when both Teams have a formation; else, and in Kuna, two lists.
  const field = l.design === 'maidan' && sides.every((x) => x.formed)
  return (
    <div data-scene="lineups" className="cl-full">
      {sides.map(({ s, formed }, i) => {
        const from = starts[i]!, off = from + turnOf(s) - (i ? 0.3 : 0.7)
        const kit = l.chip(s.kit)
        const all = from + INTRO + PER * s.starters.length
        const row = Math.min(57, 430 / (s.bench.length + 1))
        const title = <><Bar l={l} kit={s.kit} /><Txt l={l} text={s.name} w={580} max={72} lines={3} style={{ marginTop: px(22), fontWeight: 800 }} />{s.formation && <b data-formation className="cl-form">{s.formation}</b>}</>
        return (
          <div key={i} data-lineup={i ? 'away' : 'home'}>
            {formed && !(i && sides[0]!.formed) && <Pitch style={show(from, i || sides[1]!.formed ? end - 0.1 : off, 0.6)} />}
            {l.design === 'kuna' && <svg className="cl-art" viewBox="0 0 1920 1080" aria-hidden="true" style={show(from + 0.1, off, 0.9)}><circle cx="0" cy="1080" r="96" style={{ fill: kit.background }} /></svg>}
            <div className="cl-left" style={{ top: px(380), ...show(from + 0.15, from + INTRO - 0.35, 0.7) }}>{title}</div>
            <div className="cl-left cl-row" style={{ top: px(204), gap: px(16), ...show(from + INTRO - 0.1, all - 0.4) }}><Bar l={l} kit={s.kit} up /><Txt l={l} text={s.name} w={570} max={38} /></div>
            <div className="cl-left" style={{ top: px(206), ...show(all - 0.1, off, 0.7) }}>{title}
              {s.bench.length > 0 && <div style={{ marginTop: px(30), fontSize: px(row * 0.67), lineHeight: px(row) }}><b>Substitutes</b>
                {s.bench.map((p, n) => <div key={n} className="cl-row" style={{ height: px(row), ['--dx' as string]: px(-10), ...show(all + 0.3 + n * 0.14) }}><b style={{ width: px(64) }}>{p.number ?? ''}</b><Txt l={l} text={p.name} w={510} max={row * 0.67} style={{ fontWeight: 600 }} /></div>)}</div>}
            </div>
          </div>)
      })}
      <div className="cl-last" style={show(end + 1, undefined, 0.8)}>{field ? <Field l={l} both={both} /> : <Lists l={l} both={both} />}</div>
      <Head state={state} l={l} label={state.match?.label} />
      {sides.map(({ s, spots, formed }, i) => s.starters.map((p, n) => {
        const at = spots[n]!, from = starts[i]! + INTRO + n * PER, land = from + FLY + 0.6, off = starts[i]! + turnOf(s) - (i ? 0.3 : 0.7)
        // Crowded rows make everyone in them smaller, never over each other.
        const k = Math.min(1, W / at.n / 200, at.rows > 1 ? (H * 0.75) / (at.rows - 1) / 236 : 1)
        const x = X + at.u * W, y = Y + at.v * H
        const f = field ? fieldSpot(at, !!i) : listSpot(s, n, !!i)
        const place = (fx: number, fy: number, scale: number) => `translate(${px(fx)}, ${px(fy)}) scale(${scale.toFixed(4)})`
        const src = p.photo ? photos[p.photo] : undefined
        const kit = l.chip(s.kit)
        const last = end + n * (i ? 0.05 : 0.07)
        const cut = run('cl-round', i ? last : end, i ? 1.1 : 0.01, IO)
        return (
          <div key={`${i}-${n}`}>
            <div className="cl-left" style={{ top: 0, ['--dy' as string]: px(24), ...show(from + 0.12, from + FLY + 0.05, 0.45) }}>
              {/* A shirt carries the number itself. */}
              {src && <b className="cl-no">{p.number ?? ''}</b>}
              <div style={{ position: 'absolute', top: px(772), width: px(600) }}><Txt l={l} text={p.name} w={600} max={76} lines={p.name.length > 15 ? 2 : 1} style={{ fontWeight: 800 }} />{formed && <div style={{ fontSize: px(42), fontWeight: 600, marginTop: px(12) }}>{position(at)}</div>}</div>
            </div>
            <div data-plate className="cl-plate" style={{ left: px(x - W / at.n / 2), width: px(W / at.n), top: px(y + 62 * k), ...show(land, off, 0.35) }}><Txt l={l} text={`${p.number ?? ''} ${initial(p.name)}`.trim()} w={Math.min(300, W / at.n - 34)} max={32 * Math.max(k, 0.75)} /></div>
            <div data-figure className="cl-fig" style={{
              ['--big' as string]: place(84, 300, 2.4), ['--from' as string]: place(-50, 320, 1.95), ['--spot' as string]: place(x - 90 * k, y - 112 * k, k), ['--fin' as string]: place(f.x, f.y, f.d / 180),
              animation: [run('cl-enter', from, 0.7, OUT, 'both'), run('cl-fly', from + FLY, 0.75, IO), run('cl-hop', from + FLY, 0.75, 'linear'),
                ...(i ? [run('cl-settle', last, 1.3, IO)] : [run('cl-gone', off, 0.6, IO), run('cl-back', last + 0.6, 0.7)])].join(', '),
            }}>
              <i className="cl-disc" style={{ background: mix(l.design === 'maidan' ? l.fg : l.bg, l.design === 'maidan' ? l.bg : l.fg, 0.12), ...show(i ? last + 0.3 : end, undefined, i ? 0.8 : 0.01) }} />
              <div className="cl-pic" style={{ animation: cut }}>{src ? <img data-photo src={src} alt="" /> : <Shirt no={p.number} kit={kit} />}</div>
            </div>
          </div>)
      }))}
    </div>)
}

const FX = 72, FY = 244, FW = 1776, FH = 650
/** The last screen's place in Maidan: home from the left, attacking right, so its right side is at the bottom. d: the photo's diameter. */
function fieldSpot(p: Spot, away: boolean) {
  const a = 0.055 + (0.385 * p.row) / (p.rows - 1)
  const d = Math.min(92, FH / p.n - 46)
  return { x: FX + FW * (away ? 1 - a : a) - d / 2, y: FY + FH * (away ? 1 - p.u : p.u) - d / 2 - 18, d }
}
const LIST_TOP = 300
const rowOf = (s: LineupSide) => Math.min(52, 572 / Math.max(s.starters.length, 1))
const listSpot = (s: LineupSide, n: number, away: boolean) => ({ x: away ? 1030 : 72, y: LIST_TOP + n * rowOf(s) + 3, d: rowOf(s) - 6 })

const Bench = ({ l, s, h, style }: { l: Look; s: LineupSide; h: number; style: CSSProperties }) => {
  const list = s.bench.map((p) => `${p.number ?? ''} ${p.name}`.trim())
  return list.length ? <div data-bench className="cl-para" style={{ position: 'absolute', width: px(820), margin: 0, fontSize: px(paraSize(l, list.join(', ').length + 7, 820, h, 30)), ...style }}>Bench: {list.map((x, i) => <span key={i}><span style={{ whiteSpace: 'nowrap' }}>{x}</span>{i < list.length - 1 && ', '}</span>)}</div> : null
}
const Heading = () => <h1 style={{ position: 'absolute', right: px(72), top: px(64), fontSize: px(64) }}>Line-ups</h1>

/** Maidan's last screen: both Teams on one pitch. The photos come from the figures. */
const Field = ({ l, both }: { l: Look; both: { home: LineupSide; away: LineupSide } }) => {
  const c = FX + FW / 2, q = FY + FH / 2
  return <>
    <svg className="cl-art" viewBox="0 0 1920 1080" aria-hidden="true"><rect x={FX} y={FY} width={FW} height={FH} /><path d={`M${c} ${FY}v${FH}M${FX} ${q - 195}h266v390h-266M${FX + FW} ${q - 195}h-266v390h266`} /><circle cx={c} cy={q} r="110" /></svg>
    <Heading />
    {[both.home, both.away].map((s, i) => <div key={i}>
      <Txt l={l} text={s.name} w={850} max={44} style={{ position: 'absolute', top: px(184), [i ? 'right' : 'left']: px(72), fontWeight: 700 }} />
      {spotsOf(s).spots.map((p, n) => { const f = fieldSpot(p, !!i), w = Math.min(230, (FW * 0.385) / (p.rows - 1)); const who = s.starters[n]!
        return <div key={n} data-end className="cl-end-name" style={{ left: px(f.x + f.d / 2 - w / 2), width: px(w), top: px(f.y + f.d + 5) }}><Txt l={l} text={`${who.number ?? ''} ${who.name.split(/\s+/)[0]}`.trim()} w={w - 18} max={30} /></div> })}
      <Bench l={l} s={s} h={118} style={{ top: px(918), [i ? 'right' : 'left']: px(72), textAlign: i ? 'right' : 'left' }} />
    </div>)}
  </>
}

/** Two lists, home at the left, each name beside its photo. */
const Lists = ({ l, both }: { l: Look; both: { home: LineupSide; away: LineupSide } }) => <>
  <Heading /><i style={{ position: 'absolute', left: px(959), top: px(220), width: px(2), height: px(790), background: 'var(--line)' }} />
  {[both.home, both.away].map((s, i) => { const x = i ? 1030 : 72, r = rowOf(s)
    return <div key={i}>
      <div style={{ position: 'absolute', left: px(x), top: px(206) }}><Bar l={l} kit={s.kit} /><Txt l={l} text={s.name} w={810} max={46} style={{ marginTop: px(14), fontWeight: 800 }} /></div>
      {s.starters.map((p, n) => <div key={n} data-end className="cl-row" style={{ position: 'absolute', left: px(x + 66), top: px(LIST_TOP + n * r), height: px(r), fontSize: px(r * 0.73) }}><b style={{ width: px(64) }}>{p.number ?? ''}</b><Txt l={l} text={p.name} w={670} max={r * 0.73} style={{ fontWeight: 600 }} /></div>)}
      <Bench l={l} s={s} h={150} style={{ left: px(x), top: px(LIST_TOP + s.starters.length * r + 16) }} />
    </div> })}
</>
