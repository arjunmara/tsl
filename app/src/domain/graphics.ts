import { keepConsole, keptConsole, myQueued } from './commands'
import { applyQueued, eventMinute, goalsOf, readConsole, type Console, type ConsoleTeam, type MatchEvent } from './console'
import { formatDate, inZone } from './format'
import type { Match } from './matches'
import { cutOutUrls } from './playerPhotos'
import { supabase } from './supabase'
import { designOf, parseDesign, type TemplateDesign } from './templateDesign'
import { logoUrl, seasonPaid, seasonSponsors, TEMPLATES, tournamentSetup, type Template } from './tournaments'

// The Result Graphic's data and caption (Story 5.1). Nothing here is stored: the Graphic is made on the device from what the server says now.

export type Side = { code: string; name: string; kit: string | null; score: number; goals: { who: string; minute: string }[] }
export type ResultData = {
  /** The Season's tier: Paid Graphics carry no "Made with" mark. */
  paid: boolean
  template: Template; /** The stored design of a custom Template with no file of its own (TB-1). */ design?: TemplateDesign | null; tournament: string; logo: string | null; primary: string | null; secondary: string | null; round: string
  home: Side; away: Side; pens: { home: number; away: number } | null; /** FT-5: awarded 3–0; the Graphic says so and lists no goals. */ walkover?: boolean; date: string; venue: string; sponsors: { name: string; logo: string }[]
}

/** An event's minute without the prime: "12" or "45+2" (added time). */
const minuteOf = (e: MatchEvent, c: Console) => eventMinute(e, c.rules).replace('′', '')

/** The Match's goals of one Team in minute order (ties keep the order they were recorded in; the list is newest first). */
function goalsOfTeam(c: Console, t: ConsoleTeam, all: ConsoleTeam[]): Side['goals'] {
  const events = c.events
  const nameOf = (id: string | null | undefined) => all.flatMap((x) => x.squad).find((p) => p.playerId === id)?.name
  return [...events].reverse().filter((e) => e.kind === 'goal' && e.teamId === t.teamId)
    .map((e) => {
      const who = nameOf(e.playerId)
      return { who: e.ownGoal ? (who ? `${who} (og)` : '(og)') : who ?? 'Unknown', minute: minuteOf(e, c), at: e.minute, ms: e.clockMs ?? 0 }
    })
    .sort((a, b) => a.at - b.at || a.ms - b.ms)
    .map(({ who, minute }) => ({ who, minute }))
}

type Loaded = { c: Console; d: ResultData; kept: boolean }
type Failed = { code: 'offline' | 'unknown' | 'unavailable' }
/** What every Template shows besides the Match: the Tournament's look, the Season's venue and tier, its Sponsors and the design. */
type Info = { name: string; template: Template; logoPath: string | null; primary: string | null; secondary: string | null; paid: boolean; venue: string; sponsors: { name: string; logo: string }[]; design: TemplateDesign | null }

/** A Scorer phone's pack information (0068 scorer_pack): null when the phone didn't score the Match, or it isn't finished or the phone is no longer approved. */
async function scorerInfo(matchId: string): Promise<Info | null | Failed> {
  try {
    const { data, error, status } = await supabase.schema('app').rpc('scorer_pack', { p_match_id: matchId })
    if (error) return { code: status === 0 || !navigator.onLine ? 'offline' : 'unknown' }
    if (!data) return null
    const r = data as { tournament: { name: string; logo_path: string | null; brand_primary: string | null; brand_secondary: string | null; template: string; delivered: string | null }
      season: { venue: string | null; paid: boolean }; sponsors: { caption: string; logo_path: string }[]; design: unknown }
    const t = r.tournament
    const custom = t.template === 'custom' && t.delivered ? (`custom:${t.delivered}` as const) : null
    return { name: t.name, template: custom ?? TEMPLATES.find((x) => x === t.template) ?? 'classic', logoPath: t.logo_path, primary: t.brand_primary, secondary: t.brand_secondary,
      paid: r.season.paid === true, venue: r.season.venue ?? '', sponsors: r.sponsors.map((x) => ({ name: x.caption, logo: logoUrl(x.logo_path) })), design: t.delivered ? parseDesign(r.design) : null }
  } catch {
    return { code: 'offline' }
  }
}

