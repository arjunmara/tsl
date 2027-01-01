import { t } from '../lang'
import { runCommand, type CommandResult } from './commands'
import { capMs, reachedLimit, serverNow } from './clock'
import { inZone } from './format'
import { supabase } from './supabase'

// The scoring console's pre-match (Story 4.2, FR-22): who holds scoring, the line-ups and the kit colours of the day.

export type SquadPlayer = { playerId: string; name: string; shirt: number | null }
export type Lineup = { starters: string[]; bench: string[]; kitColour: string; formation?: string | null; version: number }
export type ConsoleTeam = { teamId: string; name: string; code: string; registeredKit: string | null; side: 'home' | 'away'; squad: SquadPlayer[]; lineup: Lineup | null
  /** The Team's latest confirmed line-up in another Match (or its returning Team's), for "Use last line-up". */
  lastLineup: { starters: string[]; bench: string[]; kitColour: string; formation?: string | null; matchLabel: string | null } | null }
/** The Match clock (Story 4.3): elapsedMs plus, while running, the time since anchorAt. period 0: not started; interval: between periods. */
export type ClockState = { running: boolean; anchorAt: string | null; elapsedMs: number; period: number; interval: boolean
  /** This period's time limit in ms and whether added time was asked for (0060); no limit on a clock started before it. */
  limitMs: number | null; added: boolean }
/** A Period divider (or clock correction) of the Event log; home and away: the score then. */
export type MatchEvent = {
  id: string; kind: 'period_start' | 'period_end' | 'match_end' | 'clock_set' | 'goal' | EventKind; period: number; minute: number; enteredAt: string; home: number | null; away: number | null
  /** Goals (Story 4.4): the Team it counts for, the scorer (none: own goal or unknown scorer), the assist, and the goal's version for edits. */
  teamId?: string | null; playerId?: string | null; assistId?: string | null; ownGoal?: boolean; version?: number
  /** How the goal was scored (0092); null: open play, or not recorded. */
  goalType?: GoalType | null
  /** Cards, subs and the rest (Story 4.5): the card, the Player coming on (a sub: playerId goes off) and the clock's milliseconds in the period. */
  card?: 'yellow' | 'red' | null; playerOnId?: string | null; clockMs?: number | null
}
export type GoalType = 'penalty' | 'free_kick' | 'corner'
export const goalTypes: Record<GoalType, string> = { penalty: 'Penalty', free_kick: 'Free kick', corner: 'Direct from corner' }
export type EventKind = 'card' | 'foul' | 'sub' | 'timeout' | 'missed_penalty'
export type Console = {
  match: { id: string; seasonId: string; tournamentId: string; stage: string; round: string; label: string | null; kickOff: string | null; status: string; seasonStatus: string; version: number
    /** The shootout (a level knockout Match) and the Awards (Story 4.6), in the line-up's home and away order. */
    homeId: string | null; awayId: string | null; homePens: number | null; awayPens: number | null; momId: string | null; fairId: string | null; walkover: boolean }
  /** periods: regular periods; extraTimePeriods: 0 unless this is a knockout Match with extra time on. */
  rules: { starters: number; maxBench: number; periods: number; extraTimePeriods: number; periodMinutes: number; extraTimeMinutes: number
    /** One length in minutes per regular period, and the Format's clock (0060). */
    periodLengths: number[]; clockFormat: 'running' | 'stopped'
    /** Season settings (Story 4.5); null when off. */
    foulWarning: number | null; timeoutsPerPeriod: number | null; limitedSubs: boolean; maxSubs: number | null; powerPlayMinutes: number | null }
  clock: ClockState
  score: { home: number; away: number }
  /** Newest first. */
  events: MatchEvent[]
  /** This device holds scoring; held: some device does; onAir: this is the Tournament's On-air Match. */
  holder: boolean; held: boolean; onAir: boolean
  /** Home first. */
  teams: ConsoleTeam[]
}

type Row = {
  match: { id: string; season_id: string; tournament_id: string; stage: string; round: string; label: string | null; kick_off: string | null; status: string; season_status: string; version: number
    home_team_id?: string | null; away_team_id?: string | null; home_pens?: number | null; away_pens?: number | null; mom_player_id?: string | null; fair_player_id?: string | null; walkover?: boolean }
  rules: { starters: number; max_bench: number; periods: number; extra_time_periods: number; period_minutes?: number; extra_time_minutes?: number; period_lengths?: number[]; clock?: 'running' | 'stopped' | null
    foul_warning?: number | null; timeouts_per_period?: number | null; substitutions?: string; max_substitutions?: number | null; power_play_minutes?: number | null }
  clock: { running: boolean; anchor_at: string | null; elapsed_ms: number; period: number; interval: boolean; limit_ms?: number | null; added?: boolean }
  score: { home: number; away: number }
  events: { id: string; kind: MatchEvent['kind']; period: number; minute: number; entered_at: string; home: number | null; away: number | null
    team_id?: string | null; player_id?: string | null; assist_id?: string | null; goal_type?: GoalType | null; own_goal?: boolean; version?: number
    card?: 'yellow' | 'red' | null; player_on_id?: string | null; clock_ms?: number | null }[]
  holder: boolean; held: boolean; on_air: boolean
  teams: { team_id: string; name: string; code: string; registered_kit: string | null; side: 'home' | 'away'; squad: { player_id: string; name: string; shirt: number | null }[]
    lineup: { starters: string[]; bench: string[]; kit_colour: string; formation?: string | null; version: number } | null
    last_lineup?: { starters: string[]; bench: string[]; kit_colour: string; formation?: string | null; match_label: string | null } | null }[]
}

