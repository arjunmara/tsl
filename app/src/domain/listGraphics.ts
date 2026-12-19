import { formatDate, inZone } from './format'
import { logoUrl, seasonPaid, seasonSponsors, tournamentSetup, TIEBREAKS, type Structure, type Template } from './tournaments'
import { drawColumns } from './drawBoard'
import { matchMeta, type Match } from './matches'
import { supabase } from './supabase'
import type { Slot } from './draw'
import type { StandingRow } from './standings'
import type { Scorer } from './seasonAwards'
import type { Team } from './teams'
import { designOf, type TemplateDesign } from './templateDesign'

// The list Graphics (Story 5.5): Official Draw, Fixtures, Results and tables in the Classic list Template. Made on the device from current data; nothing is stored.

export type Brand = { paid: boolean; template: Template; design?: TemplateDesign | null; tournament: string; logo: string | null; primary: string | null; secondary: string | null; venue: string; sponsors: { name: string; logo: string }[] }
export type MatchRow = { time: string; home: string; away: string; round: string; score: string | null; pens: string | null }
export type ListBody =
  | { kind: 'draw'; groups: { title: string; teams: { code: string; name: string; kit: string | null }[] }[] }
  | { kind: 'matches'; rows: MatchRow[] }
  | { kind: 'scorers'; rows: { rank: number; code: string; kit: string | null; name: string; goals: number }[] }
  | { kind: 'bracket'; rounds: { title: string; ties: { home: string; away: string; hs: string; as: string }[] }[] }
  | { kind: 'champions'; code: string; kit: string | null; name: string; score: string | null }
  | { kind: 'table'; rows: { pos: number; code: string; kit: string | null; p: number; w: number; d: number; l: number; gd: string; pts: number }[]; footnote: string }
/** title and sub are the Graphic's headline and day line; foot the venue; label names the card, its buttons and (as `heading`) its thumbnail. */
export type ListData = Brand & { body: ListBody; title: string; sub: string; foot: string[]; caption: string; label: string; file: string; dense?: boolean }

/** The Tournament's brand, Sponsors and the Season's venue, with no Match needed; { code } when the server can't be reached or doesn't answer. */
export async function seasonBrand(tournamentId: string, seasonId: string): Promise<Brand | { code: 'offline' | 'unknown' }> {
  const [t, s, v, paid] = await Promise.all([tournamentSetup(tournamentId), seasonSponsors(seasonId), supabase.schema('app').from('season').select('venue').eq('id', seasonId).maybeSingle(), seasonPaid(seasonId)])
  if ('code' in t) return t
  if (v.error || !t.tournament) return { code: 'unknown' }
  const design = await designOf(t.tournament.delivered, tournamentId)
  return {
    paid, template: t.tournament.template, design, tournament: t.tournament.name, logo: t.tournament.logoPath ? logoUrl(t.tournament.logoPath) : null, primary: t.tournament.brandPrimary, secondary: t.tournament.brandSecondary,
    venue: (v.data as { venue: string | null } | null)?.venue ?? '', sponsors: 'code' in s ? [] : s.sponsors.map((x) => ({ name: x.caption, logo: logoUrl(x.logo_path) })),
  }
}

/** Matches per Graphic before a day splits into parts. */
export const PER_CARD = 8
const slug = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-|-$/g, '')
const group = (grp: number) => (grp === 0 ? 'League' : `Group ${String.fromCharCode(64 + grp)}`)

/** Rows or Teams on one Graphic at most; a list over DENSE_AT rows (a table) or DENSE_LINES lines (a Draw card) is set in the smaller dense type. */
export const PER_LIST = 16
const DENSE_AT = 10
const DENSE_LINES = 11
/** Lines a dense Draw card holds: the 615px the canvas leaves under a 2-line sub, at 30px type (33px a line, 1.3 lines a title), measured in graphic.check. A lone group of PER_LIST is 17.3. */
const DRAW_LINES = 17.35
const ROW_GAP = 0.5
/** The k-th of n even slices, earlier ones longer: 40 in 3 is 14, 13, 13. */
const part = <T,>(a: T[], n: number, k: number) => a.slice(Math.ceil((a.length * k) / n), Math.ceil((a.length * (k + 1)) / n))
const partOf = (n: number, i: number) => (n > 1 ? ` · Part ${i + 1} of ${n}` : '')
const fileOf = (name: string, n: number, i: number) => `${name}${n > 1 ? `-part-${i + 1}` : ''}.png`

