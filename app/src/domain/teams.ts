import { appUrl } from './appUrl'
import { forgetRefused, queuedFor, send, type OutboxEntry } from './commands'
import { newLink } from './teamCode'
import { supabasePublishableKey, supabaseUrl } from './env'
import { supabase } from './supabase'

export type TeamStatus = 'invited' | 'submitted' | 'approved' | 'returned' | 'withdrawn'
/** What a Team confirmed for the Draw before it registered still owes (0093): its Squad ('due') or the Organiser's review of it ('sent'). Null: nothing. */
export type SquadState = 'due' | 'sent' | null
/** Where a Team's registration stands: as its status, except that one confirmed for the Draw is still filling in its form. */
export const formStatus = (status: TeamStatus, squad: SquadState | undefined, note?: string | null): TeamStatus =>
  (status !== 'approved' || !squad ? status : squad === 'sent' ? 'submitted' : note ? 'returned' : 'invited')
/** A Team as its row and the Teams tab show it; linkId is its active Registration link, null when it has none. */
export type Team = { id: string; name: string; code: string; kitColour: string | null; logoPath?: string | null; status: TeamStatus; squad?: SquadState; linkId: string | null
  /** The status the server last gave, without this device's pending reviews (overlayTeams). */ saved?: TeamStatus
  /** The previous Season's Team this one was pre-filled from (Story 6.2), else null. */ returningFrom?: string | null
  /** The applicant's phone number (or email) when the Team registered itself from the open link (FT-12), else null. */ contact?: string | null }

type Row = { id: string; name: string; code: string; kit_colour: string | null; logo_path?: string | null; status: TeamStatus; squad_state?: SquadState; returning_from: string | null; applied_contact: string | null; registration_link: { id: string; revoked_at: string | null }[] }

// The last read per Season, kept on the device (names and codes only: no tokens, no phone numbers): offline, the tab shows it.
const teamsKey = (seasonId: string) => `tsl-teams:${seasonId}`

/** The Season's Teams in the order they were added. Offline, the last read kept on this device; else { code }. */
export async function seasonTeams(seasonId: string): Promise<{ teams: Team[] } | { code: 'offline' | 'unknown' }> {
  const kept = () => {
    try {
      const last = JSON.parse(localStorage.getItem(teamsKey(seasonId)) ?? 'null') as Team[] | null
      if (Array.isArray(last)) return { teams: last }
    } catch {
      // Blocked or bad storage: nothing kept.
    }
    return { code: 'offline' as const }
  }
  try {
    const { data, error, status } = await supabase.schema('app').from('team')
      .select('id, name, code, kit_colour, logo_path, status, squad_state, returning_from, applied_contact, registration_link(id, revoked_at)').eq('season_id', seasonId).is('registration_link.revoked_at', null).order('created_at').order('id')
    if (error) return status === 0 || !navigator.onLine ? kept() : { code: 'unknown' }
    const teams = ((data ?? []) as Row[]).map((r) => ({
      id: r.id, name: r.name, code: r.code, kitColour: r.kit_colour, logoPath: r.logo_path ?? null, status: r.status, squad: r.status === 'approved' ? r.squad_state ?? null : null, returningFrom: r.returning_from ?? null, contact: r.applied_contact ?? null,
      linkId: r.registration_link.find((l) => !l.revoked_at)?.id ?? null,
    }))
    try {
      localStorage.setItem(teamsKey(seasonId), JSON.stringify(teams.map((t) => ({ ...t, contact: null }))))
    } catch {
      // Storage full or blocked: only the offline fallback is lost.
    }
    return { teams }
  } catch {
    return kept()
  }
}

/** The Teams as this device should show them: the read with this user's pending Team commands laid over, in order. */
export function overlayTeams(base: Team[], queued: OutboxEntry[], seasonId: string): Team[] {
  const teams = base.map((t): Team => ({ ...t, saved: t.status }))
  for (const { name, args: a } of queued) {
    // Reviews carry only the Team's id (Story 2.8); every other Team command names its Season.
    const reviewing = teams.find((x) => x.id === a.team_id)
    const review = reviewing && reviewed(name, reviewing)
    if (review) {
      Object.assign(reviewing, review)
      continue
    }
    if (a.season_id !== seasonId) continue
    const t = teams.find((x) => x.id === a.team_id || (name === 'revoke_registration_link' && x.linkId === a.link_id))
    if (name === 'add_team' && !t) {
      teams.push({ id: String(a.team_id), name: String(a.name), code: String(a.code), kitColour: null, status: 'invited', linkId: String(a.link_id) })
    } else if (name === 'reissue_registration_link' && t) t.linkId = String(a.link_id)
    else if (name === 'revoke_registration_link' && t) t.linkId = null
  }
  return teams
}

