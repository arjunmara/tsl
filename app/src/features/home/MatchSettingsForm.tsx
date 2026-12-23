import { useRef, useState } from 'react'
import { runCommand } from '../../domain/commands'
import { periodName } from '../../domain/console'
import { formatDiff, formatText, matchFormat, type Match, type MatchFormat } from '../../domain/matches'
import { messageFor, messages, numberRange } from '../../domain/messages'
import type { MatchSettings } from '../../domain/tournaments'
import { PrimaryButton, SecondaryButton } from '../../ui/Button'
import { ConfirmSheet } from '../../ui/ConfirmSheet'
import { Field } from '../../ui/Field'
import { Sheet } from '../../ui/Sheet'
import { useOnline } from '../app/online'
import { blocked, useForm } from '../auth/form'
import { Problem } from '../auth/Screen'
import { checkLength, checkNumber, LENGTH, RANGES, type NumKey } from '../setup/Format'

type Props = { seasonId: string; season: MatchSettings; match: Match; started: boolean; name: string; onChanged: () => void }

/** A Match page's settings card (FT-13): what this Match is played with, and until kick-off a sheet to change it for this Match or its whole round. */
export function MatchSettingsForm({ seasonId, season, match, started, name, onChanged }: Props) {
  const online = useOnline()
  const [open, setOpen] = useState(false)
  const [notice, setNotice] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const scheduled = (match.status ?? 'scheduled') === 'scheduled'
  // Extra time is only for a knockout, so another Match's text leaves it out.
  const text = (f: MatchFormat) => formatText(match.stage === 'knockout' ? f : { ...f, extra_time: undefined, extra_time_periods: undefined, extra_time_minutes: undefined })
  const now = matchFormat(season, match.settings)
  const differs = !!formatDiff(season, match.stage, now)

  /** Sends the values wanted, or null for the Season's; needs a signal, as the server decides which Matches of a round can still change. */
  async function save(settings: Partial<MatchFormat> | null, whole: boolean) {
    if (saving.current) return
    saving.current = true
    setBusy(true)
    setProblem(null)
    const r = await runCommand('set_match_format', { season_id: seasonId, match_id: match.id, expected_version: match.version, settings, whole_round: whole, ...(started ? { confirmed: true } : {}) })
    saving.current = false
    setBusy(false)
    if (r.ok) {
      setOpen(false)
      setNotice(started ? messages.saved_logged : 'Match settings saved')
    } else setProblem(r.code === 'match_started' ? messages.match_settings_locked : messageFor(r.code))
    // A conflict or a kick-off elsewhere: read the Match again, so the sheet shows what it is now.
    if (r.ok || r.code === 'version_conflict' || r.code === 'match_started') onChanged()
  }

  return (
    <section className="card" aria-label="Match settings">
      <h2 className="body-strong">Match settings</h2>
      <p className="body">{text(now)}</p>
      <p className="meta">{differs ? "This Match's own settings" : "The Season's settings"}</p>
      {!scheduled ? <p className="meta">{messages.match_settings_locked}</p>
        : online ? <SecondaryButton label="Change this Match's settings" onClick={() => (setNotice(''), setProblem(null), setOpen(true))} />
          : <p className="meta">{messages.match_settings_offline}</p>}
      <p role="status" aria-live="polite" className="body-strong">{notice}</p>
      <Sheet open={open && scheduled} stackable title="Change this Match's settings" closeLabel="Close the match settings" onClose={() => setOpen(false)}>
        {() => open && scheduled && (
          <SettingsFields key={match.version} season={season} match={match} started={started} name={name} text={text} online={online} busy={busy} problem={problem}
            onSave={(s, whole) => void save(s, whole)} />
        )}
      </Sheet>
    </section>
  )
}

