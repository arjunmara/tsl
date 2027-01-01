import { goalTypes, type GoalType, type MatchEvent } from '../../domain/console'
import { t } from '../../lang'

/** The tiles after the Players of a goal's details picker: how it was scored, or neither (which clears what was recorded). */
export const detailExtras = () => [...Object.entries(goalTypes).map(([value, label]) => ({ label: t(label), value })), { label: t('Open play, no assist'), value: 'none' }]

/** The commands for one tap in that picker: an assist, a goal type, or clearing whichever the goal has. Each changes only its own field. */
export function detailChanges(e: MatchEvent, pick: string): { name: string; args: Record<string, unknown>; patch: Partial<MatchEvent> }[] {
  const assist = (id: string | null) => ({ name: 'add_assist', args: { assist_id: id }, patch: { assistId: id } })
  const type = (g: GoalType | null) => ({ name: 'set_goal_type', args: { goal_type: g }, patch: { goalType: g } })
  if (pick === 'none') return [...(e.assistId ? [assist(null)] : []), ...(e.goalType ? [type(null)] : [])]
  return [Object.hasOwn(goalTypes, pick) ? type(pick as GoalType) : assist(pick)]
}