/** The Organiser's reads of the same information. */
async function organiserInfo(tournamentId: string, own: string): Promise<Info | Failed> {
  const t = await tournamentSetup(tournamentId)
  if ('code' in t) return t
  if (!t.tournament?.season) return { code: 'unknown' }
  const [s, v, paid, design] = await Promise.all([seasonSponsors(own), supabase.schema('app').from('season').select('venue').eq('id', own).maybeSingle(), seasonPaid(own), designOf(t.tournament.delivered, tournamentId)])
  if (v.error) return { code: 'unknown' }
  return { name: t.tournament.name, template: t.tournament.template, logoPath: t.tournament.logoPath, primary: t.tournament.brandPrimary, secondary: t.tournament.brandSecondary, paid,
    venue: (v.data as { venue: string | null } | null)?.venue ?? '', sponsors: 'code' in s ? [] : s.sponsors.map((x) => ({ name: x.caption, logo: logoUrl(x.logo_path) })), design }
}

/**
 * A Match's console for its pack: the server's, else (no signal) the one this phone kept when it last showed the Match, with its waiting changes on top
 * (Story 5.4 part D). `kept` says it came from the phone.
 */
export async function packConsole(matchId: string): Promise<{ c: Console | 'none' | { code: 'offline' | 'unknown' }; kept: boolean }> {
  const c = await readConsole(matchId)
  try {
    if (typeof c === 'object' && 'code' in c && c.code === 'offline') {
      const k = await keptConsole(matchId)
      if (k) return { c: applyQueued(k.console as Console, await myQueued(), k.applied), kept: true }
    }
    // A finished Match read with a signal is kept, so the pack opens again with none; never over the console's own copy (it tracks waiting changes).
    if (typeof c === 'object' && 'match' in c && c.match.status === 'finished' && !(await keptConsole(matchId))) await keepConsole(matchId, c, [])
  } catch {
    // The phone's store can't be read: the server's answer stands.
  }
  return { c, kept: false }
}

/** The last pack information this phone read, kept for opening the pack again with no signal. */
const infoKey = (k: string) => `tsl-pack-info:${k}`
function keepInfo(k: string, info: Info) {
  try {
    localStorage.setItem(infoKey(k), JSON.stringify(info))
  } catch {
    // Blocked or full storage: drop the older copy rather than show it as current later.
    try {
      localStorage.removeItem(infoKey(k))
    } catch {
      // Blocked storage: nothing kept.
    }
  }
}
function keptInfo(k: string): Info | null {
  try {
    const i = JSON.parse(localStorage.getItem(infoKey(k)) ?? 'null') as Info | null
    // A copy from an older app version (another shape) is not used.
    return i && typeof i.name === 'string' && Array.isArray(i.sponsors) && typeof i.template === 'string' ? i : null
  } catch {
    return null
  }
}

