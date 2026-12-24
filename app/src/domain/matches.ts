import type { OutboxEntry } from './commands'
import { supabase } from './supabase'
import type { MatchSettings } from './tournaments'

/** What one Match can set for itself (FT-13), keyed as app.match.settings. */
export type MatchFormat = { periods: number; period_minutes: number; period_lengths: number[]; half_time_minutes: number
  extra_time: boolean; extra_time_periods: number; extra_time_minutes: number }

/** A Fixture: a side is a Team id, or while unknown a source label ("A1", "Winner SF1"); src is "Bye" for a Team that skipped round 1. */
export type Match = {
  id: string; stage: 'group' | 'knockout' | 'league'; round: string; label: string | null; ord: number
  homeTeamId: string | null; awayTeamId: string | null; homeSrc: string | null; awaySrc: string | null; kickOff: string | null; version: number
  /** scheduled, live or finished. */
  status?: string
  /** The result of a finished Match, and its shootout (Story 4.6). */
  hg?: number | null; ag?: number | null; homePens?: number | null; awayPens?: number | null
  /** Awarded 3–0 to the side that turned up (FT-5). */
  walkover?: boolean
  /** A forfeit (FT-9): the Team that wins it 3–0 because the other side withdrew; hg and ag stay as played. */
  forfeitTo?: string | null
  /** Only what differs from the Season's match settings; null: the Season's apply (FT-13). */
  settings?: Partial<MatchFormat> | null
}
type Row = { id: string; stage: Match['stage']; round: string; label: string | null; ord: number; home_team_id: string | null; away_team_id: string | null
  home_src: string | null; away_src: string | null; kick_off: string | null; version: number; status?: string
  hg?: number | null; ag?: number | null; home_pens?: number | null; away_pens?: number | null; walkover?: boolean; forfeit_to?: string | null
  settings?: Partial<MatchFormat> | null }

// The last read per Season, kept on the device (ids and labels only): offline, the cards show it.
const key = (seasonId: string) => `tsl-matches:${seasonId}`

/** The Season's Fixtures in order. Offline, the last read kept on this device; else { code }. */
export async function seasonMatches(seasonId: string): Promise<{ matches: Match[]; published: boolean } | { code: 'offline' | 'unknown' }> {
  const kept = () => {
    try {
      const last = JSON.parse(localStorage.getItem(key(seasonId)) ?? 'null') as { matches: Match[]; published: boolean } | null
      if (last && Array.isArray(last.matches)) return last
    } catch {
      // Blocked or bad storage: nothing kept.
    }
    return { code: 'offline' as const }
  }
  // Offline, skip the network: its retries would hold the pending swaps and kick-offs back for seconds.
  if (!navigator.onLine) return kept()
  try {
    const { data, error, status } = await supabase.schema('app').from('match')
      .select('id, stage, round, label, ord, home_team_id, away_team_id, home_src, away_src, kick_off, version, status, hg, ag, home_pens, away_pens, walkover, forfeit_to, settings').eq('season_id', seasonId).order('ord')
    const season = await supabase.schema('app').from('season').select('fixtures_published_at').eq('id', seasonId)
    const bad = error ?? season.error ? (error ? status : season.status) : null
    if (bad !== null) return bad === 0 || !navigator.onLine ? kept() : { code: 'unknown' }
    const matches = (data as Row[]).map((r): Match => ({ id: r.id, stage: r.stage, round: r.round, label: r.label, ord: r.ord, homeTeamId: r.home_team_id,
      awayTeamId: r.away_team_id, homeSrc: r.home_src, awaySrc: r.away_src, kickOff: r.kick_off, version: r.version ?? 1, status: r.status ?? 'scheduled',
      hg: r.hg, ag: r.ag, homePens: r.home_pens, awayPens: r.away_pens, walkover: !!r.walkover, forfeitTo: r.forfeit_to ?? null, settings: r.settings ?? null }))
    const published = !!(season.data as { fixtures_published_at: string | null }[] | null)?.[0]?.fixtures_published_at
    try {
      localStorage.setItem(key(seasonId), JSON.stringify({ matches, published }))
    } catch {
      // Storage full or blocked: only the offline fallback is lost.
    }
    return { matches, published }
  } catch {
    return kept()
  }
}