/** Official Draw (groups then knockout): each group's Teams in slot order, in as many Graphics as the canvas holds (a group over PER_LIST Teams splits too). */
export function drawData(b: Brand, seasonNumber: number, structure: Structure, approved: Team[], slots: Slot[], today = inZone(Date.now()).date): ListData[] {
  const byId = new Map(approved.map((t) => [t.id, t]))
  const groups = drawColumns(structure, approved.length).filter((c) => c.grp > 0).flatMap((c) => {
    const teams = slots.filter((s) => s.grp === c.grp && byId.has(s.teamId)).sort((x, y) => x.pos - y.pos).map((s) => { const t = byId.get(s.teamId)!; return { code: t.code, name: t.name, kit: t.kitColour } })
    const n = Math.ceil(teams.length / PER_LIST)
    return Array.from({ length: n }, (_, i) => ({ title: n > 1 ? `${c.title} (${i + 1} of ${n})` : c.title, teams: part(teams, n, i) }))
  })
  // A card's grid holds rows of 2 groups, each costing the title (1.3 lines) and its longer group's Teams. Pack greedily to learn how many
  // cards are needed, then spread the rows evenly over that many (8 groups: 4 + 4, not 6 + 2) unless an even spread would overflow a card.
  const rows = Array.from({ length: Math.ceil(groups.length / 2) }, (_, r) => ({ groups: groups.slice(2 * r, 2 * r + 2), cost: 1.3 + Math.max(...groups.slice(2 * r, 2 * r + 2).map((g) => g.teams.length)) }))
  const pack = (fits: (c: { lines: number; n: number }, cost: number) => boolean) => {
    const out: { groups: typeof groups; lines: number; n: number }[] = []
    for (const r of rows) {
      const at = out.at(-1)
      // A row below another also costs the grid's row gap (16px dense, about half a line).
      if (at && fits(at, r.cost + ROW_GAP)) { at.groups.push(...r.groups); at.lines += r.cost + ROW_GAP; at.n++ } else out.push({ groups: [...r.groups], lines: r.cost, n: 1 })
    }
    return out
  }
  const greedy = pack((c, cost) => c.lines + cost <= DRAW_LINES)
  const per = Math.ceil(rows.length / greedy.length)
  const even = pack((c, cost) => c.n < per && c.lines + cost <= DRAW_LINES)
  const cards = even.length === greedy.length ? even : greedy
  const day = formatDate(today)
  return cards.map((c, i) => ({
    ...b, body: { kind: 'draw', groups: c.groups }, dense: c.lines > DENSE_LINES, title: 'Official Draw', sub: `Season ${seasonNumber} · ${day}${partOf(cards.length, i)}`, foot: [],
    label: `Official Draw Graphic${partOf(cards.length, i).replace(' · ', ', ')}`, file: fileOf('official-draw', cards.length, i),
    caption: `Official draw, ${b.tournament} Season ${seasonNumber}${partOf(cards.length, i).replace(' · ', ', ')}. ${c.groups.map((g) => `${g.title}: ${g.teams.map((t) => t.name).join(', ')}.`).join(' ')} ${day}.`,
  }))
}

/** A side as the Graphic shows it: the Team's code, or the source label while the Team is not known. */
const sideOf = (id: string | null, src: string | null, byId: Map<string, Team>) => (id ? byId.get(id)?.code ?? '?' : src ?? '?')

/**
 * Fixtures or Results: Matches with a kick-off, one Graphic per Nepal-time day (a day over PER_CARD Matches splits into parts). Fixtures are the unfinished
 * Matches, soonest day first; Results the finished ones, latest day first. sides are the database's resolved Teams for knockout Matches.
 */
export function dayData(kind: 'fixtures' | 'results', b: Brand, matches: Match[], byId: Map<string, Team>, sides: Map<string, { homeTeamId: string | null; awayTeamId: string | null }>): ListData[] {
  const done = kind === 'results'
  const days = new Map<string, { m: Match; time: string }[]>()
  for (const m of matches) {
    if (!m.kickOff || (m.status === 'finished') !== done) continue
    const z = inZone(m.kickOff)
    days.set(z.date, [...(days.get(z.date) ?? []), { m, time: z.time }])
  }
  const name = done ? 'Results' : 'Fixtures'
  return [...days.keys()].sort((x, y) => (done ? y.localeCompare(x) : x.localeCompare(y))).flatMap((date) => {
    const all = days.get(date)!.sort((x, y) => x.time.localeCompare(y.time) || x.m.ord - y.m.ord)
    const parts = Math.ceil(all.length / PER_CARD)
    return Array.from({ length: parts }, (_, i) => {
      const rows = all.slice(i * PER_CARD, (i + 1) * PER_CARD).map(({ m, time }): MatchRow => {
        const s = sides.get(m.id)
        return { time, home: sideOf(s ? s.homeTeamId : m.homeTeamId, m.homeSrc, byId), away: sideOf(s ? s.awayTeamId : m.awayTeamId, m.awaySrc, byId), round: matchMeta(m),
          score: done ? (m.forfeitTo ? (m.forfeitTo === (s ? s.homeTeamId : m.homeTeamId) ? '3–0' : '0–3') : `${m.hg ?? 0}–${m.ag ?? 0}`) : null,
          pens: m.forfeitTo ? 'forfeit' : done && m.homePens != null && m.awayPens != null ? `${m.homePens}–${m.awayPens} pens` : null }
      })
      const day = formatDate(date)
      const part = parts > 1 ? ` · Part ${i + 1} of ${parts}` : ''
      const entry = (r: MatchRow) => `${r.time} ${r.home} ${r.score ?? 'v'} ${r.away}${r.pens ? ` (${r.pens})` : ''} (${r.round})`
      return {
        ...b, body: { kind: 'matches', rows }, title: name, sub: day + part, foot: b.venue ? [b.venue] : [], label: `${name} Graphic for ${day}${part.replace(' · ', ', ')}`,
        file: `${name.toLowerCase()}-${date}${parts > 1 ? `-part-${i + 1}` : ''}.png`,
        caption: `${name}, ${b.tournament}, ${day}${part.replace(' · ', ', ')}: ${rows.map(entry).join('; ')}.${b.venue ? ` ${b.venue}.` : ''}`,
      }
    })
  })
}

