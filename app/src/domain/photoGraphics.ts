import { caption, load, slug, surname, type ResultData } from './graphics'
import type { Match } from './matches'
import { readSeasonAwards } from './seasonAwards'
import { seasonTeams } from './teams'
import { teamLogoUrl } from './teamLogo'

// Graphics made around a photo taken on match day. The photo stays on the phone: nothing here uploads or stores it.
// Whoever chooses the photo has the consent for it (founder, 2026-12-29), so any Player can be chosen and nothing asks again.

export type PhotoKind = 'result' | 'player' | 'preview' | 'scorers' | 'fact'
export type PhotoPlayer = { id: string; name: string; side: 'home' | 'away'; stats: { value: number; label: string }[]; mom: boolean }
export type PhotoBase = { base: ResultData; logos: { home: string | null; away: string | null }; players: PhotoPlayer[]; kickOff: string; scorers: TopScorer[] }
/** A row of the Season's top scorers; level Players share a rank. */
export type TopScorer = { rank: number; name: string; team: string; code: string; kit: string | null; logo: string | null; goals: number }
/** As many scorers as the Graphic holds. */
export const SCORERS = 5
/** The longest "Did you know?" the Graphic holds. */
export const FACT = 200

/** One photo as framed: the crop, and the same crop with its background removed (null while off or not possible). */
export type Shot = { photo: string; cut: string | null }
export type PhotoData = { kind: PhotoKind; d: PhotoBase; player: PhotoPlayer | null; shots: Shot[]; /** The "Did you know?" text. */ fact: string; sponsor: { name: string; logo: string } | null }

/** What the Match and its Players give a photo Graphic, or { code } when it can't be read. */
export async function photoBase(tournamentId: string, seasonId: string, match: Match): Promise<PhotoBase | { code: 'offline' | 'unknown' | 'unavailable' }> {
  const r = await load(tournamentId, seasonId, match, false)
  if ('code' in r) return r
  const { c, d } = r
  const own = c.match.seasonId || seasonId
  const teams = await seasonTeams(own)
  const logoOf = (id: string | null) => ('teams' in teams ? teamLogoUrl(teams.teams.find((t) => t.id === id)?.logoPath) : null)
  const awards = 'teams' in teams ? await readSeasonAwards(own, teams.teams.map((t) => t.id)) : null
  const goals = awards && 'scorers' in awards ? awards.scorers : []
  const scorers = goals.flatMap((s): TopScorer[] => {
    const name = awards && 'players' in awards ? awards.players.find((p) => p.playerId === s.playerId)?.name : undefined
    const team = 'teams' in teams ? teams.teams.find((t) => t.id === s.teamId) : undefined
    return name && team ? [{ rank: 1 + goals.filter((x) => x.goals > s.goals).length, name, team: team.name, code: team.code, kit: team.kitColour, logo: teamLogoUrl(team.logoPath), goals: s.goals }] : []
  }).sort((a, b) => b.goals - a.goals || a.name.localeCompare(b.name))
  const count = (f: (e: (typeof c.events)[number]) => boolean) => c.events.filter(f).length
  const players = c.teams.filter((t) => t.teamId === c.match.homeId || t.teamId === c.match.awayId).flatMap((t) => t.squad.map((p): PhotoPlayer => {
    const goals = count((e) => e.kind === 'goal' && !e.ownGoal && e.playerId === p.playerId)
    const assists = count((e) => e.kind === 'goal' && e.assistId === p.playerId)
    return {
      id: p.playerId, name: p.name, side: t.teamId === c.match.homeId ? 'home' : 'away', mom: c.match.momId === p.playerId,
      stats: [{ value: goals, label: goals === 1 ? 'Goal' : 'Goals' }, { value: assists, label: assists === 1 ? 'Assist' : 'Assists' }].filter((s) => s.value > 0),
    }
  }))
  // Whoever did something in this Match first: they are who a Graphic is made about.
  const weight = (p: PhotoPlayer) => (p.mom ? 100 : 0) + p.stats.reduce((n, s) => n + s.value, 0)
  players.sort((a, b) => weight(b) - weight(a))
  const time = match.kickOff ? new Date(match.kickOff).toLocaleTimeString('en-US', { timeZone: 'Asia/Kathmandu', hour: 'numeric', minute: '2-digit' }) : ''
  return { base: d, logos: { home: logoOf(c.match.homeId), away: logoOf(c.match.awayId) }, players, kickOff: time, scorers }
}

/** The big word behind a Player: the surname, or the whole name when a short surname would vanish behind the head. */
export const bigWord = (p: PhotoPlayer) => (surname(p.name).length < 5 ? p.name : surname(p.name))

export function photoCaption(x: PhotoData): string {
  const { base, kickOff } = x.d
  const by = x.sponsor ? ` Presented by ${x.sponsor.name}.` : ''
  if (x.kind === 'result') return caption(base) + by
  if (x.kind === 'fact') return `Did you know? ${x.fact.trim()} ${base.tournament}.${by}`
  if (x.kind === 'scorers') return `Top scorers, ${base.tournament}: ${x.d.scorers.slice(0, SCORERS).map((s) => `${s.rank}. ${s.name} (${s.team}) ${s.goals}`).join(', ')}.${by}`
  const when = [base.date, kickOff, base.venue].filter(Boolean).join(', ')
  if (x.kind === 'preview') return `${base.home.name} v ${base.away.name}. ${base.round}, ${base.tournament}.${when ? ` ${when}.` : ''}${by}`
  const p = x.player!
  const facts = [p.mom && 'Man of the Match', ...p.stats.map((s) => `${s.value} ${s.label.toLowerCase()}`)].filter(Boolean).join(', ')
  return `${p.name} (${base[p.side].name})${facts ? `: ${facts}` : ''}. ${base.home.name} v ${base.away.name}, ${base.round}, ${base.tournament}.${by}`
}

export const photoFile = (x: PhotoData) => x.kind === 'scorers' ? 'top-scorers-photo.png' : x.kind === 'fact' ? 'did-you-know-photo.png' : `${x.d.base.home.code}-v-${x.d.base.away.code}-${x.kind === 'player' ? slug(x.player!.name) : x.kind}-photo.png`