function SettingsFields({ season, match, started, name, text, online, busy, problem, onSave }: { season: MatchSettings; match: Match; started: boolean; name: string
  text: (f: MatchFormat) => string; online: boolean; busy: boolean; problem: string | null; onSave: (s: Partial<MatchFormat> | null, whole: boolean) => void }) {
  const { ref, showErrors, values } = useForm()
  const now = matchFormat(season, match.settings)
  const [f, setF] = useState(now)
  const [whole, setWhole] = useState(false)
  const [asking, setAsking] = useState<{ settings: Partial<MatchFormat> | null; after: string } | null>(null)
  const knockout = match.stage === 'knockout'
  /** The lengths for n periods: those there are, then the last one again. */
  const resize = (l: number[], n: number) => Array.from({ length: n }, (_, i) => l[i] ?? l.at(-1)!)

  const setLengths = (to: (l: number[]) => number[]) => setF((x) => {
    const l = to(x.period_lengths)
    return { ...x, periods: l.length, period_minutes: l[0]!, period_lengths: l }
  })

  const send = (settings: Partial<MatchFormat> | null, after: string) => (started ? setAsking({ settings, after }) : onSave(settings, whole))

  function save() {
    if (busy || !online) return
    // Each field has saved into f on leaving it; a problem keeps the sheet open.
    if (!values()) return
    // The whole values go, not the differences: the server compares them with the Season as it is now.
    const { extra_time, extra_time_periods, extra_time_minutes, ...times } = f
    send(!knockout ? times : extra_time ? { ...times, extra_time, extra_time_periods, extra_time_minutes } : { ...times, extra_time }, text(f))
  }

  const num = (k: NumKey & keyof MatchFormat, label: string, onSave: (n: number) => void) => (
    <Field label={label} name={k} inputMode="numeric" autoComplete="off" value={String(f[k])} required requiredMessage={numberRange(...RANGES[k])}
      validate={checkNumber(k)} showErrors={showErrors} onSave={(v) => onSave(Number(v))} />
  )
  const decider = (extra: boolean, label: string) => (
    <label className="choice body">
      <input type="radio" name="decider" checked={f.extra_time === extra} onChange={() => setF((x) => ({ ...x, extra_time: extra }))} />
      {label}
    </label>
  )
  const wait = blocked(!online ? messages.match_settings_offline : busy && 'Saving…')

  return (
    <>
      <form ref={ref} noValidate className="wizard-fields" onSubmit={(e) => (e.preventDefault(), save())}>
        {num('periods', 'Periods', (n) => setLengths((l) => resize(l, n)))}
        {f.period_lengths.map((n, i) => (
          <Field key={i} label={`Minutes for ${periodName(i + 1, { periods: f.period_lengths.length })}`} name={`length_${i}`} inputMode="numeric" autoComplete="off" value={String(n)}
            required requiredMessage={numberRange(...LENGTH)} validate={checkLength} showErrors={showErrors}
            onSave={(v) => setLengths((l) => l.map((y, j) => (j === i ? Number(v) : y)))} />
        ))}
        {num('half_time_minutes', 'Half-time (minutes)', (n) => setF((x) => ({ ...x, half_time_minutes: n })))}
        {knockout && (
          <fieldset className="choices">
            <legend className="body-strong">If the Match is level at full time</legend>
            {decider(true, 'Extra time, then penalties')}
            {decider(false, 'Straight to penalties')}
          </fieldset>
        )}
        {knockout && f.extra_time && num('extra_time_periods', 'Extra-time periods', (n) => setF((x) => ({ ...x, extra_time_periods: n })))}
        {knockout && f.extra_time && num('extra_time_minutes', 'Minutes per extra-time period', (n) => setF((x) => ({ ...x, extra_time_minutes: n })))}
        <div>
          <label className="choice body">
            <input type="checkbox" checked={whole} aria-describedby="whole-round-note" onChange={(e) => setWhole(e.target.checked)} />
            Use for every Match in this round
          </label>
          <p id="whole-round-note" className="meta">{match.round}. Matches already live or finished don't change.</p>
        </div>
        <Problem text={problem} />
        <PrimaryButton label={whole ? "Save this round's settings" : "Save this Match's settings"} onClick={save} {...wait} />
        {(match.settings || whole) && online && !busy && <SecondaryButton label="Go back to the Season's settings" onClick={() => send(null, text(matchFormat(season)))} />}
      </form>
      <ConfirmSheet open={!!asking} title={whole ? `Change the settings of every ${match.round} Match still to play?` : `Change the settings of ${name}?`}
        before={text(now)} after={asking?.after ?? ''} actionLabel={whole ? "Change this round's settings" : "Change this Match's settings"} note={messages.logged_note}
        onConfirm={() => asking && onSave(asking.settings, whole)} onClose={() => setAsking(null)} />
    </>
  )
}
