import { useId, useState } from 'react'
import { runCommand, useOutbox } from '../../domain/commands'
import { messageFor } from '../../domain/messages'
import { PrimaryButton } from '../../ui/Button'
import { Sheet } from '../../ui/Sheet'
import { Problem } from '../auth/Screen'
import { useOnline } from '../app/online'

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/** Settings, last card (FT-16): deletes the current Season's Teams, Fixtures and results (app.reset_season) once the tournament's name is typed. */
export function ResetCard({ tournamentId, seasonId, number, name, onReset }: { tournamentId: string; seasonId: string; number: number; name: string; onReset: () => void }) {
  const online = useOnline()
  const waiting = useOutbox().entries.some((e) => e.scope === tournamentId && e.state === 'pending')
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const ids = useId()

  async function reset() {
    if (busy) return
    setBusy(true)
    setProblem(null)
    const r = await runCommand('reset_season', { season_id: seasonId, tournament_name: typed })
    setBusy(false)
    if (r.ok) onReset()
    else setProblem(messageFor(r.code))
  }

  return (
    <li className="card">
      <h3 className="body-strong">Reset tournament</h3>
      <p className="body">Clear Season {number} and open registration again, for example after a trial run.</p>
      <Problem text={problem} />
      {!online ? <p className="meta">Resetting the tournament needs a signal.</p>
        : waiting ? <p className="meta">Waiting for your changes to send.</p>
          : (
            <button type="button" className="ui-button ui-secondary ui-destructive" disabled={busy} onClick={() => (setTyped(''), setOpen(true))}>
              {busy ? 'Resetting…' : 'Reset tournament'}
            </button>
          )}
      <Sheet open={open} title={`Reset ${name}?`} describedBy={`${ids}-what`} onClose={() => setOpen(false)}>
        {({ close }) => (
          <>
            <div id={`${ids}-what`}>
              <p className="body"><strong>Deleted for good:</strong> every Team, Player and Staff member in Season {number}, their documents and photos, the Draw, the Fixtures and all results. This can't be undone.</p>
              <p className="body"><strong>Kept:</strong> your settings, rules, Sponsors, co-organisers, Scorers, plan, other Seasons and the Activity log.</p>
              <p className="body">If the registration deadline has passed, change the dates next so Teams can register.</p>
            </div>
            <div className="ui-field">
              <label className="body-strong" htmlFor={`${ids}-name`}>Type {name} to reset it</label>
              <input id={`${ids}-name`} className="ui-input" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
            </div>
            <div className="ui-sheet-actions">
              {same(typed, name) ? <PrimaryButton label="Reset tournament" onClick={() => (void reset(), close())} />
                : <PrimaryButton label="Reset tournament" disabled disabledReason="Type the tournament's name first." />}
              <button type="button" className="ui-button ui-secondary" data-autofocus onClick={close}>Cancel</button>
            </div>
          </>
        )}
      </Sheet>
    </li>
  )
}
