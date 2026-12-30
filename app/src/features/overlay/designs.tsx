import { useState, type CSSProperties, type ReactNode } from 'react'
import { clockText, reachedLimit, serverNow } from '../../domain/clock'
import { formatDate, inZone } from '../../domain/format'
import { DEFAULT_LAYOUT, teamLogoUrl, logoUrl, type Design, type LineupSide, type OverlayGoal, type OverlayMoment, type OverlayState, type OverlayTeam } from '../../domain/overlay'
import { contrast, darken, inkFor, mix } from '../../ui/brand'
import { Ads, bugLines, elapsedMs, look, periodLabel } from './parts'
import './designs.css'

// The four designs an Organiser may choose for the stream (0087): Broadcast, Light, Team colours and Glass. Every size is a pixel of a 1920 x 1080 frame,
// written with px(), so a screen scales with its box. Colours are the Tournament's own and the kits'; every ink is measured against its fill.
const px = (n: number) => `calc(${n} * var(--p))`
const NEWS_MS = 10_000
const TURN_MS = 10_000

type Team = OverlayTeam & { name: string }
type Part = 'score_bug' | 'break' | 'starting_soon' | 'lineups' | 'news'

/** What is being announced: a goal, a card, or one Team's substitutions. */
export type News = { side: 'home' | 'away'; minute: number; at: string } & ({ kind: 'goal'; goal: OverlayGoal } | { kind: 'card'; card: OverlayMoment } | { kind: 'sub'; subs: OverlayMoment[] })

/** The news of the last 10 seconds, from when the server heard of it: a goal before anything else, then the newest; one Team's substitutions are shown together. */
export function newsNow(state: OverlayState): News | null {
  const now = serverNow().getTime()
  const latest = <T extends { at: string | null }>(l: T[] | undefined) => (l ?? []).filter((x) => x.at && now - Date.parse(x.at) < NEWS_MS).sort((a, b) => Date.parse(b.at!) - Date.parse(a.at!))
  const goal = latest(state.match?.goals)[0]
  if (goal) return { kind: 'goal', side: goal.side, minute: goal.minute, at: goal.at!, goal }
  const moments = latest(state.match?.moments)
  const m = moments[0]
  if (!m) return null
  const base = { side: m.side, minute: m.minute, at: m.at }
  return m.kind === 'card' ? { ...base, kind: 'card', card: m } : { ...base, kind: 'sub', subs: moments.filter((x) => x.kind === 'sub' && x.side === m.side).slice(0, 5).reverse() }
}

/** The colours one design draws with. Glass sits on the live picture, so its panels are navy at 82%, measured over a white picture. */
function theme(state: OverlayState, design: Design) {
  const { t, primary, secondary, bar } = look(state)
  const base = bar.fill ?? primary
  const dark = bar.text === t.white
  const glass = mix(t.white, t.navy, 0.82)
  const on = (fill: string) => inkFor([fill], 32, t)
  /** The second brand colour where it reads on `fill`, else the plain ink. */
  const accent = (fill: string) => (contrast(secondary, fill) >= 3 ? secondary : on(fill).text)
  const kit = (c: string | null | undefined) => {
    const k = c && /^#[0-9a-f]{6}$/i.test(c) ? c.toLowerCase() : base
    const r = on(k)
    return { fill: r.fill ?? k, ink: r.text }
  }
  const second = on(secondary)
  // Team colours: the score's box is white, or navy when a kit is so light that the two would run together.
  const plate = (kits: (string | null | undefined)[]) => (kits.some((c) => contrast(kit(c).fill, t.white) < 1.6) ? [t.navy, t.white] : [t.white, t.navy]) as [string, string]
  const panel = design === 'light' ? t.white : design === 'glass' ? glass : base
  return { t, design, base, dark, deep: dark ? darken(base, 0.45) : base, on, accent, kit, plate, second: { fill: second.fill ?? secondary, ink: second.text },
    panel, ink: on(panel).text, panelCss: design === 'glass' ? `${t.navy}d1` : panel }
}
type Theme = ReturnType<typeof theme>

/** Text that keeps to its box: the size drops with the length (a capital of the condensed face is about half as wide as it is tall). */
const fit = (text: string, width: number, max: number, lines = 1) => px(Math.max(16, Math.min(max, (width * lines * (lines > 1 ? 0.8 : 1)) / (Math.max(text.length, 1) * 0.52))))
const Fit = ({ text, w, max, lines = 1, style }: { text: string; w: number; max: number; lines?: number; style?: CSSProperties }) =>
  <span data-fit className="ovd-caps" style={{ fontSize: fit(text, w, max, lines), maxWidth: px(w), ...(lines === 1 ? { whiteSpace: 'nowrap', overflowX: 'clip', textOverflow: 'ellipsis' } : {}), ...style }}>{text}</span>