/** The console of one Match for an Organiser or an approved Scorer phone: 'none' for anyone else or an unknown Match. */
export async function readConsole(matchId: string): Promise<Console | 'none' | { code: 'offline' | 'unknown' }> {
  try {
    const { data, error, status } = await supabase.schema('app').rpc('console_match', { p_match_id: matchId })
    if (error) return { code: status === 0 || !navigator.onLine ? 'offline' : 'unknown' }
    if (!data) return 'none'
    const r = data as Row
    const rules = { starters: r.rules.starters, maxBench: r.rules.max_bench, periods: r.rules.periods, extraTimePeriods: r.rules.extra_time_periods,
        periodMinutes: r.rules.period_minutes ?? 20, extraTimeMinutes: r.rules.extra_time_minutes ?? 5,
        periodLengths: r.rules.period_lengths ?? Array(r.rules.periods).fill(r.rules.period_minutes ?? 20), clockFormat: r.rules.clock === 'running' ? 'running' as const : 'stopped' as const,
        foulWarning: r.rules.foul_warning ?? null, timeoutsPerPeriod: r.rules.timeouts_per_period ?? null, limitedSubs: r.rules.substitutions === 'limited',
        maxSubs: r.rules.max_substitutions ?? null, powerPlayMinutes: r.rules.power_play_minutes ?? null }
    // A clock started before 0060 has no stored limit: it takes the period's length from the Format, so it still runs out.
    const limitMs = r.clock.limit_ms ?? (r.clock.period > 0 && !r.clock.interval ? periodLength(rules, r.clock.period) * 60000 : null)
    return {
      match: { id: r.match.id, seasonId: r.match.season_id, tournamentId: r.match.tournament_id, stage: r.match.stage, round: r.match.round, label: r.match.label,
        kickOff: r.match.kick_off, status: r.match.status, seasonStatus: r.match.season_status, version: r.match.version,
        homeId: r.match.home_team_id ?? null, awayId: r.match.away_team_id ?? null, homePens: r.match.home_pens ?? null, awayPens: r.match.away_pens ?? null, momId: r.match.mom_player_id ?? null, fairId: r.match.fair_player_id ?? null, walkover: !!r.match.walkover },
      rules,
      clock: { running: r.clock.running, anchorAt: r.clock.anchor_at, elapsedMs: r.clock.elapsed_ms, period: r.clock.period, interval: r.clock.interval,
        limitMs, added: !!r.clock.added },
      score: r.score,
      events: r.events.map((e) => ({ id: e.id, kind: e.kind, period: e.period, minute: e.minute, enteredAt: e.entered_at, home: e.home, away: e.away,
        teamId: e.team_id, playerId: e.player_id, assistId: e.assist_id, goalType: e.goal_type, ownGoal: e.own_goal, version: e.version,
        card: e.card, playerOnId: e.player_on_id, clockMs: e.clock_ms })),
      holder: r.holder, held: r.held, onAir: r.on_air,
      teams: r.teams.map((t) => ({ teamId: t.team_id, name: t.name, code: t.code, registeredKit: t.registered_kit, side: t.side,
        squad: t.squad.map((p) => ({ playerId: p.player_id, name: p.name, shirt: p.shirt })),
        lineup: t.lineup && { starters: t.lineup.starters, bench: t.lineup.bench, kitColour: t.lineup.kit_colour, formation: t.lineup.formation ?? null, version: t.lineup.version },
        lastLineup: t.last_lineup ? { starters: t.last_lineup.starters, bench: t.last_lineup.bench, kitColour: t.last_lineup.kit_colour, formation: t.last_lineup.formation ?? null, matchLabel: t.last_lineup.match_label } : null })),
    }
  } catch {
    return { code: 'offline' }
  }
}

/** Opening a Match takes scoring when nobody holds it. Needs a signal, so it is never queued. 'scoring_elsewhere': read-only. */
export const takeScoring = (seasonId: string, matchId: string): Promise<CommandResult> =>
  runCommand('take_scoring', { season_id: seasonId, match_id: matchId })

