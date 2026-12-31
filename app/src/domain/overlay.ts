import type { Layout } from './layout'
import { supabase } from './supabase'

export * from './layout'

/** One Team's line-up on the stream: nothing of a Player but shirt number (null when none) and name, and in Maidan and Kuna a starter's cut-out (0090): its path, null without Photo consent. */
export type LineupSide = { code: string; name: string; kit: string | null; logo_path?: string | null; formation?: string | null; starters: { number: number | null; name: string; photo?: string | null }[]; bench: { number: number | null; name: string }[] }

/** A Team on the stream; name and logo since 0087. */
export type OverlayTeam = { code: string; kit: string | null; name?: string; logo_path?: string | null }
/** A goal (0087), counted for `side`; name null: an own goal or an unknown scorer. at: when the server heard of it, null when it was sent late and is not announced. */
export type OverlayGoal = { side: 'home' | 'away'; name: string | null; number: number | null; minute: number; own_goal: boolean; at: string | null }

/** A card or substitution (0088). In a substitution name goes off and on_name comes on. */
export type OverlayMoment = { kind: 'card' | 'sub'; side: 'home' | 'away'; name: string | null; number: number | null; minute: number; card: 'yellow' | 'red' | 'second_yellow' | null
  on_name: string | null; on_number: number | null; at: string }

/** What the stream may see (supabase/migrations/0046): no date of birth or Eligibility data; Player fields only in `lineups` (0066), and a photo's path only there and with consent (0090). Empty while the Season is not Paid. */
export type OverlayState = {
  match?: {
    id: string
    status?: string
    periods?: number
    rules?: { foul_warning: number | null; timeouts_per_period: number | null; power_play_minutes: number | null }
    home: OverlayTeam
    away: OverlayTeam
    score: { home: number; away: number }
    pens?: { home: number; away: number } | null
    label?: string | null
    goals?: OverlayGoal[]
    /** The latest cards and substitutions, oldest first (0088). */
    moments?: OverlayMoment[]
    clock: { running: boolean; anchor_at: string | null; elapsed_ms: number; period: number; interval?: boolean; limit_ms?: number | null; added?: boolean }
    period: number
    fouls: { home: number; away: number }
    timeouts: { home: number; away: number }
  } | null
  power_play?: { short: 'home' | 'away'; period: number; start_ms: number; end_ms: number } | null
  /** Derived in the database (0048): score_bug, break, starting_soon or none. Missing or null: the score bug. */
  scene?: 'score_bug' | 'break' | 'starting_soon' | 'lineups' | 'none' | null
  /** Both Teams' confirmed line-ups while the scene is lineups (0066): shirt number and Player name only. Null or missing: nothing to draw. */
  lineups?: { home: LineupSide; away: LineupSide } | null
  /** The Season's ad images (paths in the tournament-assets bucket), in Sponsor order. */
  ads?: string[]
  next_fixture?: { home: string; away: string; home_name?: string; away_name?: string; kickoff_at: string | null
    home_kit?: string | null; away_kit?: string | null; home_logo?: string | null; away_logo?: string | null; label?: string | null; venue?: string | null } | null
  /** name: the Tournament's, since 0090. */
  branding?: { name?: string; primary: string; secondary: string; logo_path: string | null; template: string }
  /** The Season's Sponsors in order (0049): the ticker. Empty or missing: no ticker. */
  sponsors?: { caption: string; logo_path: string }[]
  /** The ad pop-up while set (0049); the Overlay hides it once server time passes `until`. */
  sponsor?: { caption: string; logo_path: string; ad_path: string | null; until: string } | null
  /** The saved Layout (0050); null or missing: DEFAULT_LAYOUT. */
  layout?: Layout | null
}

/** The saved Layout and its version (0 when none was saved), or 'offline'. Organisers of the Tournament only. */
export async function readLayout(tournamentId: string): Promise<{ layout: Layout | null; version: number } | 'offline'> {
  try {
    const { data, error } = await supabase.schema('app').from('overlay_layout').select('layout, version').eq('tournament_id', tournamentId).maybeSingle()
    if (error) return 'offline'
    return { layout: (data?.layout as Layout | null | undefined) ?? null, version: data?.version ?? 0 }
  } catch {
    return 'offline'
  }
}

/** The public URL of a Tournament logo in the tournament-assets bucket (the same bucket and URL as domain/tournaments, which the Overlay may not import). */
export const logoUrl = (path: string) => supabase.storage.from('tournament-assets').getPublicUrl(path).data.publicUrl

/** The public URL of a Team's logo, or null (the same bucket and URL as domain/teamLogo, which the Overlay may not import). */
export const teamLogoUrl = (path: string | null | undefined) => (path ? supabase.storage.from('team-logos').getPublicUrl(path).data.publicUrl : null)

/** A starter's cut-out as a local image URL, or null. The bucket is private: the database lets this page read a photo only while its Player's line-up is on air (0090). Tried three times, as the stream's connection may drop for a moment. */
export async function starterPhoto(path: string): Promise<string | null> {
  for (const wait of [0, 1000, 3000]) {
    if (wait) await new Promise((r) => setTimeout(r, wait))
    const { data } = await supabase.storage.from('player-photos').download(path).catch(() => ({ data: null }))
    if (data) return URL.createObjectURL(data)
  }
  return null
}

/** An Organiser's Overlay link for the Tournament's latest Season: the key and whether the Season is Paid. */
export async function overlayLink(tournamentId: string): Promise<{ key: string; paid: boolean } | 'missing' | 'offline'> {
  try {
    const { data, error } = await supabase.schema('app').rpc('overlay_link', { p_tournament_id: tournamentId })
    if (error) return 'offline'
    return data && typeof data === 'object' && 'key' in data ? (data as { key: string; paid: boolean }) : 'missing'
  } catch {
    return 'offline'
  }
}

/** The state behind a key; {} when the key matches nothing (replaced: the page goes blank); null when the read failed (the page keeps what it shows). */
export async function readOverlay(key: string): Promise<OverlayState | null> {
  try {
    const { data, error } = await supabase.schema('app').rpc('overlay_by_key', { p_key: key })
    // No error and no row: the key was replaced (OV-1), so the page shows nothing. A failed read keeps what it shows.
    if (error) return null
    return data && typeof data === 'object' ? (data as OverlayState) : {}
  } catch {
    return null
  }
}

/** Reads now and on every (re)subscribe, and passes each broadcast on. Returns the stop function. */
export function watchOverlay(key: string, onState: (s: OverlayState) => void): () => void {
  let live = true
  let seq = 0
  let got = false
  const give = (s: OverlayState) => {
    got = true
    onState(s)
  }
  // A read that finishes after a newer read or broadcast started is stale and dropped.
  const read = () => {
    const n = ++seq
    void readOverlay(key).then((s) => live && n === seq && s && give(s))
  }
  const channel = supabase.channel('overlay:' + key, { config: { private: true } })
    .on('broadcast', { event: 'state' }, (m) => {
      if (!live || !m.payload || typeof m.payload !== 'object') return
      seq++
      give(m.payload as OverlayState)
    })
    .subscribe((status) => status === 'SUBSCRIBED' && read())
  read()
  // Until something arrives, keep asking: a failed or empty first read must not leave the stream blank.
  const retry = setInterval(() => !got && read(), 5000)
  return () => {
    live = false
    clearInterval(retry)
    void supabase.removeChannel(channel)
  }
}
