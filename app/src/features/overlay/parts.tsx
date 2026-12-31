import { useEffect, useState } from 'react'
import { capMs, serverNow } from '../../domain/clock'
import { logoUrl, type OverlayGoal, type OverlayMoment, type OverlayState, type OverlayTeam } from '../../domain/overlay'
import { brandDefaults, inkFor, textColours } from '../../ui/brand'

// What the simple Overlay (Overlay.tsx) and the designs (designs.tsx) share.
export type Match = NonNullable<OverlayState['match']>

const ordinal = (n: number) => (n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`)
/** The period as the console names it, short: "1st", "2nd", "P3" for a third regular period, "ET1" for extra time. None before kick-off. */
export const periodLabel = (n: number, periods?: number) =>
  n < 1 ? '' : !periods ? ordinal(n) : n > periods ? `ET${n - periods}` : periods === 2 ? ordinal(n) : `P${n}`

/** Elapsed Match time in ms: the stored elapsed time plus the time since its anchor while the clock runs, read on the server's time; never past the period's limit unless added. */
export function elapsedMs(c: Match['clock']): number {
  const num = (n: number) => (Number.isFinite(n) ? n : 0)
  const since = c.running && c.anchor_at ? Math.max(0, num(serverNow().getTime() - Date.parse(c.anchor_at))) : 0
  return capMs(num(c.elapsed_ms) + since, c.limit_ms, c.added)
}

const hex = /^#[0-9a-f]{6}$/i
export const FONT = { fontFamily: 'var(--graphic-score-font-family)', fontWeight: 'var(--graphic-score-font-weight)' } as const
// 3.2 units is 34.6px at 1080p at the default size (the 32px floor) and scales with the Layer's box.
export const SIZE = 3.2
export const PX = (SIZE * 1080) / 100

/** The brand colours of a state and the ink on them. Every text layer's ink comes from inkFor against the fill behind it, as for Graphics. */
export function look(state: OverlayState) {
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

/** The Season's ad images, one at a time on a light plate, a new one every 10 seconds. A plain swap, so reduced motion needs nothing more. */
export function Ads({ paths }: { paths: string[] }) {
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
    <div data-ads style={{ background: textColours().white, padding: 'calc(1.2 * var(--u))', borderRadius: 'calc(0.8 * var(--u))' }}>
      <img key={path} src={logoUrl(path)} alt="" style={{ display: 'block', maxHeight: 'calc(30 * var(--u))', maxWidth: 'calc(106.7 * var(--u))', width: 'auto', height: 'auto' }} onError={() => setBad((b) => [...b, path])} />
    </div>
  )
}

/** The score bug's extra lines: fouls, timeouts and a running power play, each only where the rules use it. */
export function bugLines(m: Match, state: OverlayState, ms: number): string[] {
  const rules = m.rules
  const teams = [['home', m.home], ['away', m.away]] as const
  const pp = state.power_play
  const left = pp && rules?.power_play_minutes && pp.period === m.clock.period ? pp.end_ms - ms : 0
  const layers: string[] = []
  if (rules?.foul_warning != null) {
    layers.push('Fouls ' + teams.map(([k, x]) => `${x.code} ${m.fouls[k]}${m.fouls[k] >= rules.foul_warning! ? ' Limit' : ''}`).join(' · '))
  }
  if (rules?.timeouts_per_period) layers.push('Timeouts ' + teams.map(([k, x]) => `${x.code} ${m.timeouts[k]}`).join(' · '))
  if (left > 0 && pp) layers.push(`Power play ${(pp.short === 'home' ? m.home : m.away).code} ${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, '0')}`)
  return layers
}

// What the designs share: a pixel of the 1920 x 1080 frame (--p is set by each design's box), the news in words, and its icons.
export const px = (n: number) => `calc(${n} * var(--p))`
export type Team = OverlayTeam & { name: string }

/** What is being announced: a goal, a card, or one Team's substitutions. */
export type News = { side: 'home' | 'away'; minute: number; at: string } & ({ kind: 'goal'; goal: OverlayGoal } | { kind: 'card'; card: OverlayMoment } | { kind: 'sub'; subs: OverlayMoment[] })

export const teamOf = (m: NonNullable<OverlayState['match']>, side: 'home' | 'away'): Team => ({ ...m[side], name: m[side].name ?? m[side].code })
const CARDS = { yellow: 'Yellow card', red: 'Red card', second_yellow: 'Second yellow card' } as const
/** The news in words, the Player's number and the name. A goal or card with nobody recorded names only the Team. */
export function words(n: News): { word: string; number: number | null; name: string } {
  if (n.kind === 'goal') return { word: 'Goal', number: n.goal.own_goal ? null : n.goal.number, name: n.goal.own_goal ? 'Own goal' : n.goal.name ?? 'Goal' }
  if (n.kind === 'card') return { word: CARDS[n.card.card ?? 'yellow'], number: n.card.number, name: n.card.name ?? CARDS[n.card.card ?? 'yellow'] }
  return { word: n.subs.length > 1 ? 'Substitutions' : 'Substitution', number: null, name: '' }
}
/** A card as the referee shows it; a second yellow is a yellow in front of a red. */
export const CardIcon = ({ card, size, ink }: { card: OverlayMoment['card']; size: number; ink: string }) => (
  <svg viewBox="0 0 100 110" aria-hidden="true" data-card-icon={card} style={{ width: px(size), height: px(size * 1.1), flex: 'none' }}><g stroke={ink} strokeWidth="4">
    {card === 'second_yellow' && <rect x="38" y="8" width="54" height="78" rx="6" fill="var(--kit-red)" />}
    <rect x={card === 'second_yellow' ? 10 : 20} y={card === 'second_yellow' ? 24 : 12} width={card === 'second_yellow' ? 54 : 60} height={card === 'second_yellow' ? 78 : 86} rx="6" fill={card === 'red' ? 'var(--kit-red)' : 'var(--kit-yellow)'} /></g></svg>)
export const Arrow = ({ on, size, ink }: { on: boolean; size: number; ink: string }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" style={{ width: px(size), height: px(size), flex: 'none' }}><path d={on ? 'M12 3 21 13H15V21H9V13H3Z' : 'M12 21 3 11H9V3H15V11H21Z'} fill={on ? ink : 'none'} stroke={ink} strokeWidth="2" /></svg>)