// Hand over and take over scoring (Story 4.8, FR-3). None of these is queued: each needs a signal.
/** What the console polls every 2 s: who holds the Match, this phone's own ask and, for the holder, the phones it can hand over to. */
export type ScoringState = { version: number; stamp: string; status: string; held: boolean; mine: boolean; holderLabel: string | null
  request: { id: string; status: 'pending' | 'approved' | 'declined' | 'expired' } | null; devices: { id: string; label: string }[] }
/** The state of one Match's scoring; null when it can't be read (no signal, no access, or an answer in another shape). Never throws. */
export async function readScoringState(matchId: string): Promise<ScoringState | null> {
  try {
    const { data, error } = await supabase.schema('app').rpc('scoring_state', { p_match_id: matchId })
    const r = data as { version?: number; stamp: string; status: string; held: boolean; mine: boolean; holder_label: string | null; request: ScoringState['request']; devices: ScoringState['devices'] } | null
    if (error || !r || typeof r.version !== 'number') return null
    return { version: r.version, stamp: r.stamp ?? '', status: r.status, held: r.held, mine: r.mine, holderLabel: r.holder_label, request: r.request ?? null, devices: r.devices ?? [] }
  } catch {
    return null
  }
}
export const handOverScoring = (seasonId: string, matchId: string, deviceId: string, expectedVersion: number): Promise<CommandResult> =>
  runCommand('hand_over_scoring', { season_id: seasonId, match_id: matchId, device_id: deviceId, expected_version: expectedVersion })
export const askTakeOver = (seasonId: string, matchId: string): Promise<CommandResult> => runCommand('ask_take_over', { season_id: seasonId, match_id: matchId })
export const takeOverScoring = (seasonId: string, matchId: string): Promise<CommandResult> => runCommand('take_over_scoring', { season_id: seasonId, match_id: matchId })
export const answerTakeOver = (seasonId: string, requestId: string, approve: boolean): Promise<CommandResult> =>
  runCommand(approve ? 'approve_take_over' : 'decline_take_over', { season_id: seasonId, request_id: requestId })

/** A pending ask for the Organiser's prompt. */
export type TakeoverAsk = { id: string; seasonId: string; label: string; homeCode: string | null; awayCode: string | null; holderLabel: string | null }
/** The Tournament's pending asks, and whether polling is worth it (a live Match, or one scheduled today). null: can't be read. */
export async function readTakeovers(tournamentId: string): Promise<TakeoverAsk[] | null> {
  try {
    const { data, error } = await supabase.schema('app').rpc('takeover_requests', { p_tournament_id: tournamentId })
    if (error || !Array.isArray(data)) return null
    return (data as { id: string; season_id: string; label: string; home_code: string | null; away_code: string | null; holder_label: string | null }[])
      .map((r) => ({ id: r.id, seasonId: r.season_id, label: r.label, homeCode: r.home_code, awayCode: r.away_code, holderLabel: r.holder_label }))
  } catch {
    return null
  }
}
/** True while the Tournament has a live Match, one held by a phone or one scheduled today (Nepal time): the only time an ask can come. null: can't be read. */
export async function matchesToday(tournamentId: string): Promise<boolean | null> {
  try {
    const { data, error } = await supabase.schema('app').from('match').select('status, kick_off, scoring_device').eq('tournament_id', tournamentId).in('status', ['live', 'scheduled'])
    if (error || !data) return null
    return (data as { status: string; kick_off: string | null; scoring_device: string | null }[]).some((m) => m.status === 'live' || m.scoring_device !== null || (m.kick_off !== null && inZone(m.kick_off).date === inZone(serverNow()).date))
  } catch {
    return null
  }
}

/** A Scorer phone's Matches: the live ones and the next scheduled one. */
export type ScorerMatch = { matchId: string; round: string; label: string | null; kickOff: string | null; status: string; homeCode: string | null; awayCode: string | null; held: boolean; mine: boolean }
export async function scorerMatches(seasonId: string): Promise<ScorerMatch[] | { code: 'offline' | 'unknown' }> {
  try {
    const { data, error, status } = await supabase.schema('app').rpc('scorer_matches', { p_season_id: seasonId })
    if (error) return { code: status === 0 || !navigator.onLine ? 'offline' : 'unknown' }
    return (data as { match_id: string; round: string; label: string | null; kick_off: string | null; status: string; home_code: string | null; away_code: string | null; held: boolean; mine: boolean }[])
      .map((r) => ({ matchId: r.match_id, round: r.round, label: r.label, kickOff: r.kick_off, status: r.status, homeCode: r.home_code, awayCode: r.away_code, held: r.held, mine: r.mine }))
  } catch {
    return { code: 'offline' }
  }
}