/** A Team's logo, or a shield in its kit colour with its code. */
function Crest({ team, size, th }: { team: OverlayTeam; size: number; th: Theme }) {
  const src = teamLogoUrl(team.logo_path)
  const [bad, setBad] = useState<string | null>(null)
  if (src && bad !== src) return <img src={src} alt="" style={{ width: px(size), height: px(size), objectFit: 'contain' }} onError={() => setBad(src)} />
  const k = th.kit(team.kit)
  return (
    <svg viewBox="0 0 100 115" aria-hidden="true" style={{ width: px(size), height: px(size), flex: 'none' }}>
      <path d="M50 3 95 14V62Q92 96 50 112 8 96 5 62V14Z" fill={k.fill} stroke={k.ink} strokeWidth="4" />
      <text x="50" y="68" textAnchor="middle" fontSize={team.code.length > 3 ? 27 : 34} fontWeight="800" fill={k.ink}>{team.code}</text>
    </svg>)
}
const Logo = ({ state, size }: { state: OverlayState; size: number }) => {
  const path = state.branding?.logo_path
  return path ? <img src={logoUrl(path)} alt="" style={{ height: px(size), width: 'auto' }} onError={(e) => (e.currentTarget.style.display = 'none')} /> : null
}
const Ball = ({ size, ink, fill }: { size: number; ink: string; fill: string }) => (
  <svg viewBox="-50 -50 100 100" aria-hidden="true" style={{ width: px(size), height: px(size), flex: 'none' }}><circle r="46" fill={fill} stroke={ink} strokeWidth="5" />
    <path d="M0-18 17-6 11 15-11 15-17-6Z" fill={ink} /><path d="M0-18V-44M17-6 42-14M11 15 27 37M-11 15-27 37M-17-6-42-14" stroke={ink} strokeWidth="5" /></svg>)

/** One part of a design: its own box when it is a Layer's content, the whole frame for news. */
export function Designed({ part, state, news }: { part: Part; state: OverlayState; news?: News }) {
  const design = state.layout?.design ?? 'broadcast'
  const th = theme(state, design)
  const width = part === 'score_bug' ? DEFAULT_LAYOUT.layers.score_bug.w * 19.2 : 1920
  const inside = part === 'score_bug' ? <Bug state={state} th={th} /> : part === 'lineups' ? <Lineups state={state} th={th} />
    : part === 'news' ? news && design !== 'glass' ? <Announce key={news.at} state={state} news={news} th={th} /> : null : <Board state={state} th={th} soon={part === 'starting_soon'} />
  return (
    <div data-design={design} data-part={part} className="ovd-box">
      <div className="ovd" style={{ ['--p' as string]: `calc(100cqw / ${width})`, color: th.ink }}>{inside}</div>
    </div>)
}