/** Every setting this Match is played with: its own laid over the Season's, with the server's defaults. */
export function matchFormat(season: MatchSettings, own?: Partial<MatchFormat> | null): MatchFormat {
  const periods = season.periods ?? 2
  const minutes = season.period_minutes ?? 20
  return { periods, period_minutes: minutes, period_lengths: season.period_lengths ?? Array<number>(periods).fill(minutes), half_time_minutes: season.half_time_minutes ?? 0,
    extra_time: season.extra_time ?? false, extra_time_periods: season.extra_time_periods ?? 2, extra_time_minutes: season.extra_time_minutes ?? 5, ...own }
}

/** What of `f` differs from the Season's, as the server stores it, or null for nothing: the periods go together; extra time is for a knockout, and its lengths count only when it is on. */
export function formatDiff(season: MatchSettings, stage: Match['stage'], f: MatchFormat): Partial<MatchFormat> | null {
  const s = matchFormat(season)
  const d: Partial<MatchFormat> = {}
  if (f.period_lengths.join() !== s.period_lengths.join()) Object.assign(d, { periods: f.period_lengths.length, period_minutes: f.period_lengths[0], period_lengths: f.period_lengths })
  if (f.half_time_minutes !== s.half_time_minutes) d.half_time_minutes = f.half_time_minutes
  if (stage === 'knockout') {
    if (f.extra_time !== s.extra_time) d.extra_time = f.extra_time
    if (f.extra_time && f.extra_time_periods !== s.extra_time_periods) d.extra_time_periods = f.extra_time_periods
    if (f.extra_time && f.extra_time_minutes !== s.extra_time_minutes) d.extra_time_minutes = f.extra_time_minutes
  }
  return Object.keys(d).length ? d : null
}

/** "2 × 15 min · straight to penalties": the settings given, in words; `season` fills in the half of the extra time that isn't. */
export function formatText(f: Partial<MatchFormat> | null | undefined, season?: MatchSettings): string {
  if (!f) return ''
  const l = f.period_lengths
  const extra = f.extra_time ?? (f.extra_time_periods != null || f.extra_time_minutes != null ? true : null)
  const n = f.extra_time_periods ?? (season ? matchFormat(season).extra_time_periods : null)
  const min = f.extra_time_minutes ?? (season ? matchFormat(season).extra_time_minutes : null)
  return [
    l && (l.every((x) => x === l[0]) ? `${l.length} × ${l[0]} min` : `${l.join(' + ')} min`),
    f.half_time_minutes != null && `half-time ${f.half_time_minutes} min`,
    extra === false && 'straight to penalties',
    extra && `extra time${n != null && min != null ? ` ${n} × ${min} min` : min != null ? ` ${min} min` : n != null ? ` in ${n} ${n === 1 ? 'period' : 'periods'}` : ''}`,
  ].filter(Boolean).join(' · ')
}

/** How this Match differs from the Season's settings now, in words; empty when it doesn't. */
export const ownFormatText = (season: MatchSettings, m: Match) => (m.settings ? formatText(formatDiff(season, m.stage, matchFormat(season, m.settings)), season) : '')

/** "SF · SF1", "Group A": the round, with the label when it adds something. */
export const matchMeta = (m: Match) => (m.label && m.label !== m.round ? `${m.round} · ${m.label}` : m.round)

