import { Component, useEffect, useState, type ReactNode } from 'react'
import { useParams } from 'react-router'
import { clockText, reachedLimit, serverNow, syncClock } from '../../domain/clock'
import { formatDate, inZone } from '../../domain/format'
import { DEFAULT_LAYOUT, fullScreen, layerHeight, logoUrl, placeOf, watchOverlay, type LayerKey, type Layout, type LineupSide, type OverlayState } from '../../domain/overlay'
import { inkFor, textColours, token } from '../../ui/brand'
import { Designed, newsNow } from './designs'
import { Ads, bugLines, elapsedMs, FONT, look, periodLabel, PX, SIZE, type Match } from './parts'

/** A render error on stream shows nothing, not the app's crash screen. */
class Quiet extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}

/** The Overlay route's element. */
export function OverlayPage() {
  return <Quiet><Overlay /></Quiet>
}

/** How long "Full time" stays on the stream; then the Overlay is clear until another Match goes on the stream. */
const FULL_TIME = 2 * 60_000

/** The scene on air. A finished Match shows only "Full time", whatever scene was picked by hand, from its whistle (the clock's anchor) or from `endedAt`, when this page heard of it. */
function sceneNow(state: OverlayState, endedAt: number): NonNullable<OverlayState['scene']> {
  const m = state.match
  // The scene is derived in the database; a state with no scene (before 0048) is the score bug.
  if (m?.status !== 'finished') return state.scene ?? 'score_bug'
  const ended = Math.max(endedAt, Date.parse(m.clock.anchor_at ?? '') || 0)
  return serverNow().getTime() < ended + FULL_TIME ? 'break' : 'none'
}

/** /overlay/:key: the stream page for OBS or PRISM. Transparent, no controls; it never shows an error, it just keeps the last state. */
export function Overlay() {
  const { key = '' } = useParams()
  const [state, setState] = useState<OverlayState | null>(null)
  const [, tick] = useState(0)
  // When this page saw its Match finish: Finish match can come minutes after the whistle.
  const [endedAt, setEndedAt] = useState(0)

  useEffect(() => {
    let last: OverlayState['match'] = null
    const els = [document.documentElement, document.body]
    const before = els.map((e) => e.style.background)
    els.forEach((e) => (e.style.background = 'transparent'))
    void syncClock()
    const timer = setInterval(() => tick((n) => n + 1), 250)
    const resync = setInterval(() => void syncClock(), 60_000)
    const stop = watchOverlay(key, (s) => {
      if (s.match?.status === 'finished' && last && last.id === s.match.id && last.status !== 'finished') setEndedAt(serverNow().getTime())
      last = s.match
      setState(s)
    })
    return () => {
      els.forEach((e, i) => (e.style.background = before[i] ?? ''))
      clearInterval(timer)
      clearInterval(resync)
      stop()
    }
  }, [key])

  if (!state) return null
  const shown = shownLayers(state, sceneNow(state, endedAt))
  if (!shown.length) return null
  const news = state.layout?.design && shown.includes('score_bug') ? newsNow(state) : null
  return <Stage>{shown.map((k) => <LayerBox key={k} layer={boxOf(k)} layout={state.layout}>{layerNode(k, state, state.layout)}</LayerBox>)}{news && <Designed part="news" state={state} news={news} />}</Stage>
}

/** The full-frame box the Layers are placed in (the Overlay page; the editor has its own 16:9 stage). */
function Stage({ children }: { children: ReactNode }) {
  return <div style={{ position: 'fixed', inset: 0, overflow: 'hidden' }}>{children}</div>
}

/**
 * A Layer's box: at its saved place on the stage, its height fixed by its aspect ratio. Everything inside is sized in --u, 1 of 100 parts of the
 * design width, so the Layer scales with the box (at its default size 1 unit is 1% of the stage height, the 1080p sizes of 7.2 to 7.4).
 */
export function LayerBox({ layer, layout, children, ...rest }: { layer: LayerKey; layout?: Layout | null; children?: ReactNode } & React.HTMLAttributes<HTMLDivElement>) {
  // A design's break, line-ups and starting-soon screens fill the frame; only hiding them is the Organiser's.
  const p = fullScreen(layout, layer) ? { x: 0, y: 0, w: 100 } : placeOf(layout, layer)
  const d = DEFAULT_LAYOUT.layers[layer]
  const { style, ...more } = rest
  return (
    <div data-layer={layer} {...more} style={{
      position: 'absolute', left: `${p.x}%`, top: `${p.y}%`, width: `${p.w}%`, height: `${fullScreen(layout, layer) ? 100 : layerHeight(layer, p.w)}%`, containerType: 'inline-size',
      // 100cqw is this box's width; the design width d.w (% of the stage width) is d.w * 9 / 16 units of 1% of the stage height.
      ['--u' as string]: `calc(100cqw / ${(d.w * 16) / 9})`, ...style,
    }}>{children}</div>
  )
}