/** The score bug: codes on the kits, score, clock and period, then fouls and the like. In Glass the news opens under it, so the picture stays clear. */
function Bug({ state, th }: { state: OverlayState; th: Theme }) {
  const m = state.match!
  const { design } = th
  const ms = elapsedMs(m.clock)
  const lines = bugLines(m, state, ms)
  const news = design === 'glass' ? newsNow(state) : null
  const timeUp = m.status === 'live' && m.period >= 1 && !m.clock.interval && reachedLimit(ms, m.clock.limit_ms, m.clock.added)
  const skew = design === 'teams'
  const cell = (key: string, fill: string, ink: string, children: ReactNode, data?: Record<string, string>) =>
    <span key={key} {...data} className="ovd-cell" style={{ background: fill, color: ink }}><span style={skew ? { transform: 'skewX(12deg)' } : undefined}>{children}</span></span>
  const code = (x: OverlayTeam, side: 'home' | 'away') => {
    const k = th.kit(x.kit)
    if (design === 'light' || design === 'glass') return cell(side, 'transparent', th.ink, <span className="ovd-row" style={{ gap: px(12), flexDirection: side === 'home' ? 'row' : 'row-reverse' }}>
      <i style={{ width: px(12), height: px(42), background: k.fill, outline: `${px(2)} solid ${th.ink}33` }} />{x.code}</span>, { 'data-team': side })
    return cell(side, k.fill, k.ink, x.code, { 'data-team': side })
  }
  const [scoreFill, scoreInk] = design === 'light' ? [th.base, th.on(th.base).text] : design === 'teams' ? th.plate([m.home.kit, m.away.kit]) : design === 'glass' ? ['transparent', th.accent(th.panel)] : [th.base, th.accent(th.base)]
  const [clockFill, clockInk] = design === 'teams' ? [th.second.fill, th.second.ink] : design === 'glass' ? ['transparent', th.ink] : [th.second.fill, th.second.ink]
  return (
    <div data-bug style={{ position: 'absolute', maxWidth: '100%' }}>
      <div className="ovd-row ovd-bugrow" style={{ background: th.panelCss, borderRadius: skew ? 0 : px(design === 'glass' ? 16 : 10), transform: skew ? 'skewX(-12deg)' : undefined, marginLeft: skew ? px(9) : 0, width: 'max-content' }}>
        {design === 'broadcast' && state.branding?.logo_path && <span className="ovd-cell" style={{ padding: `0 ${px(12)}` }}><Logo state={state} size={56} /></span>}
        {code(m.home, 'home')}
        {cell('score', scoreFill, scoreInk, <><b data-score>{m.score.home}</b> - <b data-score>{m.score.away}</b></>)}
        {code(m.away, 'away')}
        {cell('clock', clockFill, clockInk, <><span data-clock>{clockText(ms, m.clock.limit_ms, m.clock.added)}</span> <small data-period>{timeUp ? 'Time up' : periodLabel(m.period, m.periods)}</small></>)}
      </div>
      {lines.length > 0 && <div data-layers className="ovd-row ovd-lines" style={{ background: th.panelCss }}>{lines.map((l) => <span key={l}>{l}</span>)}</div>}
      {news && <GlassNews key={news.at} news={news} team={teamOf(m, news.side)} th={th} />}
    </div>)
}

const teamOf = (m: NonNullable<OverlayState['match']>, side: 'home' | 'away'): Team => ({ ...m[side], name: m[side].name ?? m[side].code })
const CARDS = { yellow: 'Yellow card', red: 'Red card', second_yellow: 'Second yellow card' } as const
/** The news in words, the Player's number and the name. A goal or card with nobody recorded names only the Team. */
function words(n: News): { word: string; number: number | null; name: string } {
  if (n.kind === 'goal') return { word: 'Goal', number: n.goal.own_goal ? null : n.goal.number, name: n.goal.own_goal ? 'Own goal' : n.goal.name ?? 'Goal' }
  if (n.kind === 'card') return { word: CARDS[n.card.card ?? 'yellow'], number: n.card.number, name: n.card.name ?? CARDS[n.card.card ?? 'yellow'] }
  return { word: n.subs.length > 1 ? 'Substitutions' : 'Substitution', number: null, name: '' }
}
/** A card as the referee shows it; a second yellow is a yellow in front of a red. */
const CardIcon = ({ card, size, ink }: { card: OverlayMoment['card']; size: number; ink: string }) => (
  <svg viewBox="0 0 100 110" aria-hidden="true" data-card-icon={card} style={{ width: px(size), height: px(size * 1.1), flex: 'none' }}><g stroke={ink} strokeWidth="4">
    {card === 'second_yellow' && <rect x="38" y="8" width="54" height="78" rx="6" fill="var(--kit-red)" />}
    <rect x={card === 'second_yellow' ? 10 : 20} y={card === 'second_yellow' ? 24 : 12} width={card === 'second_yellow' ? 54 : 60} height={card === 'second_yellow' ? 78 : 86} rx="6" fill={card === 'red' ? 'var(--kit-red)' : 'var(--kit-yellow)'} /></g></svg>)