/** The Fixtures as this device should show them: the read with this user's pending swaps and kick-offs laid over (each bumps the versions; one whose version no longer matches the read is already applied). */
export function overlayMatches(base: Match[], queued: OutboxEntry[], seasonId: string): Match[] {
  const ms = base.map((m) => ({ ...m }))
  for (const { name, args: a } of queued) {
    if (a.season_id !== seasonId) continue
    if (name === 'swap_fixtures') {
      const x = ms.find((m) => m.id === a.match_a)
      const y = ms.find((m) => m.id === a.match_b)
      if (x && y && x.version === a.version_a && y.version === a.version_b) [x.ord, y.ord, x.version, y.version] = [y.ord, x.ord, x.version + 1, y.version + 1]
    } else if (name === 'set_kick_off') {
      const m = ms.find((x) => x.id === a.match_id)
      if (m && m.version === a.expected_version) [m.kickOff, m.version] = [String(a.kick_off), m.version + 1]
    }
  }
  return ms.sort((p, q) => p.ord - q.ord)
}

/** The Season a Match belongs to (an old link without `?season=`), or null when unknown or unreadable. */
export async function matchSeason(matchId: string): Promise<string | null> {
  try {
    const { data } = await supabase.schema('app').from('match').select('season_id').eq('id', matchId).maybeSingle()
    return (data?.season_id as string | undefined) ?? null
  } catch {
    return null
  }
}

// ponytail: periods and half-time only; stoppages and extra time are not counted, so only certain overlaps are said.
const playingMs = (season: MatchSettings, m: Match) => {
  const f = matchFormat(season, m.settings)
  return (f.period_lengths.reduce((a, b) => a + b, 0) + (f.period_lengths.length > 1 ? f.half_time_minutes : 0)) * 60_000
}

/** Two Matches played at the same time; `shared`: the Team in both, if any. */
export type Clash = { a: Match; b: Match; shared: string | null }

/** The unfinished `others` whose playing time overlaps this Match's. One that starts as the other ends doesn't clash. */
export function clashesWith(season: MatchSettings, a: Match, others: Match[]): Clash[] {
  if (!a.kickOff || a.status === 'finished') return []
  const from = Date.parse(a.kickOff)
  return others.flatMap((b) => {
    if (b.id === a.id || !b.kickOff || b.status === 'finished') return []
    const at = Date.parse(b.kickOff)
    if (at >= from + playingMs(season, a) || from >= at + playingMs(season, b)) return []
    return [{ a, b, shared: [a.homeTeamId, a.awayTeamId].find((id) => id && (id === b.homeTeamId || id === b.awayTeamId)) ?? null }]
  })
}

/** Every pair of unfinished Matches played at the same time, each once. */
export const allClashes = (season: MatchSettings, matches: Match[]) => matches.flatMap((m, i) => clashesWith(season, m, matches.slice(i + 1)))

/** Unfinished Matches that name a Team, as ids. */
const unfinishedNames = (matches: Match[]) => matches.filter((m) => m.status !== 'finished').flatMap((m) => [m.homeTeamId, m.awayTeamId]).filter((id): id is string => !!id)

/** What withdrawing a Team does to the Fixtures that name it: league and group Fixtures still to play are cancelled, knockout ties go to the opponent, and finished league and group Matches become 3–0 forfeits to the opponent (not one already forfeited to it by an earlier withdrawal). */
export function withdrawEffect(matches: Match[], teamId: string) {
  const mine = matches.filter((m) => m.homeTeamId === teamId || m.awayTeamId === teamId)
  const count = (done: boolean, knockout: boolean) => mine.filter((m) => (m.status === 'finished') === done && (m.stage === 'knockout') === knockout && !(done && m.forfeitTo)).length
  return { cancelled: count(false, false), walkovers: count(false, true), played: count(true, false) }
}

/**
 * Where the Fixtures no longer match the Teams: `gone` are ids still named by an unfinished Match but not approved; `missing` are approved ids
 * no Match names (only before the Season starts, when Fixtures exist).
 */
export function staleFixtures(matches: Match[], teams: { id: string; status: string }[], started: boolean) {
  const ok = new Set(teams.filter((t) => t.status === 'approved').map((t) => t.id))
  const gone = [...new Set(unfinishedNames(matches).filter((id) => !ok.has(id)))]
  const named = new Set(matches.flatMap((m) => [m.homeTeamId, m.awayTeamId]))
  const missing = started || !matches.length ? [] : [...ok].filter((id) => !named.has(id))
  return { gone, missing }
}