/** The console and what every Template of a finished Match shows; { code } when the server can't be reached or doesn't answer. A Scorer phone (scorer) reads scorer_pack instead. */
export async function load(tournamentId: string, seasonId: string, match: Match, scorer: boolean): Promise<Loaded | Failed> {
  const [{ c, kept: keptC }, scored] = await Promise.all([packConsole(match.id), scorer ? scorerInfo(match.id) : null])
  if (typeof c !== 'object' || !('match' in c)) return { code: c === 'none' ? (scorer ? 'unavailable' : 'unknown') : c.code }
  // The Match's own Season: the Tournament's latest one may be a later Season with another venue and other Sponsors.
  const own = c.match.seasonId || seasonId
  const key = scorer ? `scorer:${match.id}` : `${tournamentId}:${own}`
  let info = scorer ? scored : await organiserInfo(tournamentId, own)
  if (!info) return { code: 'unavailable' }
  // No signal: the information this phone kept last time; with none kept, the pack can't be made.
  const offline = 'code' in info && info.code === 'offline'
  if (offline) info = keptInfo(key) ?? info
  if ('code' in info) return info
  if (!offline) keepInfo(key, info)
  const kept = keptC || offline
  const homeT = c.teams.find((x) => x.teamId === c.match.homeId) ?? c.teams[0]
  const awayT = c.teams.find((x) => x.teamId === c.match.awayId) ?? c.teams[1]
  if (!homeT || !awayT) return { code: 'unknown' }
  const side = (x: ConsoleTeam, scored: number | null | undefined): Side => ({
    code: x.code, name: x.name, kit: x.lineup?.kitColour ?? x.registeredKit, score: scored ?? goalsOf(c.events, x.teamId), goals: c.match.walkover ? [] : goalsOfTeam(c, x, c.teams) })
  const day = match.kickOff ? inZone(match.kickOff).date : ''
  const d: ResultData = {
    paid: info.paid, template: info.template, design: info.design, tournament: info.name, logo: info.logoPath ? logoUrl(info.logoPath) : null,
    primary: info.primary, secondary: info.secondary, round: matchMetaOf(match),
    home: side(homeT, match.hg), away: side(awayT, match.ag),
    pens: c.match.homePens != null && c.match.awayPens != null ? { home: c.match.homePens, away: c.match.awayPens } : null, walkover: c.match.walkover,
    date: day ? formatDate(day) : '', venue: info.venue, sponsors: info.sponsors,
  }
  return { c, d, kept }
}

const matchMetaOf = (m: Match) => (m.label && m.label !== m.round ? `${m.round} · ${m.label}` : m.round)

/** The share caption, also the thumbnail's alt text. Blank parts (no venue, no Sponsors, no goals) are left out. */
export function caption(d: ResultData): string {
  const { home, away, pens } = d
  const goals = [home, away].flatMap((s) => s.goals.map((g) => `${s.code} ${g.who} ${g.minute}′`))
  const when = [d.date, d.venue].filter(Boolean).join(', ')
  return [
    `Full time: ${home.name} ${home.score}, ${away.name} ${away.score}.`,
    pens && `${pens.home > pens.away ? home.name : away.name} win ${Math.max(pens.home, pens.away)}–${Math.min(pens.home, pens.away)} on penalties.`,
    d.walkover && 'Won by walkover.',
    `${d.round}, ${d.tournament}.`,
    goals.length > 0 && `Goals: ${goals.join(', ')}.`,
    when && `${when}.`,
    d.sponsors.length > 0 && `Sponsored by ${d.sponsors.map((x) => x.name).join(', ')}.`,
  ].filter(Boolean).join(' ')
}

/** "RTM-v-RE8.png" */
export const graphicFile = (d: ResultData) => `${d.home.code}-v-${d.away.code}.png`

// Player Graphics (Story 5.3) and the Post-match pack (Story 5.4): result, goals, cards, missed penalties, Man of the Match, Fair Player.

export type Kind = 'goal' | 'card' | 'missed' | 'mom' | 'fair' | 'award'
export type PlayerData = {
  kind: Kind
  /** A goal's MatchEvent id (FT-1): the Event log's Share finds its Graphic by it. */
  eventId?: string
  base: ResultData
  /** The big word (GOAL, CARD, MISSED or an Award's surname), the label chip, the panel name, the Team line (none when text-only), the minute and assist (goals only). */
  word: string; label: string; name: string; team: string | null; minute: string | null; assist: string | null
  /** The signed cut-out, only for a Player the consent gate lets through. */
  cutout: string | null
  /** What the card is called ("goal Graphic for Roshan Adhikari 12′"), the share caption and the file name. */
  title: string; caption: string; file: string
}
/** `kept`: made from what this phone kept, with no signal ("Showing what's on this phone."). */
export type Pack = { result: ResultData; players: PlayerData[]; kept?: boolean }

/** The line that stands in for a kind with no Graphics. */
export const emptyReason: Record<Kind, string> = {
  goal: 'No goals in this Match', card: 'No cards in this Match', missed: 'No missed penalties', mom: 'No Man of the Match chosen', fair: 'No Fair Player chosen', award: 'No Season award chosen',
}

