import { Component, useEffect, useState, type ReactNode } from 'react'
import { useParams } from 'react-router'
import { serverNow, syncClock } from '../../domain/clock'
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

  const m = state?.match
  if (!m) return null
  return <ScoreBug m={m} state={state} />
}

const hex = /^#[0-9a-f]{6}$/i
const FONT = { fontFamily: 'var(--graphic-score-font-family)', fontWeight: 'var(--graphic-score-font-weight)' } as const
// 3.2vh is 34.6px at 1080p (the 32px floor) and scales with the viewport.
const SIZE = 3.2
const PX = (SIZE * 1080) / 100

/** The designed score bug. Every text layer's ink comes from inkFor against the fill behind it, as for Graphics. */
function ScoreBug({ m, state }: { m: Match; state: OverlayState }) {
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