/** A finished Match this phone scored (0068). */
export type ScoredMatch = { matchId: string; round: string; label: string | null; homeCode: string | null; awayCode: string | null; hg: number | null; ag: number | null }
export async function scoredMatches(seasonId: string): Promise<ScoredMatch[] | { code: 'offline' | 'unknown' }> {
  try {
    const { data, error, status } = await supabase.schema('app').rpc('scored_matches', { p_season_id: seasonId })
    if (error) return { code: status === 0 || !navigator.onLine ? 'offline' : 'unknown' }
    return ((data ?? []) as { match_id: string; round: string; label: string | null; home_code: string | null; away_code: string | null; hg: number | null; ag: number | null }[])
      .map((r) => ({ matchId: r.match_id, round: r.round, label: r.label, homeCode: r.home_code, awayCode: r.away_code, hg: r.hg, ag: r.ag }))
  } catch {
    return { code: 'offline' }
  }
}

/** Why the line-up can't be confirmed yet, in words (the server says the same); null when it can. */
export function lineupReason(starters: number, bench: number, rules: Console['rules']): string | null {
  if (starters !== rules.starters) {
    return rules.starters === 1 ? t("Line-up needs 1 starter. You've picked {picked}.", { picked: starters })
      : t("Line-up needs {n} starters. You've picked {picked}.", { n: rules.starters, picked: starters })
  }
  if (bench > rules.maxBench) return t("Bench can hold up to {n}. You've picked {picked}.", { n: rules.maxBench, picked: bench })
  return null
}

// The Match clock (Story 4.3). Every phone shows the same time: elapsedMs plus, while running, the server-corrected time since anchorAt.

/** The clock's time in milliseconds at `now`: never past the period's limit unless added time was asked for (0060). */
export const elapsedAt = (c: ClockState, now: Date): number =>
  capMs(c.elapsedMs + (c.running && c.anchorAt ? Math.max(0, now.getTime() - Date.parse(c.anchorAt)) : 0), c.limitMs, c.added)

/** The running period has reached its limit: the console says "Time up". Not between periods, not before kick-off. */
export const timeUp = (c: ClockState, now: Date): boolean => c.period > 0 && !c.interval && reachedLimit(elapsedAt(c, now), c.limitMs, c.added)

/** The length of period `p` (regular or extra time) in minutes. */
export const periodLength = (rules: Console['rules'], p: number): number =>
  p <= rules.periods ? rules.periodLengths?.[p - 1] ?? rules.periodMinutes : rules.extraTimeMinutes

/** The minute of an event in words: "12′", or "20+2′" when it was entered in added time (the stored minute is the period's last, its clock time is past the limit). */
export function eventMinute(e: MatchEvent, rules: Console['rules']): string {
  let end = 0
  for (let p = 1; p <= e.period; p++) end += periodLength(rules, p)
  const over = (e.clockMs ?? 0) - periodLength(rules, e.period) * 60000
  return e.clockMs != null && over > 0 && e.minute === end ? `${end}+${Math.floor(over / 60000) + 1}′` : `${e.minute}′`
}

/** The minute for a screen reader: "12 minutes", "1 minute", "45 plus 2 minutes". */
export const minuteSaid = (e: MatchEvent, rules: Console['rules']): string => {
  const m = eventMinute(e, rules).replace('′', '')
  // "45 plus 2 minutes", "45 plus 1 minute", "1 minute": the noun follows the last number said.
  const [a = '', b] = m.split('+')
  if (b === undefined) return a === '1' ? t('1 minute') : t('{m} minutes', { m })
  return b === '1' ? t('{a} plus 1 minute', { a }) : t('{a} plus {b} minutes', { a, b })
}

