import { useState } from 'react'
import { forgetRefused, send } from '../../domain/commands'
import { messageFor } from '../../domain/messages'
import type { Team } from '../../domain/teams'
import { DestructiveButton } from '../../ui/Button'
import { Problem } from '../auth/Screen'

/** "Delete team" with its Confirm sheet, on the Team's page and beside the Teams chart; only until the tournament starts (delete_team, migration 0082). */
export function DeleteTeam({ team, tournamentId, deleted }: { team: Team; tournamentId: string; deleted: () => void }) {
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  async function remove() {
    if (busy) return
    setProblem(null)
    setBusy(true)
    const r = await send('delete_team', { team_id: team.id }, { scope: tournamentId })
    setBusy(false)
    if (r.ok || r.code === 'queued') return deleted()
    if (r.commandId) void forgetRefused(r.commandId)
    setProblem(messageFor(r.code))
  }
  return (
    <>
      <DestructiveButton label="Delete team" sheetTitle={`Delete ${team.name}?`} before={`${team.name} is in the Teams list and its link works`}
        after={`${team.name}, its Players, Staff, documents and link are gone for good. This can't be undone`} actionLabel={`Delete ${team.name}`}
        note="If it's in the Draw or the Fixtures, all the Fixtures are cleared and you suggest them again."
        onConfirm={() => void remove()} />
      <Problem text={problem} />
    </>
  )
}
