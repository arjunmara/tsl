import { useEffect, useState } from 'react'
import { elapsedAt, formatClock, foulsIn, parseClock, periodName, powerPlays, type Console, type ConsoleTeam } from '../../domain/console'
import { clockText, serverNow } from '../../domain/clock'
import { t } from '../../lang'
import { ConfirmSheet } from '../../ui/ConfirmSheet'
import { KitDot } from '../../ui/KitDot'
import { IconButton, PrimaryButton, SecondaryButton } from '../../ui/Button'
import { Clock } from './Clock'

const menuIcon = <><circle cx="12" cy="5" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="12" cy="19" r="1.6" /></>

/** The words under the clock: the period now, "Half-time" between periods. */
export function periodLabel(c: Console): string {
  if (c.match.status === 'finished') return t('Full time')
  if (c.clock.period === 0) return t('Not started')
  if (c.clock.interval) return c.clock.period === 1 && c.rules.periods === 2 ? t('Half-time') : t('Interval')
  return periodName(c.clock.period, c.rules).replace(/^./, (x) => x.toUpperCase())
}

/** "Power play FSW 1:42" for each red card's opponent, counting down with the Match clock. Not a live region: nothing announces it. */
function PowerPlay({ c }: { c: Console }) {
  const [, tick] = useState(0)
  useEffect(() => {
    if (!c.clock.running) return
    const t = setInterval(() => tick((n) => n + 1), 250)
    return () => clearInterval(t)
  }, [c.clock.running])
  return powerPlays(c, elapsedAt(c.clock, serverNow())).map((p, i) => {
    const s = Math.ceil(p.leftMs / 1000)
    return <p key={i} className="body-strong scoreboard-power" data-testid="power-play">{t('Power play {code} {time}', { code: c.teams.find((tm) => tm.teamId === p.teamId)?.code ?? '', time: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` })}</p>
  })
}

/**
 * The scoreboard (Story 4.3): read-only, so tapping it does nothing. Home on the left, away on the right, the score in display-xl, the clock
 * and the period under it. Its menu holds "Correct the clock" (the holder only), which asks to confirm before it is logged.
 */
export function Scoreboard({ c, home, away, kits, canCorrect, onCorrect, onHandOver }: {
  c: Console; home: ConsoleTeam; away: ConsoleTeam; kits: Record<string, string>; canCorrect: boolean; onCorrect: (ms: number) => void
  /** The holder's "Hand over scoring" (Story 4.8); absent for a phone that does not hold scoring. */
  onHandOver?: () => void
}) {
  const [menu, setMenu] = useState(false)
  const [fixing, setFixing] = useState(false)
  const [text, setText] = useState('')
  const [ask, setAsk] = useState<{ from: string; to: string; ms: number } | null>(null)
  const parsed = parseClock(text)
  const side = (tm: ConsoleTeam) => (
    <div className="scoreboard-team">
      <span className="kit-chip"><KitDot colour={kits[tm.teamId] ?? null} /><span className="body-strong">{tm.code}</span></span>
      <span className="meta">{tm.name}</span>
      {!!c.rules.foulWarning && <span className={foulsIn(c, tm.teamId) >= c.rules.foulWarning ? 'body-strong scoreboard-limit' : 'meta'}>
        {foulsIn(c, tm.teamId) >= c.rules.foulWarning ? t('Fouls {n} · Limit', { n: foulsIn(c, tm.teamId) }) : t('Fouls {n}', { n: foulsIn(c, tm.teamId) })}</span>}
    </div>
  )
  return (
    <section className="card scoreboard" aria-label={t('Scoreboard')}>
      {((canCorrect && c.clock.period > 0) || onHandOver) && (
        <div className="scoreboard-menu-toggle"><IconButton label={t('Open scoreboard menu')} onClick={() => setMenu((m) => !m)}>{menuIcon}</IconButton></div>
      )}
      <div className="scoreboard-grid">
        {side(home)}
        <p className="display-xl scoreboard-score">{c.score.home} – {c.score.away}</p>
        {side(away)}
      </div>
      <p className="scoreboard-time"><Clock clock={c.clock} live={c.match.status === 'live'} /> <span className="body-strong scoreboard-period">{periodLabel(c)}</span></p>
      <PowerPlay c={c} />
      {((canCorrect && c.clock.period > 0) || onHandOver) && (
        <div className="scoreboard-menu">
          {menu && !fixing && canCorrect && c.clock.period > 0 && <SecondaryButton label={t('Correct the clock')} onClick={() => (setFixing(true), setText(formatClock(elapsedAt(c.clock, serverNow()))))} />}
          {menu && !fixing && onHandOver && <SecondaryButton label={t('Hand over scoring')} onClick={() => (setMenu(false), onHandOver())} />}
          {fixing && (
            <div className="scoreboard-fix">
              <label className="body" htmlFor="fix-clock">{t('New clock time (minutes:seconds)')}</label>
              <input id="fix-clock" className="ui-input" inputMode="numeric" autoComplete="off" value={text} onChange={(e) => setText(e.target.value)} />
              {parsed === null && <p className="meta ui-reason">{t('Use minutes and seconds, like 14:05, up to 360:00.')}</p>}
              {parsed === null
                ? <PrimaryButton label={t('Review the clock change')} disabled disabledReason={t('Enter the time like 14:05.')} />
                : <PrimaryButton label={t('Review the clock change')} onClick={() => setAsk({ from: clockText(elapsedAt(c.clock, serverNow()), c.clock.limitMs, c.clock.added), to: formatClock(parsed), ms: parsed })} />}
            </div>
          )}
        </div>
      )}
      <ConfirmSheet open={!!ask} title={ask ? t('Set the clock from {from} to {to}?', { from: ask.from, to: ask.to }) : ''} before={ask?.from ?? ''} after={ask?.to ?? ''}
        actionLabel={t('Set the clock')} note={t('This is logged.')} onClose={() => setAsk(null)}
        onConfirm={() => { if (ask) { onCorrect(ask.ms); setFixing(false); setMenu(false) } }} />
    </section>
  )
}
