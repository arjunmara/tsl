import type { OutboxEntry } from './commands'
import type { Structure } from './tournaments'
import type { Slot } from './draw'
import type { Team } from './teams'

/** The Draw as this device should show it: the read with this user's pending placements and send-backs laid over. */
export function overlayDraw(base: Slot[], queued: OutboxEntry[], seasonId: string): Slot[] {
  let slots = base.map((s) => ({ ...s }))
  for (const { name, args: a } of queued) {
    if (a.season_id !== seasonId) continue
    if (name === 'place_team_in_draw' && !slots.some((s) => s.grp === a.grp && s.pos === a.pos) && !slots.some((s) => s.teamId === a.team_id)) {
      slots.push({ id: String(a.slot_id), grp: Number(a.grp), pos: Number(a.pos), teamId: String(a.team_id) })
    } else if (name === 'unplace_team_from_draw') slots = slots.filter((s) => s.teamId !== a.team_id)
  }
  return slots
}

/** Round 1 of a knockout for n Teams, in bracket order: 2 is a Match, 1 a bye. Halved all the way down, so every half and quarter gets its share of byes. */
export function bracketTies(n: number): number[] {
  const halve = (k: number, size: number): number[] => (size <= 2 ? [k] : [...halve(Math.floor(k / 2), size / 2), ...halve(Math.ceil(k / 2), size / 2)])
  return halve(n, 2 ** Math.ceil(Math.log2(Math.max(n, 2))))
}

/** How many Pools a knockout of n Teams can be shown in, each with 3 Teams or more: 14 gives 1, 2 and 4. */
export function poolCounts(n: number): number[] {
  const out = [1]
  for (let k = 2; Math.floor(n / k) >= 3; k *= 2) out.push(k)
  return out
}

/**
 * The slots a Structure offers, as columns: groups (Group A, B, ...) or a knockout bracket, whole or cut into Pools. None for a
 * League. A Pool is a half or a quarter of the same bracket, so the count changes the view, never the Draw. `from` is the slot before its first.
 */
export function drawColumns(structure: Structure, approved: number, pools = 1): { grp: number; title: string; size: number; from: number }[] {
  if (structure.structure === 'groups_knockout' && structure.group_count && structure.teams_per_group) {
    return Array.from({ length: structure.group_count }, (_, i) => ({ grp: i + 1, title: `Group ${String.fromCharCode(65 + i)}`, size: structure.teams_per_group!, from: 0 }))
  }
  if (structure.structure !== 'knockout' || approved < 1) return []
  const ties = bracketTies(approved)
  const per = ties.length / pools
  let from = 0
  return Array.from({ length: pools }, (_, i) => {
    const size = ties.slice(i * per, (i + 1) * per).reduce((a, b) => a + b, 0)
    from += size
    return { grp: 0, title: pools > 1 ? `Pool ${String.fromCharCode(65 + i)}` : 'Bracket', size, from: from - size }
  })
}

/** Whether every approved Team is placed in the Draw: the rule behind the board's "Draw complete" and the Official Draw. */
export const drawComplete = (approved: Team[], slots: Slot[]) => approved.length > 0 && approved.every((t) => slots.some((s) => s.teamId === t.id))