/** One share caption for the whole pack: each Graphic's caption in pack order, a blank line between. */
export const combinedCaption = (p: Pack) => [caption(p.result), ...p.players.map((x) => x.caption)].join('\n\n')

/** The last word of a name. */
export const surname = (name: string) => name.trim().split(/\s+/).at(-1) ?? name
export const slug = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'player'

/** The Match as the pack reads it, from its console. */
export const matchOfConsole = (c: Console): Match => {
  const m = c.match
  return { id: m.id, stage: m.stage as Match['stage'], round: m.round, label: m.label, ord: 0, homeTeamId: m.homeId, awayTeamId: m.awayId,
    homeSrc: null, awaySrc: null, kickOff: m.kickOff, version: m.version, status: m.status, hg: c.score.home, ag: c.score.away, homePens: m.homePens, awayPens: m.awayPens }
}

/**
 * The Post-match pack of a finished Match, read fresh ('unavailable': a Scorer phone that didn't score it); { code } when the server can't be reached or doesn't answer.
 * goalId (FT-1): only that goal's Graphic, of a live or finished Match; no cards, awards or other goals, and no cut-outs but its scorer's.
 */
export async function packData(tournamentId: string, seasonId: string, match: Match, scorer = false, goalId?: string): Promise<Pack | Failed> {
  const r = await load(tournamentId, seasonId, match, scorer)
  if (!('d' in r)) return r
  const { c, d, kept } = r
  const teamOf = (id: string | null | undefined) => c.teams.find((t) => t.teamId === id)
  const player = (id: string | null | undefined) => {
    const t = c.teams.find((x) => x.squad.some((p) => p.playerId === id))
    return t && { team: t, name: t.squad.find((p) => p.playerId === id)!.name }
  }
  const inOrder = (f: (e: MatchEvent) => boolean) => [...c.events].reverse().filter(f).sort((a, b) => a.minute - b.minute)
  const goals = c.match.walkover ? [] : inOrder((e) => e.kind === 'goal' && !!e.teamId && (!goalId || e.id === goalId))
  const cards = goalId || c.match.walkover ? [] : inOrder((e) => e.kind === 'card' && (e.card === 'yellow' || e.card === 'red'))
  const missed = goalId || c.match.walkover ? [] : inOrder((e) => e.kind === 'missed_penalty')
  const awards = goalId || c.match.walkover ? [] : ([['Man of the Match', c.match.momId], ['Fair Player', c.match.fairId]] as const)
  const ids = [...goals.filter((e) => !e.ownGoal).map((e) => e.playerId), ...cards.map((e) => e.playerId), ...missed.map((e) => e.playerId), ...awards.map(([, id]) => id)].filter((id): id is string => !!id)
  // A Scorer phone gets no Player photos or cut-outs (SC-1): the Graphics draw as for a Player without one.
  // No signal: signed photo links can't be made, so no cut-outs either.
  const cutouts = scorer || kept ? new Map<string, string>() : await cutOutUrls(c.match.seasonId || seasonId, ids)
  const score = `${d.home.name} ${d.home.score}, ${d.away.name} ${d.away.score}`
  const when = [d.date, d.venue].filter(Boolean).join(', ')
  const out: PlayerData[] = []
  // One goal shared from the Event log (FT-1) shows the score as that goal made it, not the score now (later goals, or a live Match's).
  const all = goalId ? [...c.events].reverse().filter((e) => e.kind === 'goal' && !!e.teamId).sort((a, b) => a.minute - b.minute || (a.clockMs ?? 0) - (b.clockMs ?? 0)) : []
  const at = (e: MatchEvent): ResultData => {
    if (!goalId) return d
    const upTo = all.slice(0, all.findIndex((x) => x.id === e.id) + 1)
    const n = (id: string | null) => upTo.filter((x) => x.teamId === id).length
    return { ...d, home: { ...d.home, score: n(c.match.homeId) }, away: { ...d.away, score: n(c.match.awayId) }, pens: null }
  }
  for (const e of goals) {
    const credited = teamOf(e.teamId)
    if (!credited) continue
    const base = at(e)
    const score = `${base.home.name} ${base.home.score}, ${base.away.name} ${base.away.score}`
    const who = e.ownGoal ? undefined : player(e.playerId)
    // Own goal: the scorer's own Team is the other one. No scorer: the Team the goal counts for.
    const name = who ? who.name : e.ownGoal ? `Own goal (${c.teams.find((t) => t.teamId !== credited.teamId)?.code ?? credited.code})` : `Goal (${credited.name})`
    const assist = e.assistId ? player(e.assistId)?.name ?? null : null
    out.push({
      kind: 'goal', eventId: e.id, base, word: 'GOAL', label: 'Goal', name, team: who ? who.team.name : null, minute: minuteOf(e, c), assist: who ? assist : null, cutout: who ? cutouts.get(e.playerId!) ?? null : null,
      title: `goal Graphic for ${name} ${minuteOf(e, c)}′`,
      caption: [`Goal: ${who ? `${name} (${who.team.name})` : name} ${minuteOf(e, c)}′. ${score}.`, `${d.round}, ${d.tournament}.`, when && `${when}.`].filter(Boolean).join(' '),
      file: `${credited.code}-${who ? slug(surname(name)) : e.ownGoal ? 'own-goal' : 'goal'}-${minuteOf(e, c).replace('+', 'plus')}.png`,
    })
  }
  // Cards and missed penalties: the same Template; a Player with no name on record leaves "[label] ([Team name])" as text only.
  const events: [Kind, MatchEvent[], (e: MatchEvent) => string][] = [
    ['card', cards, (e) => (e.card === 'red' ? 'Red card' : 'Yellow card')], ['missed', missed, () => 'Missed penalty'],
  ]
  for (const [kind, list, labelOf] of events) {
    for (const e of list) {
      const label = labelOf(e)
      const who = player(e.playerId)
      const team = who?.team ?? teamOf(e.teamId)
      if (!team) continue
      const name = who ? who.name : `${label} (${team.name})`
      out.push({
        kind, base: d, word: kind === 'card' ? 'CARD' : 'MISSED', label, name, team: who ? team.name : null, minute: minuteOf(e, c), assist: null, cutout: who ? cutouts.get(e.playerId!) ?? null : null,
        title: `${label.toLowerCase()} Graphic for ${name} ${minuteOf(e, c)}′`,
        caption: [`${label}: ${who ? `${name} (${team.name})` : name} ${minuteOf(e, c)}′.`, `${d.home.name} v ${d.away.name}, ${d.round}, ${d.tournament}.`, when && `${when}.`].filter(Boolean).join(' '),
        file: `${team.code}-${slug(label)}-${who ? `${slug(surname(name))}-` : ''}${minuteOf(e, c)}.png`,
      })
    }
  }
  for (const [award, id] of awards) {
    const who = id ? player(id) : undefined
    if (!who) continue
    out.push({
      kind: award === 'Fair Player' ? 'fair' : 'mom', base: d, word: surname(who.name).toUpperCase(), label: award, name: who.name, team: who.team.name, minute: null, assist: null, cutout: cutouts.get(id!) ?? null,
      title: `${award} Graphic for ${who.name}`,
      caption: [`${award}: ${who.name} (${who.team.name}). ${score}, ${d.round}, ${d.tournament}.`, when && `${when}.`].filter(Boolean).join(' '),
      file: `${who.team.code}-${slug(award)}.png`,
    })
  }
  // The same Graphic twice (two goals in one minute): number the later ones so labels and files stay distinct.
  const seen = { title: new Map<string, number>(), file: new Map<string, number>() }
  const nth = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1).get(k)!
  for (const d of out) {
    const t = nth(seen.title, d.title)
    const f = nth(seen.file, d.file)
    if (t > 1) d.title += ` (${t})`
    if (f > 1) d.file = d.file.replace(/\.png$/, `-${f}.png`)
  }
  return { result: d, players: out, kept }
}
