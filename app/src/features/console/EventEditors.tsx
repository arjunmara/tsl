import type { Console, ConsoleTeam, MatchEvent } from '../../domain/console'
import { carded, eventMinute, eventText, goalsOf, scorerName, subChangeReason } from '../../domain/console'
import { t } from '../../lang'
import { EditEvent, EditGoal } from './EventLog'

export type Ask = { title: string; before: string; after: string; action: string; destructive?: boolean; run: () => void }

/**
 * The edit sheet of the Event log row being edited (a goal or another event) with the Confirm texts of its Save and Delete, shared by the console and
 * the finished Match's page (Story 4.6). change sends one edit in the event's own chain, takeAway deletes (or drops a queued) event.
 */
export function EventEditors({ c, home, away, editing, onClose, onAssist, picksOf, setProblem, ask, change, takeAway }: {
  c: Console; home: ConsoleTeam; away: ConsoleTeam; editing: string | null; onClose: () => void; onAssist: (id: string) => void
  picksOf: (t: ConsoleTeam) => Record<string, 'start' | 'bench'>; setProblem: (text: string) => void; ask: (a: Ask) => void
  change: (id: string, name: string, args: Record<string, unknown>, apply: (events: MatchEvent[]) => MatchEvent[]) => void; takeAway: (id: string) => void
}) {
  const teamOf = (id: string | null | undefined) => c.teams.find((t) => t.teamId === id)
  const patch = (id: string, p: Partial<MatchEvent>) => (events: MatchEvent[]) => events.map((x) => (x.id === id ? { ...x, ...p } : x))
  const editEvent = c.events.find((x) => x.id === editing && x.kind === 'goal')
  const editOther = c.events.find((x) => x.id === editing && x.kind !== 'goal')
  return (
    <>
      {editOther && (
        <EditEvent key={editOther.id} event={editOther} team={teamOf(editOther.teamId)} players={(teamOf(editOther.teamId)?.squad ?? []).filter((p) => editOther.kind !== 'card' || p.playerId === editOther.playerId || !carded(c.events, p.playerId, 'red', editOther.id))} onClose={onClose}
          onSave={(who, minute) => {
            const tm = teamOf(editOther.teamId)
            const player = who ?? editOther.playerId ?? null
            if (player === (editOther.playerId ?? null) && minute === editOther.minute) return
            const blocked = tm && editOther.kind === 'sub' && subChangeReason(tm, picksOf(tm), c.events, editOther.id, 'edit', player)
            if (blocked) return setProblem(blocked)
            const old = eventText(editOther, tm)
            const now = eventText({ ...editOther, playerId: player }, tm)
            ask({ title: t('Change "{old}" at {from} to "{now}" at {minute}′?', { old, from: eventMinute(editOther, c.rules), now, minute }), before: `${old} ${eventMinute(editOther, c.rules)}`, after: `${now} ${minute}′`, action: t('Save event'),
              run: () => change(editOther.id, 'edit_event', { player_id: player, own_goal: false, minute }, patch(editOther.id, { playerId: player, minute })) })
          }}
          onDelete={() => {
            const tm = teamOf(editOther.teamId)
            const blocked = tm && editOther.kind === 'sub' && subChangeReason(tm, picksOf(tm), c.events, editOther.id, 'delete', null)
            if (blocked) return setProblem(blocked)
            const text = eventText(editOther, tm)
            ask({ title: t('Delete "{text}" at {minute}?', { text, minute: eventMinute(editOther, c.rules) }), before: `${text} ${eventMinute(editOther, c.rules)}`, after: t('Deleted'), action: t('Delete event'), destructive: true, run: () => takeAway(editOther.id) })
          }} />
      )}
      {editEvent && (
        <EditGoal key={editEvent.id} event={editEvent} team={teamOf(editEvent.teamId)} players={teamOf(editEvent.teamId)?.squad ?? []}
          onClose={onClose} onAssist={() => onAssist(editEvent.id)}
          onSave={(who, minute) => {
            const tm = teamOf(editEvent.teamId)
            const was = editEvent.ownGoal ? 'own' : editEvent.playerId ?? 'unknown'
            const name = who === 'own' ? t('Own goal') : who === 'unknown' ? t('Unknown scorer') : tm?.squad.find((p) => p.playerId === who)?.name ?? t('Unknown scorer')
            const old = scorerName(editEvent, tm)
            const body = { player_id: who === 'own' || who === 'unknown' ? null : who, own_goal: who === 'own', minute }
            const next = patch(editEvent.id, { playerId: body.player_id, ownGoal: body.own_goal, minute, assistId: body.own_goal || body.player_id === editEvent.assistId ? null : editEvent.assistId })
            if (who === was && minute === editEvent.minute) return
            const player = who !== was
            const m = eventMinute(editEvent, c.rules)
            ask({ title: player ? (minute !== editEvent.minute ? t('Change the {m} goal from {old} to {name} at {minute}′?', { m, old, name, minute }) : t('Change the {m} goal from {old} to {name}?', { m, old, name }))
                : t('Change the {m} goal to {minute}′?', { m, minute }),
              before: player ? `${old} ${m}` : m, after: player ? `${name} ${minute}′` : `${minute}′`, action: t('Save goal'), run: () => change(editEvent.id, 'edit_event', body, next) })
          }}
          onDelete={() => {
            const tm = teamOf(editEvent.teamId)
            const rest = c.events.filter((x) => x.id !== editEvent.id)
            const who = scorerName(editEvent, tm)
            const m = eventMinute(editEvent, c.rules)
            const score = `${goalsOf(rest, home.teamId)}–${goalsOf(rest, away.teamId)}`
            ask({ title: editEvent.ownGoal || !editEvent.playerId ? t('Delete the {m} goal ({who})? The score becomes {score}.', { m, who: who.toLowerCase(), score })
                : t('Delete the {m} goal by {who}? The score becomes {score}.', { m, who, score }),
              before: t('{m} goal', { m }), after: t('Deleted'), action: t('Delete goal'), destructive: true, run: () => takeAway(editEvent.id) })
          }} />
      )}
    </>
  )
}