/** Which Layers a scene shows: the scene's own, the ticker under the score bug, and the pop-up in every scene. */
export type SceneLayer = LayerKey | 'lineups'
export const sceneLayers = (scene: NonNullable<OverlayState['scene']>): SceneLayer[] =>
  scene === 'score_bug' ? ['score_bug', 'ticker', 'popup'] : scene === 'break' ? ['break', 'popup'] : scene === 'starting_soon' ? ['starting_soon', 'popup']
    : scene === 'lineups' ? ['lineups', 'popup'] : ['popup']
/** The line-ups are drawn where the break screen sits (no Layout key of their own). */
// Line-ups take the break screen's place; picked by hand, they show even when the break screen is hidden.
const boxOf = (k: SceneLayer): LayerKey => (k === 'lineups' ? 'break' : k)

/** The Layers on air: the scene's own that have something to show (a Match, a pop-up) and are not hidden in the Layout. */
function shownLayers(state: OverlayState, scene: NonNullable<OverlayState['scene']>): SceneLayer[] {
  return sceneLayers(scene).filter((k) => (k === 'lineups' || placeOf(state.layout, boxOf(k)).visible) && (k === 'popup' ? !!state.sponsor : k === 'lineups' ? !!state.lineups : k === 'starting_soon' || !!state.match))
}

/** One Layer's content, for the Overlay and the editor. `sample` shows a placeholder where the real thing needs a stored image. */
export function layerNode(k: SceneLayer, state: OverlayState, layout?: Layout | null, sample?: boolean): ReactNode {
  const m = state.match
  const design = layout?.design
  if (design && (k === 'score_bug' || k === 'break') && !m) return null
  if (design && k !== 'ticker' && k !== 'popup') return <Designed part={k} state={{ ...state, layout }} />
  switch (k) {
    case 'score_bug': return m ? <ScoreBug m={m} state={state} /> : null
    case 'ticker': return <Ticker state={state} width={placeOf(layout, 'ticker').w} />
    case 'popup': return <Popup state={state} sample={sample} />
    case 'break': return m ? <Break m={m} state={state} /> : null
    case 'starting_soon': return <StartingSoon state={state} />
    case 'lineups': return state.lineups ? <Lineups state={state} l={state.lineups} /> : null
  }
}

const reducedMotion = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
// The ticker moves one Sponsor cell (its own width) in SLIDE ms at its default width (34% of the stage): 653px in 12 s is 54 px/s at 1080p, under the
// 60 px/s ceiling. The slide takes longer in proportion to a wider ticker, so the speed holds at any size.
const SLIDE = 12_000
const PAUSE = 2_000
// A pop-up fades in and out over FADE ms (at least 300; none under reduced motion).
const FADE = 400