/**
 * The table Graphics: one per group in order (a League has one), rows exactly as the database gave them (a group over PER_LIST rows splits into even parts). N in the caption is the number of Nepal-time days
 * with a finished Match in that group.
 */
export function tableData(b: Brand, structure: Structure, rows: StandingRow[], matches: Match[], byId: Map<string, Team>): ListData[] {
  if (structure.structure !== 'groups_knockout' && structure.structure !== 'league') return []
  const labels = new Map(TIEBREAKS)
  const gone = rows.filter((r) => byId.get(r.teamId)?.status === 'withdrawn').map((r) => byId.get(r.teamId)!.code)
  const footnote = `Level on points: ${structure.tiebreaks.map((k) => labels.get(k) ?? k).join(', ')}${gone.length ? `. Withdrawn: ${gone.join(', ')}` : ''}`
  return [...new Set(rows.map((r) => r.grp))].sort((x, y) => x - y).flatMap((grp) => {
    const n = new Set(matches.filter((m) => m.status === 'finished' && m.kickOff && (grp === 0 ? m.stage === 'league' : m.stage === 'group' && m.round === group(grp))).map((m) => inZone(m.kickOff!).date)).size
    const list = rows.filter((r) => r.grp === grp).map((r) => {
      const t = byId.get(r.teamId)
      return { pos: r.pos, code: t?.code ?? '?', name: `${t?.name ?? '?'}${t?.status === 'withdrawn' ? ' (withdrawn)' : ''}`, kit: t?.kitColour ?? null, p: r.p, w: r.w, d: r.d, l: r.l, gd: `${r.gd > 0 ? '+' : ''}${r.gd}`, pts: r.pts }
    })
    const name = group(grp)
    const parts = Math.ceil(list.length / PER_LIST)
    return Array.from({ length: parts }, (_, i) => {
      const rows = part(list, parts, i)
      const at = partOf(parts, i)
      return {
        ...b, body: { kind: 'table', rows: rows.map((r) => ({ pos: r.pos, code: r.code, kit: r.kit, p: r.p, w: r.w, d: r.d, l: r.l, gd: r.gd, pts: r.pts })), footnote }, dense: rows.length > DENSE_AT, title: `${name} table`, sub: `After match day ${n}${at}`,
        foot: [], label: `${name} table Graphic${at.replace(' · ', ', ')}`, file: fileOf(`table-${slug(name)}`, parts, i),
        caption: `${name} table after match day ${n}${at.replace(' · ', ', ')}: ${rows.map((r) => `${r.pos} ${r.name} ${r.pts} pts (${r.p}, ${r.w}, ${r.d}, ${r.l}, ${r.gd})`).join('; ')}.`,
      }
    })
  })
}

/** Top scorers (Story 5.6): at most 10 rows, ranked by goals; Players level share a rank (1, 1, 3) and sort by name. null before any goal. */
export function scorersData(b: Brand, seasonNumber: number, scorers: Scorer[], names: Map<string, string>, byId: Map<string, Team>): ListData | null {
  const sorted = scorers.filter((s) => s.goals > 0).map((s) => ({ ...s, name: names.get(s.playerId) ?? '?' })).sort((x, y) => y.goals - x.goals || x.name.localeCompare(y.name))
  if (sorted.length === 0) return null
  const rows = sorted.slice(0, 10).map((s) => {
    const t = byId.get(s.teamId)
    return { rank: sorted.findIndex((x) => x.goals === s.goals) + 1, code: t?.code ?? '?', kit: t?.kitColour ?? null, name: t?.status === 'withdrawn' ? `${s.name} (withdrawn)` : s.name, goals: s.goals }
  })
  return {
    ...b, body: { kind: 'scorers', rows }, title: 'Top scorers', sub: `Season ${seasonNumber}`, foot: [], label: 'Top scorers Graphic', file: 'top-scorers.png',
    caption: `Top scorers, ${b.tournament} Season ${seasonNumber}: ${rows.map((r) => `${r.rank} ${r.name} (${r.code}) ${r.goals}`).join('; ')}.`,
  }
}