/** "12:40"; past an hour the minutes keep counting ("105:00"). */
export const formatClock = (ms: number): string => {
  const t = Math.floor(Math.max(0, ms) / 1000)
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`
}

/** "14:05" or "105:00" as milliseconds; null when it isn't a time. */
export function parseClock(text: string): number | null {
  const m = /^(\d{1,3}):([0-5]\d)$/.exec(text.trim())
  return m && Number(m[1]) <= 360 && (Number(m[1]) < 360 || m[2] === '00') ? (Number(m[1]) * 60 + Number(m[2])) * 1000 : null
}

/** "1st half" and "2nd half" for two periods, quarters for four, else "period 3"; then "extra time", "extra time 2". */
export function periodName(n: number, rules: Pick<Console['rules'], 'periods'>): string {
  if (n > rules.periods) return n === rules.periods + 1 ? t('extra time') : t('extra time {n}', { n: n - rules.periods })
  return rules.periods === 2 ? [t('1st half'), t('2nd half')][n - 1]! : rules.periods === 4 ? [t('1st quarter'), t('2nd quarter'), t('3rd quarter'), t('4th quarter')][n - 1]! : t('period {n}', { n })
}

export type ClockOp = 'start' | 'pause' | 'next' | 'set' | 'end' | 'undo' | 'add'
export const clockCommand: Record<ClockOp, string> = { start: 'start_clock', pause: 'pause_clock', next: 'next_period', set: 'set_clock', end: 'end_match', undo: 'undo_period', add: 'add_time' }

/** The period button(s) now: what each does and the command it sends, as the server decides it. None before kick-off. */
export function periodButtons(c: ClockState, rules: Console['rules'], level = false): { label: string; op: 'next' | 'end' }[] {
  const last = rules.periods + rules.extraTimePeriods
  if (c.period === 0) return []
  if (c.interval) return [{ label: t('Start {period}', { period: periodName(c.period + 1, rules) }), op: 'next' }]
  // A level knockout goes to extra time; a decided one can only end (UX-6).
  if (c.period === rules.periods && rules.extraTimePeriods > 0) return level ? [{ label: t('Start extra time'), op: 'next' }] : [{ label: t('End the match'), op: 'end' }]
  if (c.period >= last) return [{ label: t('End the match'), op: 'end' }]
  return [{ label: c.period === 1 && rules.periods === 2 ? t('Start half-time') : t('Start interval'), op: 'next' }]
}

/** What a clock command does to the clock and the Match status on this phone, mirroring the server; null when the server would refuse it. */
export function stepClock(c: ClockState, op: ClockOp, at: Date, rules: Console['rules'], ms?: number, resume?: boolean): { clock: ClockState; status?: string; event?: MatchEvent['kind']; undo?: boolean } | null {
  const stamp = at.toISOString()
  const el = elapsedAt(c, at)
  const to = (p: Partial<ClockState>): ClockState => ({ ...c, anchorAt: stamp, ...p })
  if (op === 'start') {
    if (c.running || c.interval) return null
    return c.period === 0 ? { clock: to({ running: true, elapsedMs: 0, period: 1, limitMs: periodLength(rules, 1) * 60000, added: false }), status: 'live', event: 'period_start' } : { clock: to({ running: true }) }
  }
  if (op === 'pause') return c.running ? { clock: to({ running: false, elapsedMs: el }) } : null
  if (c.period === 0) return null
  // Undo of an interval ("Start half-time"): the clock leaves it, running or paused as it was; the period_end divider goes (see dropPeriodEnd).
  if (op === 'undo') return c.interval ? { clock: to({ running: !!resume, interval: false, elapsedMs: resume ? el : c.elapsedMs }), undo: true } : null
  if (op === 'set') return ms == null || ms < 0 ? null : { clock: to({ elapsedMs: capMs(ms, c.limitMs, c.added) }), event: 'clock_set' }
  // Added time: a running period at its limit, in a running-clock Format; it counts on from the limit.
  if (op === 'add') return c.limitMs != null && rules.clockFormat === 'running' && timeUp(c, at) ? { clock: to({ running: true, elapsedMs: c.running ? c.elapsedMs + Math.max(0, at.getTime() - Date.parse(c.anchorAt ?? stamp)) : c.limitMs, added: true }) } : null
  if (op === 'end') return { clock: to({ running: false, elapsedMs: el }), status: 'finished', event: 'match_end' }
  // Whether a next period exists; the score (level or not) only decides which button the console shows.
  const btn = periodButtons(c, rules, true)[0]
  if (!btn || btn.op !== 'next') return null
  if (c.interval || (c.period === rules.periods && rules.extraTimePeriods > 0)) return { clock: to({ running: true, elapsedMs: 0, period: c.period + 1, interval: false, limitMs: periodLength(rules, c.period + 1) * 60000, added: false }), event: 'period_start' }
  return { clock: to({ running: false, elapsedMs: el, interval: true }), event: 'period_end' }
}

/** The events without the newest divider that ended `period`: what undo_period takes back. */
export function dropPeriodEnd(events: MatchEvent[], period: number): MatchEvent[] {
  const i = events.findIndex((e) => e.kind === 'period_end' && e.period === period)
  return i < 0 ? events : events.filter((_, j) => j !== i)
}

/**
 * A console read with the commands still queued applied as the live console applies them (Story 4.7). `applied`: the command ids already in
 * it (the kept console knows which it holds); each other entry goes on by its own time, `at`, so the queue's replay shows the same Match.
 */
export function applyQueued(c: Console, queued: { name: string; args: Record<string, unknown>; commandId: string; enteredAt: string }[], applied: string[]): Console {
  let x = c
  const patch = (id: unknown, p: (e: MatchEvent) => Partial<MatchEvent>) => (x = { ...x, events: x.events.map((e) => (e.id === id ? { ...e, ...p(e) } : e)) })
  for (const { name, args: a, commandId: id, enteredAt } of queued) {
    if (applied.includes(id) || (a.match_id && a.match_id !== c.match.id)) continue
    const at = String(a.at ?? enteredAt)
    const op = (Object.keys(clockCommand) as ClockOp[]).find((k) => clockCommand[k] === name)
    if (op) {
      // Its divider (the command id) is already in the read: the server applied it and the reply was lost.
      if (x.events.some((e) => e.id === id)) continue
      const step = stepClock(x.clock, op, new Date(at), x.rules, a.elapsed_ms as number | undefined, a.resume as boolean | undefined)
      if (!step) continue
      const [h, w] = x.teams
      x = { ...x, clock: step.clock, match: { ...x.match, status: step.status ?? x.match.status, version: Math.max(x.match.version, Number(a.expected_version) + 1) },
        events: step.event ? [{ id, kind: step.event, period: step.clock.period, minute: Math.floor(step.clock.elapsedMs / 60000), enteredAt: at,
          home: h ? goalsOf(x.events, h.teamId) : 0, away: w ? goalsOf(x.events, w.teamId) : 0 }, ...x.events] : step.undo ? dropPeriodEnd(x.events, step.clock.period) : x.events }
    } else if ((name === 'record_goal' || name === 'record_event') && !x.events.some((e) => e.id === id)) {
      const goal = name === 'record_goal'
      x = { ...x, events: [{ id, kind: goal ? 'goal' : a.kind as EventKind, period: a.period as number, minute: a.minute as number, enteredAt: at, home: null, away: null, version: 1,
        teamId: a.team_id as string, playerId: (a.player_id as string | null) ?? null,
        ...(goal ? { assistId: null, ownGoal: !!a.own_goal, clockMs: (a.clock_ms as number | undefined) ?? null } : { playerOnId: (a.player_on_id as string | null) ?? null, card: (a.card as 'yellow' | 'red' | null) ?? null, clockMs: a.clock_ms as number }) }, ...x.events] }
    } else if (name === 'add_assist') patch(a.event_id, () => ({ assistId: a.assist_id as string | null }))
    else if (name === 'set_goal_type') patch(a.event_id, () => ({ goalType: a.goal_type as GoalType | null }))
    else if (name === 'edit_event') patch(a.event_id, (e) => e.kind === 'goal'
      ? { playerId: a.player_id as string | null, ownGoal: !!a.own_goal, minute: (a.minute as number | undefined) ?? e.minute, assistId: a.own_goal || a.player_id === e.assistId ? null : e.assistId }
      : { playerId: a.player_id as string | null, minute: (a.minute as number | undefined) ?? e.minute })
    else if (name === 'delete_event') x = { ...x, events: x.events.filter((e) => e.id !== a.event_id) }
    else if (name === 'confirm_lineups') {
      const sides = [a.home, a.away] as { team_id: string; kit_colour: string; formation?: string | null; starters: string[]; bench: string[] }[]
      x = { ...x, teams: x.teams.map((t) => { const s = sides.find((y) => y.team_id === t.teamId); return s ? { ...t, lineup: { starters: s.starters, bench: s.bench, kitColour: s.kit_colour, formation: s.formation ?? null, version: (t.lineup?.version ?? 0) + 1 } } : t }) }
    }
  }
  return x
}

/** A divider in words: "2nd half started · 2 – 3". Null for events the log doesn't show. */
export function dividerText(e: MatchEvent, rules: Console['rules']): string | null {
  const score = ` · ${e.home ?? 0} – ${e.away ?? 0}`
  if (e.kind === 'period_start') return `${t('{period} started', { period: periodName(e.period, rules).replace(/^./, (x) => x.toUpperCase()) })}${score}`
  if (e.kind === 'period_end') return `${e.period === 1 && rules.periods === 2 ? t('Half-time started') : t('Interval started')}${score}`
  if (e.kind === 'match_end') return `${t('Match ended')}${score}`
  return null
}

// Goals (Story 4.4). The score is never typed or stored on the phone: it is the undeleted goal events per Team.

/** Player names by id, filled when a console opens, for the hand-back's words. */
export const playerNames = new Map<string, string>()

/** The goals a Team has (an own goal counts for the Team it was recorded for). */
export const goalsOf = (events: MatchEvent[], teamId: string): number => events.filter((e) => e.kind === 'goal' && e.teamId === teamId).length

/** The minute of a goal: the minutes of the earlier periods, plus the whole minutes elapsed in this one, plus 1. */
export function goalMinute(c: ClockState, rules: Console['rules'], at: Date): number {
  let earlier = 0
  for (let p = 1; p < c.period; p++) earlier += periodLength(rules, p)
  // At the limit the minute stays the period's last, in added time too.
  const here = Math.floor(elapsedAt(c, at) / 60000) + 1
  return earlier + (c.limitMs == null ? here : Math.min(here, Math.ceil(c.limitMs / 60000)))
}

/** Who scored, in words: the Player's name, "Own goal" or "Unknown scorer". */
export const scorerName = (e: MatchEvent, team: ConsoleTeam | undefined): string =>
  e.ownGoal ? t('Own goal') : e.playerId ? team?.squad.find((p) => p.playerId === e.playerId)?.name ?? t('Unknown scorer') : t('Unknown scorer')

/** Usual formations by the number of outfield starters; a Season with another number offers none. */
export const FORMATIONS: Record<number, string[]> = {
  4: ['1-2-1', '2-2', '3-1'], 5: ['2-2-1', '2-1-2', '3-1-1'], 6: ['2-3-1', '3-2-1', '2-2-2'], 7: ['3-3-1', '2-3-2', '3-2-2'], 8: ['3-3-2', '3-2-3', '2-4-2'],
  10: ['4-3-3', '4-4-2', '4-2-3-1', '3-5-2', '3-4-3', '4-1-4-1', '4-5-1', '5-3-2', '5-4-1'],
}

/** A Team's starters from the line-up picks (before any substitution). */
export const starters = (t: ConsoleTeam, picks: Record<string, 'start' | 'bench'>): SquadPlayer[] => t.squad.filter((p) => picks[p.playerId] === 'start')

// Cards, fouls, substitutions, timeouts and power play (Story 4.5). Everything is derived from the event list, so a delete or edit re-derives it.

/** Oldest first by time; events at the same time keep the order they were recorded in (the list is newest first), as the server's created_at does. */
const chronological = (events: MatchEvent[]) => [...events].reverse().sort((a, b) => Date.parse(a.enteredAt) - Date.parse(b.enteredAt))

/** True when a Player holds a card of this colour in the Match; `but` leaves one event out (the card being edited). */
export const carded = (events: MatchEvent[], playerId: string, card: 'yellow' | 'red', but?: string): boolean =>
  events.some((e) => e.kind === 'card' && e.card === card && e.playerId === playerId && e.id !== but)

/** On the pitch now (the starters with each sub applied in order, as the server does) and the rest of the line-up, in Squad order. */
export function pitchOf(t: ConsoleTeam, picks: Record<string, 'start' | 'bench'>, events: MatchEvent[]): { on: SquadPlayer[]; bench: SquadPlayer[] } {
  const on = new Set(starters(t, picks).map((p) => p.playerId))
  for (const e of chronological(events)) {
    if (e.kind === 'sub' && e.teamId === t.teamId && e.playerId && e.playerOnId && on.has(e.playerId) && !on.has(e.playerOnId)) {
      on.delete(e.playerId)
      on.add(e.playerOnId)
    }
  }
  // A red-carded Player has left the pitch for good.
  const red = new Set(events.filter((e) => e.kind === 'card' && e.card === 'red' && e.teamId === t.teamId).map((e) => e.playerId))
  return { on: t.squad.filter((p) => on.has(p.playerId) && !red.has(p.playerId)), bench: t.squad.filter((p) => !on.has(p.playerId) && picks[p.playerId] && !red.has(p.playerId)) }
}

/** The period a Team's foul count is for: extra time carries the last regular period's count. */
const foulPeriod = (c: Console): number => Math.min(c.clock.period, c.rules.periods)
/** Fouls count per regular period; in extra time the last regular period's count carries on and the extra-time fouls add to it. */
export const foulsIn = (c: Console, teamId: string): number =>
  c.events.filter((e) => e.kind === 'foul' && e.teamId === teamId && (e.period === foulPeriod(c) || (c.clock.period > c.rules.periods && e.period > c.rules.periods))).length

/** Why a Team can't take a timeout now, in words; null when it can (the server says the same). Null too when the Format has none. */
export function timeoutReason(c: Console, t_: ConsoleTeam): string | null {
  const per = c.rules.timeoutsPerPeriod
  if (!per) return null
  if (c.clock.period > c.rules.periods) return t('No timeouts in extra time.')
  const used = c.events.filter((e) => e.kind === 'timeout' && e.teamId === t_.teamId && e.period === c.clock.period).length
  if (used < per) return null
  const code = t_.code
  const half = c.rules.periods === 2
  return per === 1 ? (half ? t('{code} has used its timeout this half.', { code }) : t('{code} has used its timeout this period.', { code }))
    : half ? t('{code} has used all {n} timeouts this half.', { code, n: per }) : t('{code} has used all {n} timeouts this period.', { code, n: per })
}

/** Why a Team can't make another substitution, in words; null when it can. */
export function subsReason(c: Console, t_: ConsoleTeam): string | null {
  const max = c.rules.limitedSubs ? c.rules.maxSubs : null
  return max != null && c.events.filter((e) => e.kind === 'sub' && e.teamId === t_.teamId).length >= max ? t('{code} has used all {max} substitutions.', { code: t_.code, max }) : null
}

/** Why a change to a sub is refused (it would leave a later sub without its Player on the pitch), as the server says it; null when fine. op 'delete' or 'edit' (player: the new Player going off). */
export function subChangeReason(tm: ConsoleTeam, picks: Record<string, 'start' | 'bench'>, events: MatchEvent[], id: string, op: 'edit' | 'delete', player: string | null): string | null {
  const on = new Set(starters(tm, picks).map((p) => p.playerId))
  for (const e of chronological(events)) {
    if (e.kind !== 'sub' || e.teamId !== tm.teamId || (e.id === id && op === 'delete')) continue
    const off = e.id === id ? player : e.playerId
    if (!off || !on.has(off) || !e.playerOnId || on.has(e.playerOnId)) return t('That change would leave a later substitution without its Player on the pitch.')
    on.delete(off)
    on.add(e.playerOnId)
  }
  return null
}

/** The Players who may come on for a Team: the bench and, when rolling, those subbed off earlier (never those on the pitch). */
export function benchFor(c: Console, t: ConsoleTeam, picks: Record<string, 'start' | 'bench'>): SquadPlayer[] {
  const off = new Set(c.events.filter((e) => e.kind === 'sub' && e.teamId === t.teamId).map((e) => e.playerId))
  return pitchOf(t, picks, c.events).bench.filter((p) => !c.rules.limitedSubs || !off.has(p.playerId))
}

/**
 * The power plays running at `elapsed` (the Match clock's elapsed ms in the current period): one per red card (Format's power_play_minutes) for the
 * opponent, with the time left. Time counts only while the clock runs: the rest of the card's period, whole earlier periods, then this one.
 * It ends at 0 or when the opponent scores after the card. ponytail: a period is taken to have run its full length.
 */
export function powerPlays(c: Console, elapsed: number): { teamId: string; leftMs: number }[] {
  const pp = c.rules.powerPlayMinutes
  if (!pp || !c.clock.period || c.match.status === 'finished') return []
  const order = chronological(c.events)
  const length = (p: number) => periodLength(c.rules, p) * 60000
  const out: { teamId: string; leftMs: number }[] = []
  for (const e of c.events) {
    if (e.kind !== 'card' || e.card !== 'red' || !e.teamId) continue
    const against = c.teams.find((t) => t.teamId !== e.teamId)?.teamId
    if (!against || order.some((g) => g.kind === 'goal' && g.teamId === against && order.indexOf(g) > order.indexOf(e))) continue
    let played = e.period === c.clock.period ? elapsed - (e.clockMs ?? 0) : length(e.period) - (e.clockMs ?? 0) + elapsed
    for (let p = e.period + 1; p < c.clock.period; p++) played += length(p)
    if (e.period > c.clock.period) continue
    // The clock may have been corrected backwards: never more than the whole power play.
    const left = pp * 60000 - Math.max(0, played)
    if (left > 0) out.push({ teamId: against, leftMs: Math.min(left, pp * 60000) })
  }
  return out
}

/** One event of the log in words: "Yellow card · Ramesh Chudara", "Sub · A off, B on". Goals and dividers read elsewhere. */
export function eventText(e: MatchEvent, team: ConsoleTeam | undefined): string {
  const name = (id: string | null | undefined) => team?.squad.find((p) => p.playerId === id)?.name ?? t('Unknown player')
  if (e.kind === 'card') return e.card === 'red' ? t('Red card · {name}', { name: name(e.playerId) }) : t('Yellow card · {name}', { name: name(e.playerId) })
  if (e.kind === 'foul') return t('Foul · {code}', { code: team?.code ?? 'undefined' })
  if (e.kind === 'sub') return t('Sub · {off} off, {on} on', { off: name(e.playerId), on: name(e.playerOnId) })
  if (e.kind === 'timeout') return t('Timeout · {code}', { code: team?.code ?? 'undefined' })
  return t('Missed penalty · {name}', { name: name(e.playerId) })
}

/** The scene control's value: 'auto' or the manual scene in force; null when this caller may not read it or there is no signal. */
export async function readScene(seasonId: string): Promise<Scene | null> {
  try {
    const { data, error } = await supabase.schema('app').rpc('live_scene', { p_season_id: seasonId })
    return error || typeof data !== 'string' || !(scenes as readonly string[]).includes(data) ? null : (data as Scene)
  } catch {
    return null
  }
}
/** The Season's Sponsors for the stream menu's "Show ad" list; empty when this caller may not change the scene or there is no signal. */
export type StreamSponsor = { id: string; caption: string; logo_path: string }
export async function readStreamSponsors(seasonId: string): Promise<StreamSponsor[]> {
  try {
    const { data, error } = await supabase.schema('app').rpc('stream_sponsors', { p_season_id: seasonId })
    return error || !Array.isArray(data) ? [] : (data as StreamSponsor[])
  } catch {
    return []
  }
}
export const scenes = ['auto', 'score_bug', 'break', 'starting_soon', 'lineups'] as const
export type Scene = (typeof scenes)[number]
export const sceneLabels: Record<Scene, string> = { auto: 'Auto', score_bug: 'Score bug', break: 'Break', starting_soon: 'Starting soon', lineups: 'Line-ups' }