/** What a pending review command makes of a Team, or null when it isn't a review or changes nothing. */
function reviewed(name: string, t: Team): Pick<Team, 'status' | 'squad'> | null {
  if (t.status === 'withdrawn') return null
  const sent = formStatus(t.status, t.squad) === 'submitted'
  if (name === 'confirm_team') return t.status === 'approved' ? null : { status: 'approved', squad: sent ? 'sent' : 'due' }
  if (name === 'approve_team') return sent ? { status: 'approved', squad: null } : null
  if (name === 'return_team') return t.status === 'approved' && t.squad ? (sent ? { status: 'approved', squad: 'due' } : null) : sent || t.status === 'approved' ? { status: 'returned', squad: null } : null
  return name === 'withdraw_team' ? { status: 'withdrawn', squad: null } : null
}

// The plain token never leaves the device that made it: kept here per link id, so this phone can share the link again
// and a queued reissue that is later refused never loses the old link. Any other phone makes a new link instead.
const linkKey = (linkId: string) => `tsl-link:${linkId}`

/** Keeps (or with null, forgets) a link's token on this device. */
export function rememberLink(linkId: string, token: string | null) {
  try {
    if (token) localStorage.setItem(linkKey(linkId), token)
    else localStorage.removeItem(linkKey(linkId))
  } catch {
    // Blocked storage: the link can't be shared again from this phone; a new link can still be made.
  }
}

/** The token of a link when this device made it, else null. */
export function linkToken(linkId: string | null): string | null {
  try {
    return linkId ? localStorage.getItem(linkKey(linkId)) : null
  } catch {
    return null
  }
}

/**
 * Opens registration for a Season in setup: the first Team added does it, and so does turning on the sign-up link. Once: not while an open
 * is already waiting to send. 'ok', 'queued' (it goes when the signal is back) or the refusal's code, already dropped from the queue.
 */
export async function openRegistration(tournamentId: string, seasonId: string): Promise<string> {
  if ((await queuedFor(tournamentId)).some((e) => e.name === 'open_registration')) return 'queued'
  const o = await send('open_registration', { season_id: seasonId }, { scope: tournamentId })
  if (o.ok || o.code === 'queued') return o.ok ? 'ok' : 'queued'
  if (o.commandId) void forgetRefused(o.commandId)
  return o.code ?? 'unknown'
}

/** The link a Team manager opens: the token in the fragment, so it never reaches server logs or Referer headers. */
export const registrationUrl = (token: string) => `${appUrl()}/register#${token}`

/** The Season's open sign-up link (FT-12): any Team registers itself there. The key is not secret from Teams, so it rides in the query. */
export const applyUrl = (key: string) => `${appUrl()}/register?apply=${key}`

/** An Organiser's read of the Season's sign-up link: the key (null until first turned on) and whether it is on; 'offline' when it could not be read. */
export async function applyLink(seasonId: string): Promise<{ key: string | null; enabled: boolean } | 'offline'> {
  try {
    const { data, error } = await supabase.schema('app').rpc('apply_link', { p_season_id: seasonId })
    if (error || !data || typeof data !== 'object') return 'offline'
    return data as { key: string | null; enabled: boolean }
  } catch {
    return 'offline'
  }
}

/**
 * Adds the ticked previous-Season Teams to this Season in one command, each with a new link made here (as add_team). Returns the
 * command's answer (code 'queued' offline); a refusal forgets the new tokens and drops the command from the queue.
 */
export async function addReturning(tournamentId: string, seasonId: string, fromTeamIds: string[]) {
  const teams = await Promise.all(fromTeamIds.map(async (from_team_id) => {
    const { token, hash } = await newLink()
    const link_id = crypto.randomUUID()
    rememberLink(link_id, token)
    return { from_team_id, team_id: crypto.randomUUID(), link_id, token_hash: hash }
  }))
  const r = await send('add_returning_teams', { season_id: seasonId, teams }, { scope: tournamentId })
  if (!r.ok && r.code !== 'queued') {
    if (r.commandId) void forgetRefused(r.commandId)
    for (const t of teams) rememberLink(t.link_id, null)
  }
  return r
}

/**
 * Asks the invite-team function to email a Team's Registration link (FT-11); false when it can't (not set up, offline, refused).
 * A plain fetch, as for the payment functions: functions.invoke adds an x-client-info header the function's CORS doesn't allow.
 */
export async function emailInvite(token: string, email: string): Promise<boolean> {
  try {
    const { data: { session } } = await supabase.auth.getSession()
    const res = await fetch(`${supabaseUrl}/functions/v1/invite-team/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${session?.access_token ?? ''}`, apikey: supabasePublishableKey },
      body: JSON.stringify({ token, email }),
      signal: AbortSignal.timeout(15000),
    })
    return res.ok && ((await res.json().catch(() => null)) as { ok?: boolean } | null)?.ok === true
  } catch {
    return false
  }
}