/** The result as the Graphic shows it: "2–1", with the shootout when the Match went to one. */
const resultOf = (m: Match) => `${m.hg ?? 0}–${m.ag ?? 0}${m.homePens != null && m.awayPens != null ? ` (${m.homePens}–${m.awayPens} pens)` : ''}`

/**
 * The road to the final: one column per knockout round in Fixture order. Sides are the database's resolved Teams; a side not known yet shows its source label. [] with no knockout Match.
 * A round over 8 ties splits the bracket into 2, 4... parts (the fewest that bring every round to 8): each takes its slice of every round with a tie per part; a smaller round is on the last part.
 */
export function bracketData(b: Brand, seasonNumber: number, matches: Match[], byId: Map<string, Team>, sides: Map<string, { homeTeamId: string | null; awayTeamId: string | null }>): ListData[] {
  const ko = matches.filter((m) => m.stage === 'knockout').sort((x, y) => x.ord - y.ord)
  const rounds = [...new Set(ko.map((m) => m.round))].map((title) => ({
    title,
    ties: ko.filter((m) => m.round === title).map((m) => {
      const s = sides.get(m.id)
      const done = m.status === 'finished'
      const pen = (n: number | null | undefined) => (done && m.homePens != null && m.awayPens != null && n != null ? ` (${n})` : '')
      const home = sideOf(s ? s.homeTeamId : m.homeTeamId, m.homeSrc, byId)
      const away = sideOf(s ? s.awayTeamId : m.awayTeamId, m.awaySrc, byId)
      return { tie: { home, away, hs: done ? `${m.hg ?? 0}${pen(m.homePens)}` : '', as: done ? `${m.ag ?? 0}${pen(m.awayPens)}` : '' }, text: `${title}: ${home} ${done ? resultOf(m) : 'v'} ${away}` }
    }),
  }))
  let parts = ko.length ? 1 : 0
  while (rounds.some((r) => Math.ceil(r.ties.length / parts) > 8)) parts *= 2
  // ponytail: a round with fewer ties than parts (the Semi-finals and Final after a round of 64, or after a preliminary round) sits whole on the
  // last part, not beside its feeders; place each tie by its feeders if such a bracket is ever played.
  return Array.from({ length: parts }, (_, i) => {
    const mine = rounds.flatMap((r) => (r.ties.length >= parts ? [{ title: r.title, ties: part(r.ties, parts, i) }] : i === parts - 1 ? [r] : []))
    const at = partOf(parts, i)
    return {
      ...b, body: { kind: 'bracket' as const, rounds: mine.map((r) => ({ title: r.title, ties: r.ties.map((t) => t.tie) })) }, title: 'Road to the final', sub: `Season ${seasonNumber}${at}`, foot: [],
      label: `Bracket Graphic${at.replace(' · ', ', ')}`, file: fileOf('bracket', parts, i),
      caption: `Road to the final, ${b.tournament} Season ${seasonNumber}${at.replace(' · ', ', ')}: ${mine.flatMap((r) => r.ties.map((t) => t.text)).join('; ')}.`,
    }
  })
}

/**
 * Champions: the winner of the finished final (its score or shootout), or for a League the table leader. The caller passes the winner's Team id and the final
 * Match (null for a League). The winner is read from the finished result; no table or bracket is worked out here.
 */
export function championsData(b: Brand, seasonNumber: number, team: Team, final: Match | null): ListData {
  return {
    ...b, body: { kind: 'champions', code: team.code, kit: team.kitColour, name: team.name, score: final ? resultOf(final) : null }, title: 'Champions', sub: `Season ${seasonNumber}`, foot: [],
    label: 'Champions Graphic', file: 'champions.png', caption: `Champions, ${b.tournament} Season ${seasonNumber}: ${team.name}.`,
  }
}

/** The Team that won a finished Match: the higher score, else the shootout. null if level with no shootout. */
export function winnerOf(m: Match, s: { homeTeamId: string | null; awayTeamId: string | null } | undefined): string | null {
  const [h, a] = [s ? s.homeTeamId : m.homeTeamId, s ? s.awayTeamId : m.awayTeamId]
  const [x, y] = (m.hg ?? 0) === (m.ag ?? 0) ? [m.homePens, m.awayPens] : [m.hg, m.ag]
  return x == null || y == null || x === y ? null : x > y ? h : a
}