/** The Sponsor ticker under the score bug: each Sponsor's logo on a light plate and its caption, sliding left one at a time with a pause on each; it loops. Under reduced motion it steps with no movement. */
function Ticker({ state, width }: { state: OverlayState; width: number }) {
  const { bar, primary } = look(state)
  const slideMs = Math.round((SLIDE * width) / DEFAULT_LAYOUT.layers.ticker.w)
  const list = state.sponsors ?? []
  const n = list.length
  const reduced = reducedMotion()
  const [i, setI] = useState(0)
  const [slide, setSlide] = useState(false)
  // A changed Sponsor count restarts the loop, so the strip never sits past its last cell.
  const [seen, setSeen] = useState(n)
  if (seen !== n) {
    setSeen(n)
    setI(0)
    setSlide(false)
  }
  useEffect(() => {
    if (n < 2) return
    let t: ReturnType<typeof setTimeout>
    const step = (at: number) => {
      t = setTimeout(() => {
        const next = at + 1
        if (reduced) {
          setSlide(false)
          setI(next % n)
          return step(next % n)
        }
        setSlide(true)
        setI(next)
        // The extra copy of the first Sponsor ends the slide; then it jumps back to the real first with no movement.
        t = setTimeout(() => {
          if (next === n) {
            setSlide(false)
            setI(0)
            step(0)
          } else step(next)
        }, slideMs)
      }, reduced ? 2 * PAUSE : PAUSE)
    }
    step(0)
    return () => clearTimeout(t)
  }, [n, reduced, slideMs])
  if (n === 0) return null
  const cells = n > 1 && !reduced ? [...list, list[0]!] : list
  const plate = textColours().white
  return (
    <div data-ticker style={{ width: '100%', overflow: 'hidden', background: bar.fill ?? primary, color: bar.text, borderRadius: 'calc(0.8 * var(--u))' }}>
      <div style={{ display: 'flex', transform: `translateX(-${(i < cells.length ? i : 0) * 100}%)`, transition: slide ? `transform ${slideMs}ms linear` : 'none' }}>
        {cells.map((x, k) => (
          <div key={k} data-sponsor style={{ flex: '0 0 100%', boxSizing: 'border-box', display: 'flex', alignItems: 'center', gap: 'calc(1.2 * var(--u))', padding: 'calc(0.6 * var(--u)) calc(1.6 * var(--u))', whiteSpace: 'nowrap', ...FONT, fontSize: `calc(${SIZE} * var(--u))`, lineHeight: 1.25 }}>
            <img src={logoUrl(x.logo_path)} alt="" style={{ height: 'calc(5 * var(--u))', width: 'auto', maxWidth: 'calc(14 * var(--u))', background: plate, padding: 'calc(0.4 * var(--u))', borderRadius: 'calc(0.6 * var(--u))' }} onError={(e) => (e.currentTarget.style.display = 'none')} />
            <span data-caption style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{x.caption}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

/** The Sponsor's ad in a framed box, bottom right, fading in and out. It clears when server time passes `until`, with no new broadcast needed. */
function Popup({ state, sample }: { state: OverlayState; sample?: boolean }) {
  const s = state.sponsor
  const until = s ? Date.parse(s.until) : NaN
  const live = !!s && Number.isFinite(until) && until > serverNow().getTime()
  const reduced = reducedMotion()
  const [held, setHeld] = useState<NonNullable<OverlayState['sponsor']> | null>(null)
  const [on, setOn] = useState(false)
  const [bad, setBad] = useState<string[]>([])
  // What is shown follows the live pop-up (set while rendering); it is dropped only after the fade-out.
  if (live && s && held !== s) {
    setHeld(s)
    setBad([])
  }
  useEffect(() => {
    const t = setTimeout(() => setOn(live), live ? 30 : 0)
    const gone = live ? undefined : setTimeout(() => setHeld(null), reduced ? 0 : FADE)
    return () => (clearTimeout(t), clearTimeout(gone))
  }, [live, reduced])
  const { secondary } = look(state)
  if (sample) {
    const t = textColours()
    return <PopupFrame secondary={secondary} opacity={1} reduced><div data-popup-sample style={{ display: 'grid', placeItems: 'center', width: 'calc(60 * var(--u))', height: 'calc(30 * var(--u))', background: t.navy, color: t.white, ...FONT, fontSize: `calc(${SIZE} * var(--u))` }}>Sponsor ad</div></PopupFrame>
  }
  if (!held) return null
  const ad = held.ad_path && !bad.includes(held.ad_path) ? held.ad_path : null
  const path = ad ?? held.logo_path
  return (
    <PopupFrame secondary={secondary} opacity={on ? 1 : 0} reduced={reduced}>
      <img key={path} src={logoUrl(path)} alt="" style={{ display: 'block', maxHeight: 'calc(36 * var(--u))', maxWidth: 'calc(66 * var(--u))', width: 'auto', height: 'auto' }} onError={() => ad && setBad((b) => [...b, ad])} />
    </PopupFrame>
  )
}

/** The pop-up's frame in the bottom right of its box. */
function PopupFrame({ secondary, opacity, reduced, children }: { secondary: string; opacity: number; reduced: boolean; children: ReactNode }) {
  return (
    <div data-popup style={{ height: '100%', display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-end', opacity, transition: reduced ? 'none' : `opacity ${FADE}ms linear` }}>
      <div style={{ background: textColours().white, padding: 'calc(1.2 * var(--u))', border: `calc(0.6 * var(--u)) solid ${secondary}`, borderRadius: 'calc(0.8 * var(--u))' }}>{children}</div>
    </div>
  )
}

/** A centred card in the brand colours for the break and starting-soon screens. */
function Card({ state, children }: { state: OverlayState; children: ReactNode }) {
  const { bar, primary, secondary } = look(state)
  return (
    <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div data-card style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 'calc(1.6 * var(--u))', maxWidth: '100%', textAlign: 'center', ...FONT, fontSize: `calc(${SIZE} * var(--u))`, lineHeight: 1.25,
        background: bar.fill ?? primary, color: bar.text, borderBottom: `calc(0.8 * var(--u)) solid ${secondary}`, borderRadius: 'calc(1.2 * var(--u))', padding: 'calc(3 * var(--u)) calc(5 * var(--u))' }}>
        {children}
      </div>
    </div>
  )
}

/** Half-time, full time or a break: the Teams and the score, with the ads below. */
function Break({ m, state }: { m: Match; state: OverlayState }) {
  const { chip } = look(state)
  const word = m.status === 'finished' ? 'Full time' : m.clock.interval && m.periods === 2 && m.period === 1 ? 'Half-time' : 'Break'
  return (
    <Card state={state}>
      <span data-scene="break" style={{ fontSize: `calc(${SIZE * 1.4} * var(--u))` }}>{word}</span>
      <div style={{ display: 'flex', alignItems: 'center', gap: 'calc(1.6 * var(--u))', fontSize: `calc(${SIZE * 1.8} * var(--u))` }}>
        <span data-team="home" style={{ ...chip(m.home.kit), padding: '0 calc(1.2 * var(--u))', borderRadius: 'calc(0.6 * var(--u))' }}>{m.home.code}</span>
        <span data-score style={{ fontVariantNumeric: 'tabular-nums' }}>{m.score.home}</span>
        <span aria-hidden="true">-</span>
        <span data-score style={{ fontVariantNumeric: 'tabular-nums' }}>{m.score.away}</span>
        <span data-team="away" style={{ ...chip(m.away.kit), padding: '0 calc(1.2 * var(--u))', borderRadius: 'calc(0.6 * var(--u))' }}>{m.away.code}</span>
      </div>
      {state.ads && state.ads.length > 0 && <Ads paths={state.ads} />}
    </Card>
  )
}

/** Both Teams' line-ups side by side (home left): each headed by its code and name on its kit colour, then Starting and Bench as "number name". Text shrinks to fit 12 + 12 a side; it never scrolls. */
function Lineups({ state, l }: { state: OverlayState; l: NonNullable<OverlayState['lineups']> }) {
  const { bar, primary, secondary, chip } = look(state)
  const lines = Math.max(...[l.home, l.away].map((s) => s.starters.length + s.bench.length + (s.bench.length ? 2 : 1)))
  // 66 of the box's 80 units go to the lists; a row is at most as tall as the break screen's text.
  const row = Math.min(SIZE, 66 / Math.max(lines, 1))
  const rows = (list: LineupSide['starters']) => list.map((p, i) => (
    <div key={i} style={{ display: 'flex', gap: 'calc(1 * var(--u))', height: `calc(${row} * var(--u))`, lineHeight: `calc(${row} * var(--u))`, overflow: 'hidden', whiteSpace: 'nowrap' }}>
      {p.number !== null && <span style={{ minWidth: 'calc(3 * var(--u))', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{p.number}</span>}
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.name}</span>
    </div>))
  const side = (s: LineupSide, which: 'home' | 'away') => (
    <div data-lineup={which} style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ ...chip(s.kit), padding: 'calc(0.6 * var(--u)) calc(1.6 * var(--u))', borderRadius: 'calc(0.6 * var(--u))', marginBottom: 'calc(1 * var(--u))', fontSize: `calc(${SIZE * 1.1} * var(--u))`, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{s.code} · {s.name}</div>
      <div style={{ fontSize: `calc(${row * 0.78} * var(--u))`, opacity: 1 }}>
        <div style={{ height: `calc(${row} * var(--u))`, lineHeight: `calc(${row} * var(--u))`, fontWeight: 700, textTransform: 'uppercase' }}>Starting</div>
        {rows(s.starters)}
        {s.bench.length > 0 && <div style={{ height: `calc(${row} * var(--u))`, lineHeight: `calc(${row} * var(--u))`, fontWeight: 700, textTransform: 'uppercase' }}>Bench</div>}
        {rows(s.bench)}
      </div>
    </div>)
  return (
    <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div data-scene="lineups" style={{ display: 'flex', gap: 'calc(4 * var(--u))', width: '100%', maxHeight: '100%', overflow: 'hidden', ...FONT, fontSize: `calc(${SIZE} * var(--u))`, lineHeight: 1.25,
        background: bar.fill ?? primary, color: bar.text, borderBottom: `calc(0.8 * var(--u)) solid ${secondary}`, borderRadius: 'calc(1.2 * var(--u))', padding: 'calc(2.5 * var(--u)) calc(4 * var(--u))' }}>
        {side(l.home, 'home')}
        {side(l.away, 'away')}
      </div>
    </div>
  )
}

/** Before a Match: "Starting soon", the Teams and the kick-off in BS and AD with the time in Nepal, or "Time to be announced". */
function StartingSoon({ state }: { state: OverlayState }) {
  const f = state.next_fixture
  const at = f?.kickoff_at ? inZone(f.kickoff_at) : null
  return (
    <Card state={state}>
      <span data-scene="starting_soon" style={{ fontSize: `calc(${SIZE * 1.4} * var(--u))` }}>Starting soon</span>
      {f && <span data-fixture style={{ fontSize: `calc(${SIZE * 1.4} * var(--u))` }}>{f.home_name ?? f.home} v {f.away_name ?? f.away}</span>}
      {f && <span data-kickoff>{at ? `${formatDate(at.date)} · ${at.time} Nepal time` : 'Time to be announced'}</span>}
    </Card>
  )
}

/** The designed score bug. */
function ScoreBug({ m, state }: { m: Match; state: OverlayState }) {
  const { t, primary, secondary, bar, chip } = look(state)
  const b = state.branding
  const live = inkFor([token('--live')], PX, t)
  const ms = elapsedMs(m.clock)
  const logo = b?.logo_path ? logoUrl(b.logo_path) : null
  const layers = bugLines(m, state, ms)
  const row = { display: 'flex', alignItems: 'center', gap: 'calc(1.2 * var(--u))', whiteSpace: 'nowrap', ...FONT, fontSize: `calc(${SIZE} * var(--u))`, lineHeight: 1.25 } as const
  const period = periodLabel(m.period, m.periods)
  return (
    <div data-bug style={{ maxWidth: '100%', color: bar.text }}>
      <div style={{ ...row, background: bar.fill ?? primary, borderBottom: `calc(0.5 * var(--u)) solid ${secondary}`, padding: 'calc(0.8 * var(--u)) calc(1.6 * var(--u))', borderRadius: 'calc(0.8 * var(--u)) calc(0.8 * var(--u)) 0 0' }}>
        {logo && <img src={logo} alt="" style={{ height: 'calc(5 * var(--u))', width: 'auto' }} onError={(e) => (e.currentTarget.style.display = 'none')} />}
        <span data-team="home" style={{ ...chip(m.home.kit), padding: '0 calc(1 * var(--u))', borderRadius: 'calc(0.6 * var(--u))' }}>{m.home.code}</span>
        <span data-score style={{ fontVariantNumeric: 'tabular-nums' }}>{m.score.home}</span>
        <span aria-hidden="true">-</span>
        <span data-score style={{ fontVariantNumeric: 'tabular-nums' }}>{m.score.away}</span>
        <span data-team="away" style={{ ...chip(m.away.kit), padding: '0 calc(1 * var(--u))', borderRadius: 'calc(0.6 * var(--u))' }}>{m.away.code}</span>
        <span data-clock style={{ fontVariantNumeric: 'tabular-nums', marginLeft: 'calc(1 * var(--u))' }}>{clockText(ms, m.clock.limit_ms, m.clock.added)}</span>
        {period && <span data-period>{period}</span>}
        {m.status === 'live' && m.period >= 1 && !m.clock.interval && reachedLimit(ms, m.clock.limit_ms, m.clock.added) && <span data-timeup>Time up</span>}
        {m.status === 'live' && m.period >= 1 && (
          <span data-live style={{ background: live.fill ?? 'var(--live)', color: live.text, padding: '0 calc(1 * var(--u))', borderRadius: 'calc(0.6 * var(--u))' }}>LIVE</span>
        )}
      </div>
      {layers.length > 0 && (
        <div data-layers style={{ ...row, flexWrap: 'wrap', columnGap: 'calc(2.4 * var(--u))', background: bar.fill ?? primary, padding: 'calc(0.4 * var(--u)) calc(1.6 * var(--u))', borderRadius: '0 0 calc(0.8 * var(--u)) calc(0.8 * var(--u))' }}>
          {layers.map((l) => <span key={l}>{l}</span>)}
        </div>
      )}
    </div>
  )
}
