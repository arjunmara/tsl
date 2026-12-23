import { useId, useState } from 'react'
import { forgetRefused, send } from '../../domain/commands'
import { seasonMatches, withdrawEffect } from '../../domain/matches'
import { messageFor, messages } from '../../domain/messages'
import type { Team } from '../../domain/teams'
import { DestructiveButton } from '../../ui/Button'
import { Problem } from '../auth/Screen'

/**
 * "Remove this Team": Withdraw (Story 2.8) and, only until the tournament starts, Delete (delete_team, migration 0082), each with its Confirm sheet.
 * One group on the Team's page and beside the Teams chart. A refusal is said here in words and dropped.
 */
export function RemoveTeam({ team, tournamentId, seasonId, started, withdrawn, deleted }: {
  team: Team; tournamentId: string; seasonId: string; started: boolean; /** Gets what to tell the Organiser. */ withdrawn: (said: string) => void; deleted: () => void
}) {
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const id = useId()
  const canWithdraw = team.status !== 'withdrawn'
  // Read only when the Withdraw sheet opens; offline it uses the last read kept on the phone.
  // Kept with the Team it was read for, and cleared on each open, so a late read never shows another Team's or an old number.
  const [effectOf, setEffectOf] = useState<{ teamId: string; cancelled: number; walkovers: number; played: number } | null>(null)
  const effect = effectOf?.teamId === team.id ? effectOf : null
  const withdrawNote = effect && [
    effect.cancelled > 0 && `${effect.cancelled} unplayed ${effect.cancelled === 1 ? 'Fixture' : 'Fixtures'} will be cancelled.`,
    effect.played > 0 && `Its ${effect.played} played ${effect.played === 1 ? 'result becomes a 3–0 win' : 'results become 3–0 wins'} for the opponent.`,
    effect.walkovers > 0 && `Its knockout ${effect.walkovers === 1 ? 'tie goes' : 'ties go'} to the opponent as a walkover.`,
  ].filter(Boolean).join(' ')
  const countUnplayed = () => {
    const teamId = team.id
    setEffectOf(null)
    void seasonMatches(seasonId).then((r) => setEffectOf({ teamId, ...('matches' in r ? withdrawEffect(r.matches, teamId) : { cancelled: 0, walkovers: 0, played: 0 }) }))
  }
  async function run(name: 'withdraw_team' | 'delete_team') {
    if (busy) return
    setProblem(null)
    setBusy(true)
    const r = await send(name, { team_id: team.id }, { scope: tournamentId })
    setBusy(false)
    if (!r.ok && r.code !== 'queued') {
      if (r.commandId) void forgetRefused(r.commandId)
      return setProblem(messageFor(r.code))
    }
    if (name === 'delete_team') return deleted()
    const said = `${team.name} is withdrawn`
    withdrawn(r.code === 'queued' ? `${messages.offline} ${said} once it's sent.` : r.message ? `${said}. ${r.message}` : said)
  }
  if (!canWithdraw && started) return null
  return (
    <div className="remove-team" role="group" aria-labelledby={id}>
      <h3 className="body-strong" id={id}>Remove this Team</h3>
      {canWithdraw && (
        <div>
          <p className="meta">Dropped out? Withdraw it: the Team stays on record.</p>
          <DestructiveButton label="Withdraw team" sheetTitle={`Withdraw ${team.name}?`} before={`${team.name} can register and be placed in the Draw`}
            after={`${team.name} leaves the Draw and its link can only be read. This can't be undone`} actionLabel={`Withdraw ${team.name}`} onOpen={countUnplayed}
            note={withdrawNote || undefined} onConfirm={() => void run('withdraw_team')} />
        </div>
      )}
      {!started && (
        <div>
          <p className="meta">Added by mistake? Delete it: nothing is kept.</p>
          <DestructiveButton label="Delete team" sheetTitle={`Delete ${team.name}?`} before={`${team.name} is in the Teams list and its link works`}
            after={`${team.name}, its Players, Staff, documents and link are gone for good. This can't be undone`} actionLabel={`Delete ${team.name}`}
            note="If it's in the Draw or the Fixtures, all the Fixtures are cleared and you suggest them again."
            onConfirm={() => void run('delete_team')} />
        </div>
      )}
      <Problem text={problem} />
    </div>
  )
}