const Arrow = ({ on, size, ink }: { on: boolean; size: number; ink: string }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" style={{ width: px(size), height: px(size), flex: 'none' }}><path d={on ? 'M12 3 21 13H15V21H9V13H3Z' : 'M12 21 3 11H9V3H15V11H21Z'} fill={on ? ink : 'none'} stroke={ink} strokeWidth="2" /></svg>)
/** Who comes on (a full arrow up) and who goes off (an open arrow down), a line for each substitution. */
const Subs = ({ subs, size, w, ink }: { subs: OverlayMoment[]; size: number; w: number; ink: string }) => <>{subs.map((x) => {
  const half = (on: boolean, name: string | null, number: number | null) => <span className="ovd-row" style={{ gap: px(size * 0.28), width: px(w / 2), color: ink }}>
    <Arrow on={on} size={size * 0.8} ink={ink} />{number !== null && <b style={{ fontSize: px(size), minWidth: px(size) }}>{number}</b>}<Fit text={name ?? 'Player'} w={w / 2 - size * 2.6} max={size} /></span>
  return <div key={`${x.at}${x.on_name}${x.name}`} data-sub className="ovd-row" style={{ height: px(size * 1.3) }}>{half(true, x.on_name, x.on_number)}{half(false, x.name, x.number)}</div>
})}</>

/** Glass: the news in a small panel under the score bug. */
function GlassNews({ news, team, th }: { news: News; team: Team; th: Theme }) {
  const { word, number, name } = words(news)
  return (
    <div {...{ [`data-${news.kind}`]: '' }} className="ovd-row ovd-in" style={{ marginTop: px(10), width: px(news.kind === 'sub' ? 760 : 620), boxSizing: 'border-box', padding: px(18), gap: px(18), background: th.panelCss, borderRadius: px(16), borderLeft: `${px(12)} solid ${th.kit(team.kit).fill}` }}>
      {news.kind === 'goal' ? <Ball size={58} ink={th.t.navy} fill={th.t.white} /> : news.kind === 'card' ? <CardIcon card={news.card.card} size={58} ink={th.ink} /> : null}
      <div style={{ flex: 1, minWidth: 0 }}><div className="ovd-small" style={{ color: th.accent(th.panel) }}>{word} · {team.code}{news.kind === 'sub' && ` · ${news.minute}′`}</div>
        {news.kind === 'sub' ? <Subs subs={news.subs} size={36} w={710} ink={th.ink} /> : <Fit text={number === null ? name : `${number} ${name}`} w={390} max={44} />}</div>
      {news.kind !== 'sub' && <b style={{ fontSize: px(44) }}>{news.minute}′</b>}
    </div>)
}

/** The news across the bottom of the picture, for 10 seconds. */
function Announce({ state, news, th }: { state: OverlayState; news: News; th: Theme }) {
  const team = teamOf(state.match!, news.side)
  const k = th.kit(team.kit)
  const { design, t } = th
  const { word, number, name } = words(news)
  const goal = news.kind === 'goal'
  const data = { [`data-${news.kind}`]: '' }
  if (design === 'teams') return (
    <div {...data} className="ovd-in" style={{ position: 'absolute', left: px(-40), right: px(-40), bottom: px(80), padding: `${px(goal ? 20 : 24)} 0`, transform: 'skewY(-2deg)', background: k.fill, color: k.ink, borderTop: `${px(8)} solid ${t.white}` }}>
      <div className="ovd-row" style={{ padding: `0 ${px(110)}`, gap: px(40) }}>
        {number !== null && <b style={{ fontSize: px(goal ? 220 : 150), lineHeight: 1 }}>{number}</b>}
        <div style={{ flex: 1, minWidth: 0 }}><Fit text={`${team.name} · ${news.minute}′`} w={900} max={36} />
          {news.kind === 'sub' ? <Subs subs={news.subs} size={50} w={1240} ink={k.ink} /> : <Fit text={name} w={900} max={goal ? 112 : 84} />}</div>
        {goal ? <b className="ovd-caps" style={{ fontSize: px(210), lineHeight: 1 }}>Goal!</b>
          : <span className="ovd-row" style={{ gap: px(28) }}><Fit text={word} w={news.kind === 'sub' ? 330 : 420} max={56} />{news.kind === 'card' && <CardIcon card={news.card.card} size={130} ink={k.ink} />}</span>}
      </div>
    </div>)
  return (
    <div {...data} className="ovd-in ovd-strap" style={{ left: px(110), right: px(110), bottom: px(76), minHeight: px(190), background: th.panelCss, borderRadius: px(design === 'light' ? 18 : 0), borderBottom: `${px(8)} solid ${th.second.fill}` }}>
      <span className="ovd-mid" style={{ width: px(210), background: k.fill, color: k.ink, fontSize: px(130) }}>{number ?? <Crest team={team} size={130} th={th} />}</span>
      <div style={{ flex: 1, minWidth: 0, padding: `${px(20)} ${px(44)}`, alignSelf: 'center' }}>
        <Fit text={`${news.kind === 'sub' ? `${word} · ` : ''}${team.name} · ${news.minute}′`} w={960} max={34} style={{ color: th.accent(th.panel) }} />
        {news.kind === 'sub' ? <Subs subs={news.subs} size={52} w={1380} ink={th.ink} /> : <Fit text={name} w={goal ? 960 : 860} max={88} />}</div>
      {goal && <span className="ovd-mid" style={{ padding: `0 ${px(44)}`, gap: px(24), background: th.second.fill, color: th.second.ink, fontSize: px(110) }}><Ball size={84} ink={t.navy} fill={t.white} />GOAL!</span>}
      {news.kind === 'card' && <span className="ovd-mid" style={{ padding: `0 ${px(44)}`, gap: px(24) }}><Fit text={word} w={360} max={50} /><CardIcon card={news.card.card} size={130} ink={th.ink} /></span>}
    </div>)
}

/** The back of a whole-frame screen; Glass has none, the live picture stays. */
function backdrop(th: Theme, home?: OverlayTeam, away?: OverlayTeam): CSSProperties {
  if (th.design === 'light') return { background: `linear-gradient(135deg, ${th.t.white}, ${mix(th.t.white, th.base, 0.14)})` }
  if (th.design === 'broadcast') return { background: `linear-gradient(140deg, ${th.base}, ${th.deep})` }
  if (th.design === 'teams' && home && away) return { background: `linear-gradient(100deg, ${th.kit(home.kit).fill} 49.8%, ${th.t.white} 49.8% 50.2%, ${th.kit(away.kit).fill} 50.2%)` }
  return {}
}

/** Match day before kick-off; half-time, break or full time with the scorers after it. The Sponsors' ads keep their place under the score. */
function Board({ state, th, soon }: { state: OverlayState; th: Theme; soon: boolean }) {
  const { design, t } = th
  const m = state.match
  const f = state.next_fixture
  const at = f?.kickoff_at ? inZone(f.kickoff_at) : null
  const teams = soon ? f && ([
    { code: f.home, name: f.home_name ?? f.home, kit: f.home_kit ?? null, logo_path: f.home_logo }, { code: f.away, name: f.away_name ?? f.away, kit: f.away_kit ?? null, logo_path: f.away_logo }] as [Team, Team])
    : m && ([m.home, m.away].map((x) => ({ ...x, name: x.name ?? x.code })) as [Team, Team])
  const word = soon ? 'Starting soon' : m?.status === 'finished' ? 'Full time' : m?.clock.interval && m.periods === 2 && m.period === 1 ? 'Half-time' : 'Break'
  const label = soon ? f?.label : m?.label
  const when = soon ? [at ? `${formatDate(at.date)} · ${at.time} Nepal time` : f ? 'Time to be announced' : '', f?.venue ?? ''].filter(Boolean) : []
  const ads = soon ? [] : state.ads ?? []
  const head = design === 'light' ? th.base : th.panel
  const kitInk = (i: number) => (design === 'teams' && teams ? th.kit(teams[i]!.kit).ink : th.ink)
  const side = (i: 0 | 1) => {
    const x = teams![i]
    const goals = soon ? [] : (m?.goals ?? []).filter((g) => g.side === (i ? 'away' : 'home'))
    // Up to five lines, four above an ad; the rest are counted, so a big win still fits.
    const most = ads.length ? 4 : 5
    const shown = goals.length > most ? goals.slice(0, most - 1) : goals
    return (
      <div data-side={i ? 'away' : 'home'} className="ovd-side" style={{ width: px(600), color: kitInk(i), ...(design === 'light' ? { background: t.white, borderTop: `${px(14)} solid ${th.kit(x.kit).fill}`, borderRadius: px(22), boxShadow: `0 ${px(16)} ${px(50)} ${t.navy}2e` } : {}) }}>
        <Crest team={x} size={soon ? 260 : ads.length ? 110 : 180} th={th} />
        <Fit text={x.name} w={540} max={soon ? 68 : 56} lines={2} />
        {shown.length > 0 && <div className="ovd-goals">{shown.map((g, n) => <div key={n}>{g.own_goal ? 'Own goal' : g.name ?? 'Goal'} <b>{g.minute}′</b></div>)}{goals.length > shown.length && <div>and {goals.length - shown.length} more</div>}</div>}
      </div>)
  }
  return (
    <div className="ovd-board" style={{ ...backdrop(th, teams?.[0], teams?.[1]), ...(design === 'glass' ? { inset: `${px(30)} ${px(130)}`, background: th.panelCss, borderRadius: px(26) } : { inset: 0 }) }}>
      <header className="ovd-row" style={{ justifyContent: 'space-between', padding: `${px(26)} ${px(70)}`, ...(design === 'teams' || design === 'glass' ? {} : { background: head, color: th.on(head).text, borderBottom: `${px(8)} solid ${th.second.fill}` }) }}>
        <div style={design === 'teams' ? { background: t.white, color: t.navy, padding: `${px(8)} ${px(36)}` } : undefined}>
          {label && <div className="ovd-small" style={{ color: design === 'teams' ? t.navy : th.accent(head) }}>{label}</div>}
          <div data-scene={soon ? 'starting_soon' : 'break'} className="ovd-caps" style={{ fontSize: px(66) }}>{word}</div>
        </div>
        <Logo state={state} size={110} />
      </header>
      {teams && <div className="ovd-row ovd-versus">
        {side(0)}
        <div className="ovd-mid" style={{ flex: 1, flexDirection: 'column' }}>
          <div className="ovd-row ovd-score" style={{ fontSize: px(soon ? 150 : 210), ...(design === 'teams' && teams ? { background: th.plate([teams[0].kit, teams[1].kit])[0], color: th.plate([teams[0].kit, teams[1].kit])[1], padding: `0 ${px(28)}` } : { color: soon ? th.accent(th.panel) : th.ink }) }}>
            {soon ? 'VS' : <><span data-score>{m!.score.home}</span><i>-</i><span data-score>{m!.score.away}</span></>}</div>
          {!soon && m?.pens && <div data-pens className="ovd-pens" style={{ background: th.second.fill, color: th.second.ink }}>{m.pens.home}-{m.pens.away} on penalties</div>}
        </div>
        {side(1)}
      </div>}
      {ads.length > 0 && <div className="ovd-mid" style={{ ['--u' as string]: px(7.4), paddingBottom: px(36) }}><Ads paths={ads} /></div>}
      {when.length > 0 && <div data-kickoff className="ovd-when"><span style={design === 'teams' ? { background: t.navy, color: t.white } : undefined}>{when.map((x) => <span key={x} style={{ display: 'block' }}>{x}</span>)}</span></div>}
    </div>)
}

/** Where each starter stands: u across the pitch (0 left to 1 right, facing the far goal) and d up it (0 own goal, 1 the last row). Starters come in row order; No. 2 plays on the right. */
function spots(l: LineupSide) {
  const edge = (n: number) => (n === 2 ? 0.32 : n === 3 ? 0.16 : 0.1)
  const rows = l.formation ? [1, ...l.formation.split('-').map(Number)] : []
  if (!rows.length || rows.reduce((a, b) => a + b, 0) !== l.starters.length) return null
  return rows.flatMap((n, r) => Array.from({ length: n }, (_, j) => ({ p: l.starters[rows.slice(0, r).reduce((a, b) => a + b, 0) + j]!, gk: r === 0, d: r / (rows.length - 1), of: n,
    // Two stand closer in than three, so in 4-2-3-1 the rows do not line up behind each other.
    u: n === 1 ? 0.5 : 1 - (edge(n) + (j * (1 - 2 * edge(n))) / (n - 1)) })))
}

const Pitch = ({ w, h, ink }: { w: number; h: number; ink: string }) => (
  <g fill="none" stroke={ink} strokeWidth="4"><rect x="2" y="2" width={w - 4} height={h - 4} /><path d={`M0 ${h / 2}H${w}`} /><circle cx={w / 2} cy={h / 2} r={w * 0.13} />
    {[0, 1].map((b) => <g key={b} transform={b ? `translate(0 ${h}) scale(1 -1)` : ''}><rect x={w * 0.2} y="2" width={w * 0.6} height={h * 0.155} /><rect x={w * 0.36} y="2" width={w * 0.28} height={h * 0.055} /></g>)}</g>)
/** A short name for the pitch: the surname with the first initial. The lists beside it keep the whole name. */
const short = (name: string) => {
  const w = name.trim().split(/\s+/)
  return w.length > 1 ? `${[...w[0]!][0]}. ${w.at(-1)}` : name
}

/** The line-ups. Light shows both Teams on one pitch; the others show one Team at a time, 10 seconds each. A Team with no formation is listed instead. */
function Lineups({ state, th }: { state: OverlayState; th: Theme }) {
  const [from] = useState(() => serverNow().getTime())
  const l = state.lineups
  if (!l) return null
  if (th.design === 'light') return <BothLineups state={state} l={l} th={th} />
  const which = Math.floor(Math.max(0, serverNow().getTime() - from) / TURN_MS) % 2 ? 'away' : 'home'
  const s = l[which]
  const { design, t } = th
  const k = th.kit(s.kit)
  const back = design === 'teams' ? k.fill : th.panel
  const ink = design === 'teams' ? k.ink : th.ink
  const green = design === 'broadcast'
  // The pitch: its left, top, width and height in the frame, and how much narrower its far end is.
  const [X, Y, W, H, far] = green ? [740, 60, 1130, 970, 0.7] : [780, 50, 1080, 980, 1]
  const at = (u: number, d: number) => {
    const y = 0.9 - d * 0.74
    const wide = far + (1 - far) * y
    return { x: X + W / 2 + (u - 0.5) * W * wide, y: Y + y * H }
  }
  const list = spots(s)
  const num = (gk: boolean) => (design === 'teams' ? null : gk ? th.second : k)
  return (
    <div data-scene="lineups" data-lineup={which} key={which} style={{ position: 'absolute', inset: 0, color: ink, ...(design === 'glass' ? {} : { background: green ? `linear-gradient(140deg, ${th.base}, ${th.deep})` : k.fill }) }}>
      <div className="ovd-in" style={{ position: 'absolute', left: px(60), top: px(50), width: px(640), ...(design === 'glass' ? { background: th.panelCss, borderRadius: px(24), padding: px(36), boxSizing: 'border-box', bottom: px(50) } : {}) }}>
        <TeamPanel s={s} th={th} accent={th.accent(back)} w={design === 'glass' ? 560 : 640} />
      </div>
      {list ? <>
        <svg viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true" className={green ? 'ovd-pitch' : ''} style={{ position: 'absolute', left: px(X), top: px(Y), width: px(W), height: px(H), ...(design === 'glass' ? { background: th.panelCss, borderRadius: px(24) } : {}) }}>
          {green ? <><path className="ovd-grass" d="M150 0H850L1000 1000H0Z" />
            <g fill="none" stroke={t.white} strokeWidth="3" opacity=".75"><path d="M150 0H850L1000 1000H0Z" /><path d="M78 480H922" /><ellipse cx="500" cy="480" rx="120" ry="80" /><path d="M285 0 268 130H732L715 0M200 1000 222 850H778L800 1000M400 0 395 45H605L600 0M365 1000 372 945H628L635 1000" /></g></>
            : <g opacity={0.4}><Pitch w={1000} h={1000} ink={ink} /></g>}
        </svg>
        {list.map(({ p, gk, u, d, of }, i) => {
          const c = at(u, d)
          const n = num(gk)
          const w = of > 4 ? 200 : 236
          return (
            <div key={i} data-spot className="ovd-spot ovd-in" style={{ left: px(c.x - w / 2), top: px(c.y - 62), width: px(w) }}>
              {n ? <b className="ovd-num" style={{ background: n.fill, color: n.ink, borderColor: t.white }}>{p.number ?? ''}</b> : <b style={{ fontSize: px(84), lineHeight: 0.95, ...(gk ? { color: th.accent(k.fill) } : {}) }}>{p.number ?? ''}</b>}
              <Fit text={short(p.name)} w={w - 24} max={28} style={{ background: t.navy, color: t.white, padding: `${px(3)} ${px(12)}` }} />
            </div>)
        })}
      </> : <NameList s={s} style={{ left: px(800), top: px(90), width: px(1040), ...(design === 'glass' ? { background: th.panelCss, borderRadius: px(24), padding: px(40), boxSizing: 'border-box' } : {}) }} accent={th.accent(back)} />}
    </div>)
}

/** The starters in a list, for a Team with no formation. */
const NameList = ({ s, accent, style }: { s: LineupSide; accent: string; style: CSSProperties }) => {
  const size = Math.min(56, 620 / Math.max(s.starters.length, 1))
  return <div data-names style={{ position: 'absolute', ...style }}>{s.starters.map((p, i) => <div key={i} className="ovd-row" style={{ height: px(size * 1.45), gap: px(24) }}><b style={{ width: px(90), fontSize: px(size), color: accent }}>{p.number ?? ''}</b><Fit text={p.name} w={820} max={size} /></div>)}</div>
}

function TeamPanel({ s, th, accent, w }: { s: LineupSide; th: Theme; accent: string; w: number }) {
  // The bench shares what height is left; 14 names still fit.
  const row = Math.min(48, 560 / Math.max(s.bench.length, 1))
  return <>
    <div className="ovd-small" style={{ color: accent }}>Starting line-up</div>
    <div className="ovd-row" style={{ gap: px(22), margin: `${px(16)} 0 ${px(22)}` }}><Crest team={s} size={120} th={th} /><Fit text={s.name} w={w - 145} max={56} lines={2} /></div>
    {s.formation && <b data-formation style={{ display: 'inline-block', fontSize: px(56), lineHeight: 1.15, padding: `0 ${px(24)}`, background: th.second.fill, color: th.second.ink }}>{s.formation}</b>}
    {s.bench.length > 0 && <><div className="ovd-small" style={{ color: accent, margin: `${px(24)} 0 ${px(8)}` }}>Substitutes</div>
      {s.bench.map((p, i) => <div key={i} className="ovd-row" style={{ height: px(row), gap: px(16) }}><b style={{ width: px(56), fontSize: px(row * 0.7), color: accent }}>{p.number ?? ''}</b><Fit text={p.name} w={w - 80} max={row * 0.7} /></div>)}</>}
  </>
}

/** Light: both Teams on one wide pitch, home from the left, with their benches at the sides. */
function BothLineups({ state, l, th }: { state: OverlayState; l: NonNullable<OverlayState['lineups']>; th: Theme }) {
  const [X, Y, W, H] = [350, 176, 1220, 850]
  const { t } = th
  const one = (s: LineupSide, away: boolean) => {
    const k = th.kit(s.kit)
    const list = spots(s)
    const accent = th.accent(t.white)
    return <div key={s.code} data-lineup={away ? 'away' : 'home'}>
      <div className="ovd-in ovd-both" style={{ left: px(away ? X + W + 25 : 25), top: px(Y) }}>
        <Crest team={s} size={110} th={th} />
        <Fit text={s.name} w={295} max={38} lines={2} />
        {s.formation && <b data-formation style={{ fontSize: px(42), padding: `0 ${px(18)}`, background: k.fill, color: k.ink, border: `${px(2)} solid ${k.ink}` }}>{s.formation}</b>}
        {s.bench.length > 0 && <div style={{ width: '100%', textAlign: 'left' }}><div className="ovd-small" style={{ color: accent }}>Substitutes</div>
          {s.bench.map((p, i) => <div key={i} className="ovd-row" style={{ height: px(Math.min(38, 480 / s.bench.length)), gap: px(10) }}><b style={{ width: px(38), fontSize: px(24) }}>{p.number ?? ''}</b><Fit text={p.name} w={245} max={25} /></div>)}</div>}
      </div>
      {list ? list.map(({ p, gk, u, d }, i) => {
        const dx = (0.05 + d * 0.375) * W
        const x = away ? X + W - dx : X + dx
        // Home attacks to the right, so its right side is at the bottom of the picture.
        const y = Y + H * (away ? 0.96 - u * 0.92 : 0.04 + u * 0.92)
        const n = gk ? th.second : k
        return <div key={i} data-spot className="ovd-spot ovd-in" style={{ left: px(x - 75), top: px(y - 44), width: px(150) }}>
          <b className="ovd-num ovd-num-s" style={{ background: n.fill, color: n.ink, borderColor: t.white }}>{p.number ?? ''}</b>
          <Fit text={short(p.name)} w={134} max={23} style={{ background: t.white, color: t.navy, padding: `${px(1)} ${px(8)}` }} /></div>
      }) : <div style={{ position: 'absolute', left: px(away ? X + W / 2 + 30 : X + 30), top: px(Y + 40), width: px(W / 2 - 60), background: t.white, padding: px(16), boxSizing: 'border-box' }}>
        {s.starters.map((p, i) => <div key={i} className="ovd-row" style={{ height: px(Math.min(60, 720 / s.starters.length)), gap: px(16) }}><b style={{ width: px(56), fontSize: px(34) }}>{p.number ?? ''}</b><Fit text={p.name} w={410} max={34} /></div>)}</div>}
    </div>
  }
  return (
    <div data-scene="lineups" style={{ position: 'absolute', inset: 0, ...backdrop(th) }}>
      <header className="ovd-row" style={{ height: px(140), boxSizing: 'border-box', padding: `0 ${px(60)}`, justifyContent: 'space-between', background: th.base, color: th.on(th.base).text, borderBottom: `${px(8)} solid ${th.second.fill}` }}>
        <span className="ovd-caps" style={{ fontSize: px(66) }}>Line-ups</span>
        <span className="ovd-row" style={{ gap: px(24) }}>{state.match?.label && <span className="ovd-small">{state.match.label}</span>}<Logo state={state} size={100} /></span>
      </header>
      <svg viewBox={`0 0 ${W} ${H}`} aria-hidden="true" style={{ position: 'absolute', left: px(X), top: px(Y), width: px(W), height: px(H) }}>
        <rect className="ovd-grass" width={W} height={H} rx="14" /><g transform={`translate(${W} 0) rotate(90)`} opacity=".75"><Pitch w={H} h={W} ink={t.white} /></g></svg>
      {one(l.home, false)}
      {one(l.away, true)}
    </div>)
}
