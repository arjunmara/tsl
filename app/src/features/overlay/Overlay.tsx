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
  if (scene === 'starting_soon') return <StartingSoon state={state} />
  if (!m || scene === 'none') return null
  return scene === 'break' ? <Break m={m} state={state} /> : <ScoreBug m={m} state={state} />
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
    </div>
  )
}
