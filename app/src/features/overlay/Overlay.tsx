import { Component, useEffect, useState, type ReactNode } from 'react'
import { useParams } from 'react-router'
import { serverNow, syncClock } from '../../domain/clock'
import { formatDate, inZone } from '../../domain/format'
import { logoUrl, watchOverlay, type OverlayState } from '../../domain/overlay'
import { brandDefaults, inkFor, textColours, token } from '../../ui/brand'

type Match = NonNullable<OverlayState['match']>

const ordinal = (n: number) => (n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`)
/** The period as the console names it, short: "1st", "2nd", "P3" for a third regular period, "ET1" for extra time. None before kick-off. */
const periodLabel = (n: number, periods?: number) =>
  n < 1 ? '' : !periods ? ordinal(n) : n > periods ? `ET${n - periods}` : periods === 2 ? ordinal(n) : `P${n}`

/** Elapsed Match time in ms: the stored elapsed time plus the time since its anchor while the clock runs, read on the server's time. */
function elapsedMs(c: Match['clock']): number {
  const num = (n: number) => (Number.isFinite(n) ? n : 0)
  const since = c.running && c.anchor_at ? Math.max(0, num(serverNow().getTime() - Date.parse(c.anchor_at))) : 0
  return num(c.elapsed_ms) + since
}
const mmss = (ms: number) => {
  const s = Math.floor(Math.max(0, ms) / 1000)
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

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

/** /overlay/:key: the stream page for OBS or PRISM. Transparent, no controls; it never shows an error, it just keeps the last state. */
export function Overlay() {
  const { key = '' } = useParams()
  const [state, setState] = useState<OverlayState | null>(null)
  const [, tick] = useState(0)

  useEffect(() => {
    const els = [document.documentElement, document.body]
    const before = els.map((e) => e.style.background)
    els.forEach((e) => (e.style.background = 'transparent'))
    void syncClock()
    const timer = setInterval(() => tick((n) => n + 1), 250)
    const resync = setInterval(() => void syncClock(), 60_000)
    const stop = watchOverlay(key, setState)
    return () => {
      els.forEach((e, i) => (e.style.background = before[i] ?? ''))
      clearInterval(timer)
      clearInterval(resync)
      stop()
    }
  }, [key])

  if (!state) return null
  // The scene is derived in the database; a state with no scene (before 0048) is the score bug.
  const scene = state.scene ?? 'score_bug'
  const m = state.match
  const shown = scene === 'starting_soon' ? <StartingSoon state={state} />
    : !m || scene === 'none' ? null
    : scene === 'break' ? <Break m={m} state={state} /> : <ScoreBug m={m} state={state} />
  return <>{shown}<Popup state={state} /></>
}

const reducedMotion = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
// The ticker moves one Sponsor cell (60vh) in SLIDE ms: 648px in 12 s is 54 px/s at 1080p, under the 60 px/s ceiling, and the ratio holds at any size.
const CELL = 60
const SLIDE = 12_000
const PAUSE = 2_000
// A pop-up fades in and out over FADE ms (at least 300; none under reduced motion).
const FADE = 400

/** The Sponsor ticker under the score bug: each Sponsor's logo on a light plate and its caption, sliding left one at a time with a pause on each; it loops. Under reduced motion it steps with no movement. */
function Ticker({ state, bar }: { state: OverlayState; bar: { fill?: string; text: string } }) {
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
        }, SLIDE)
      }, reduced ? 2 * PAUSE : PAUSE)
    }
    step(0)
    return () => clearTimeout(t)
  }, [n, reduced])
  if (n === 0) return null
  const cells = n > 1 && !reduced ? [...list, list[0]!] : list
  const plate = textColours().white
  return (
    <div data-ticker style={{ width: `${CELL}vh`, maxWidth: '100%', marginTop: '0.5vh', overflow: 'hidden', background: bar.fill, color: bar.text, borderRadius: '0.8vh' }}>
      <div style={{ display: 'flex', transform: `translateX(-${(i < cells.length ? i : 0) * CELL}vh)`, transition: slide ? `transform ${SLIDE}ms linear` : 'none' }}>
        {cells.map((x, k) => (
          <div key={k} data-sponsor style={{ flex: `0 0 ${CELL}vh`, boxSizing: 'border-box', display: 'flex', alignItems: 'center', gap: '1.2vh', padding: '0.6vh 1.6vh', whiteSpace: 'nowrap', ...FONT, fontSize: `${SIZE}vh`, lineHeight: 1.25 }}>
            <img src={logoUrl(x.logo_path)} alt="" style={{ height: '5vh', width: 'auto', maxWidth: '14vh', background: plate, padding: '0.4vh', borderRadius: '0.6vh' }} onError={(e) => (e.currentTarget.style.display = 'none')} />
            <span data-caption style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{x.caption}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

/** The Sponsor's ad in a framed box, bottom right, fading in and out. It clears when server time passes `until`, with no new broadcast needed. */
function Popup({ state }: { state: OverlayState }) {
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
  if (!held) return null
  const { secondary } = look(state)
  const ad = held.ad_path && !bad.includes(held.ad_path) ? held.ad_path : null
  const path = ad ?? held.logo_path
  return (
    <div data-popup style={{ position: 'fixed', right: '2.5vh', bottom: '2.5vh', opacity: on ? 1 : 0, transition: reduced ? 'none' : `opacity ${FADE}ms linear` }}>
      <div style={{ background: textColours().white, padding: '1.2vh', border: `0.6vh solid ${secondary}`, borderRadius: '0.8vh' }}>
        <img key={path} src={logoUrl(path)} alt="" style={{ display: 'block', maxHeight: '40vh', maxWidth: '40vw', width: 'auto', height: 'auto' }} onError={() => ad && setBad((b) => [...b, ad])} />
      </div>
    </div>
  )
}

const hex = /^#[0-9a-f]{6}$/i
const FONT = { fontFamily: 'var(--graphic-score-font-family)', fontWeight: 'var(--graphic-score-font-weight)' } as const
// 3.2vh is 34.6px at 1080p (the 32px floor) and scales with the viewport.
const SIZE = 3.2
const PX = (SIZE * 1080) / 100

/** The brand colours of a state and the ink on them. Every text layer's ink comes from inkFor against the fill behind it, as for Graphics. */
function look(state: OverlayState) {
  const t = textColours()
  const d = brandDefaults()
  const b = state.branding
  const primary = b && hex.test(b.primary) ? b.primary.toLowerCase() : d.primary
  const secondary = b && hex.test(b.secondary) ? b.secondary.toLowerCase() : d.secondary
  const bar = inkFor([primary], PX, t)
  const chip = (kit: string | null) => {
    const fill = kit && hex.test(kit) ? kit.toLowerCase() : primary
    const r = inkFor([fill], PX, t)
    return { background: r.fill ?? fill, color: r.text }
  }
  return { t, primary, secondary, bar, chip }
}

/** A centred card in the brand colours for the break and starting-soon screens. */
function Card({ state, children }: { state: OverlayState; children: ReactNode }) {
  const { bar, primary, secondary } = look(state)
  return (
    <div style={{ position: 'fixed', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div data-card style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1.6vh', maxWidth: '80vw', textAlign: 'center', ...FONT, fontSize: `${SIZE}vh`, lineHeight: 1.25,
        background: bar.fill ?? primary, color: bar.text, borderBottom: `0.8vh solid ${secondary}`, borderRadius: '1.2vh', padding: '3vh 5vh' }}>
        {children}
      </div>
    </div>
  )
}

/** The Season's ad images, one at a time on a light plate, a new one every 10 seconds. A plain swap, so reduced motion needs nothing more. */
function Ads({ paths }: { paths: string[] }) {
  const [n, setN] = useState(0)
  useEffect(() => {
    if (paths.length < 2) return
    const t = setInterval(() => setN((i) => i + 1), 10_000)
    return () => clearInterval(t)
  }, [paths.length])
  // An image that fails to load is skipped; with none left the plate is hidden.
  const [bad, setBad] = useState<string[]>([])
  const ok = paths.filter((p) => !bad.includes(p))
  const path = ok[n % ok.length]
  if (!path) return null
  return (
    <div data-ads style={{ background: textColours().white, padding: '1.2vh', borderRadius: '0.8vh' }}>
      <img key={path} src={logoUrl(path)} alt="" style={{ display: 'block', maxHeight: '30vh', maxWidth: '60vw', width: 'auto', height: 'auto' }} onError={() => setBad((b) => [...b, path])} />
    </div>
  )
}

/** Half-time, full time or a break: the Teams and the score, with the ads below. */
function Break({ m, state }: { m: Match; state: OverlayState }) {
  const { chip } = look(state)
  const word = m.status === 'finished' ? 'Full time' : m.clock.interval && m.periods === 2 && m.period === 1 ? 'Half-time' : 'Break'
  return (
    <Card state={state}>
      <span data-scene="break" style={{ fontSize: `${SIZE * 1.4}vh` }}>{word}</span>
      <div style={{ display: 'flex', alignItems: 'center', gap: '1.6vh', fontSize: `${SIZE * 1.8}vh` }}>
        <span data-team="home" style={{ ...chip(m.home.kit), padding: '0 1.2vh', borderRadius: '0.6vh' }}>{m.home.code}</span>
        <span data-score style={{ fontVariantNumeric: 'tabular-nums' }}>{m.score.home}</span>
        <span aria-hidden="true">-</span>
        <span data-score style={{ fontVariantNumeric: 'tabular-nums' }}>{m.score.away}</span>
        <span data-team="away" style={{ ...chip(m.away.kit), padding: '0 1.2vh', borderRadius: '0.6vh' }}>{m.away.code}</span>
      </div>
      {state.ads && state.ads.length > 0 && <Ads paths={state.ads} />}
    </Card>
  )
}

/** Before a Match: "Starting soon", the Teams and the kick-off in BS and AD with the time in Nepal, or "Time to be announced". */
function StartingSoon({ state }: { state: OverlayState }) {
  const f = state.next_fixture
  const at = f?.kickoff_at ? inZone(f.kickoff_at) : null
  return (
    <Card state={state}>
      <span data-scene="starting_soon" style={{ fontSize: `${SIZE * 1.4}vh` }}>Starting soon</span>
      {f && <span data-fixture style={{ fontSize: `${SIZE * 1.4}vh` }}>{f.home_name ?? f.home} v {f.away_name ?? f.away}</span>}
      {f && <span data-kickoff>{at ? `${formatDate(at.date)} · ${at.time} Nepal time` : 'Time to be announced'}</span>}
    </Card>
  )
}

/** The designed score bug. */
function ScoreBug({ m, state }: { m: Match; state: OverlayState }) {
  const { t, primary, secondary, bar, chip } = look(state)
  const b = state.branding
  const live = inkFor([token('--live')], PX, t)
  const rules = m.rules
  const ms = elapsedMs(m.clock)
  const pp = state.power_play
  const left = pp && rules?.power_play_minutes && pp.period === m.clock.period ? pp.end_ms - ms : 0
  const logo = b?.logo_path ? logoUrl(b.logo_path) : null
  const teams = [['home', m.home], ['away', m.away]] as const
  const layers: string[] = []
  if (rules?.foul_warning != null) {
    layers.push('Fouls ' + teams.map(([k, x]) => `${x.code} ${m.fouls[k]}${m.fouls[k] >= rules.foul_warning! ? ' Limit' : ''}`).join(' · '))
  }
  if (rules?.timeouts_per_period) layers.push('Timeouts ' + teams.map(([k, x]) => `${x.code} ${m.timeouts[k]}`).join(' · '))
  if (left > 0 && pp) layers.push(`Power play ${(pp.short === 'home' ? m.home : m.away).code} ${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, '0')}`)
  const row = { display: 'flex', alignItems: 'center', gap: '1.2vh', whiteSpace: 'nowrap', ...FONT, fontSize: `${SIZE}vh`, lineHeight: 1.25 } as const
  const period = periodLabel(m.period, m.periods)
  return (
    <div data-bug style={{ position: 'fixed', left: '2.5vh', top: '2.5vh', maxWidth: '60vw', color: bar.text }}>
      <div style={{ ...row, background: bar.fill ?? primary, borderBottom: `0.5vh solid ${secondary}`, padding: '0.8vh 1.6vh', borderRadius: '0.8vh 0.8vh 0 0' }}>
        {logo && <img src={logo} alt="" style={{ height: '5vh', width: 'auto' }} onError={(e) => (e.currentTarget.style.display = 'none')} />}
        <span data-team="home" style={{ ...chip(m.home.kit), padding: '0 1vh', borderRadius: '0.6vh' }}>{m.home.code}</span>
        <span data-score style={{ fontVariantNumeric: 'tabular-nums' }}>{m.score.home}</span>
        <span aria-hidden="true">-</span>
        <span data-score style={{ fontVariantNumeric: 'tabular-nums' }}>{m.score.away}</span>
        <span data-team="away" style={{ ...chip(m.away.kit), padding: '0 1vh', borderRadius: '0.6vh' }}>{m.away.code}</span>
        <span data-clock style={{ fontVariantNumeric: 'tabular-nums', marginLeft: '1vh' }}>{mmss(ms)}</span>
        {period && <span data-period>{period}</span>}
        {m.status === 'live' && m.period >= 1 && (
          <span data-live style={{ background: live.fill ?? 'var(--live)', color: live.text, padding: '0 1vh', borderRadius: '0.6vh' }}>LIVE</span>
        )}
      </div>
      {layers.length > 0 && (
        <div data-layers style={{ ...row, flexWrap: 'wrap', columnGap: '2.4vh', background: bar.fill ?? primary, padding: '0.4vh 1.6vh', borderRadius: '0 0 0.8vh 0.8vh' }}>
          {layers.map((l) => <span key={l}>{l}</span>)}
        </div>
      )}
      <Ticker state={state} bar={bar} />
    </div>
  )
}
