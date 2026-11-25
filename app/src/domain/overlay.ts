import { supabase } from './supabase'

/** What the stream may see (supabase/migrations/0046): no Player field, photo or Eligibility data. Empty while the Season is not Paid. */
export type OverlayState = {
  match?: {
    id: string
    status?: string
    periods?: number
    rules?: { foul_warning: number | null; timeouts_per_period: number | null; power_play_minutes: number | null }
    home: { code: string; kit: string | null }
    away: { code: string; kit: string | null }
    score: { home: number; away: number }
    clock: { running: boolean; anchor_at: string | null; elapsed_ms: number; period: number; interval?: boolean }
    period: number
    fouls: { home: number; away: number }
    timeouts: { home: number; away: number }
  } | null
  power_play?: { short: 'home' | 'away'; period: number; start_ms: number; end_ms: number } | null
  /** Derived in the database (0048): score_bug, break, starting_soon or none. Missing or null: the score bug. */
  scene?: 'score_bug' | 'break' | 'starting_soon' | 'none' | null
  /** The Season's ad images (paths in the tournament-assets bucket), in Sponsor order. */
  ads?: string[]
  next_fixture?: { home: string; away: string; home_name?: string; away_name?: string; kickoff_at: string | null } | null
  branding?: { primary: string; secondary: string; logo_path: string | null; template: string }
  /** The Season's Sponsors in order (0049): the ticker. Empty or missing: no ticker. */
  sponsors?: { caption: string; logo_path: string }[]
  /** The ad pop-up while set (0049); the Overlay hides it once server time passes `until`. */
  sponsor?: { caption: string; logo_path: string; ad_path: string | null; until: string } | null
}

/** The public URL of a Tournament logo in the tournament-assets bucket (the same bucket and URL as domain/tournaments, which the Overlay may not import). */
export const logoUrl = (path: string) => supabase.storage.from('tournament-assets').getPublicUrl(path).data.publicUrl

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

/** The state behind a key, or null when the key matches nothing or the read failed (the page keeps what it shows). */
export async function readOverlay(key: string): Promise<OverlayState | null> {
  try {
    const { data, error } = await supabase.schema('app').rpc('overlay_by_key', { p_key: key })
    return error || !data || typeof data !== 'object' ? null : (data as OverlayState)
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
  const channel = supabase.channel('overlay:' + key, { config: { private: false } })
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
