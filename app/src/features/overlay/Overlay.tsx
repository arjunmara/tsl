import { Component, useEffect, useState, type ReactNode } from 'react'
import { useParams } from 'react-router'
import { serverNow, syncClock } from '../../domain/clock'
import { watchOverlay, type OverlayState } from '../../domain/overlay'

type Match = NonNullable<OverlayState['match']>

const ordinal = (n: number) => (n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`)

/** The Match clock as MM:SS: elapsed time, plus the time since its anchor while it runs, read on the server's time. */
function clockText(c: Match['clock']): string {
  const num = (n: number) => (Number.isFinite(n) ? n : 0)
  const since = c.running && c.anchor_at ? Math.max(0, num(serverNow().getTime() - Date.parse(c.anchor_at))) : 0
  const s = Math.floor((num(c.elapsed_ms) + since) / 1000)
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
  // ponytail: a plain score line until Story 7.2 replaces it with the designed score bug.
  return (
    <div style={{ position: 'fixed', left: 24, bottom: 24, padding: '8px 20px', borderRadius: 8, background: 'var(--bg-dark)', color: 'var(--ink-dark)',
      fontSize: 32, fontWeight: 700, lineHeight: 1.3, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
      {m.home.code} {m.score.home} - {m.score.away} {m.away.code} · {clockText(m.clock)}{m.period >= 1 && ` · ${ordinal(m.period)}`}
    </div>
  )
}
