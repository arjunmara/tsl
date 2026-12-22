import { supabase } from './supabase'

/** What a fan may see (supabase/migrations/0072): names already gated by the database; no date of birth, photo, document, Staff or contact. */
export type PublicPage = {
  /** The page's key, for the live channel when the page was opened by its name (0075). */
  key?: string
  tournament: string
  season: { number: number; status: string; starts_on: string | null; venue: string | null } | null
  teams?: { id: string; name: string; code: string; kit: string | null; logo?: string | null; withdrawn: boolean }[]
  matches?: { id: string; ord: number; stage: 'group' | 'knockout' | 'league'; round: string; label: string | null; home: string | null; away: string | null
    home_src: string | null; away_src: string | null; kick_off: string | null; status: string; hg: number | null; ag: number | null
    home_pens: number | null; away_pens: number | null; walkover: boolean; forfeit_to: string | null }[]
  standings?: { grp: number; pos: number; team: string; p: number; w: number; d: number; l: number; gf: number; ga: number; gd: number; pts: number; provisional: boolean; withdrawn: boolean }[]
  scorers?: { name: string | null; team: string; goals: number; withdrawn: boolean }[]
  events?: { match_id: string; kind: 'goal' | 'card'; card: 'yellow' | 'red' | null; own_goal: boolean; minute: number; team: string | null; name: string | null }[]
}

const keep = (key: string) => `tsl-public:${key}`

/** The page behind a key: read now, kept on this device for offline. { code: 'off' } when the key matches nothing or the page is off; 'offline' with nothing kept. */
export async function readPublicPage(key: string): Promise<{ page: PublicPage; kept: boolean } | { code: 'off' | 'offline' }> {
  const kept = () => {
    try {
      const last = JSON.parse(localStorage.getItem(keep(key)) ?? 'null') as PublicPage | null
      if (last && typeof last === 'object' && typeof last.tournament === 'string') return { page: last, kept: true }
    } catch {
      // Blocked or bad storage: nothing kept.
    }
    return { code: 'offline' as const }
  }
  if (!navigator.onLine) return kept()
  try {
    const { data, error, status } = await supabase.schema('app').rpc('public_page', { p_key: key })
    if (error) return status === 0 || !navigator.onLine ? kept() : { code: 'off' }
    if (!data || typeof data !== 'object') {
      try {
        localStorage.removeItem(keep(key))
      } catch {
        // Blocked storage.
      }
      return { code: 'off' }
    }
    try {
      localStorage.setItem(keep(key), JSON.stringify(data))
    } catch {
      // Storage full or blocked: only the offline fallback is lost.
    }
    return { page: data as PublicPage, kept: false }
  } catch {
    return kept()
  }
}

/** An Organiser's public page: the key (null until first turned on), its link name (null when none) and whether it is on; 'offline' when it could not be read. */
export async function publicPageLink(tournamentId: string): Promise<{ key: string | null; enabled: boolean; name: string | null } | 'offline'> {
  try {
    const { data, error } = await supabase.schema('app').rpc('public_page_link', { p_tournament_id: tournamentId })
    if (error || !data || typeof data !== 'object') return 'offline'
    return data as { key: string | null; enabled: boolean; name: string | null }
  } catch {
    return 'offline'
  }
}

/** The live Matches (0073): as the Overlay carries a clock, plus goals and cards with names already gated. */
export type LiveMatch = {
  id: string; home: string | null; away: string | null; status: string; hg: number; ag: number; home_pens: number | null; away_pens: number | null
  clock: { running: boolean; anchor_at: string | null; elapsed_ms: number; period: number; interval?: boolean; limit_ms?: number | null; added?: boolean }
  events: NonNullable<PublicPage['events']>[number][]
}
export type PublicLive = { matches: LiveMatch[] }

/** The live state behind a key; null when the read failed or the page is off. */
export async function readPublicLive(key: string): Promise<PublicLive | null> {
  try {
    const { data, error } = await supabase.schema('app').rpc('public_live', { p_key: key })
    return !error && data && typeof data === 'object' && Array.isArray((data as PublicLive).matches) ? (data as PublicLive) : null
  } catch {
    return null
  }
}

// The fallback poll while the channel is not joined: 30 s. A test may shorten it with ?poll=<ms> (at least 500), only in dev or on localhost.
const local = import.meta.env.DEV || ['localhost', '127.0.0.1'].includes(location.hostname)
export const POLL = Math.max(500, (local && Number(new URLSearchParams(location.search).get('poll'))) || 30_000)

/** Passes on every broadcast of `public:<key>`; reads on joining, and every 30 s while the channel is not joined. Returns the stop function. */
export function watchPublicLive(key: string, onState: (s: PublicLive) => void): () => void {
  let live = true
  let joined = false
  let seq = 0
  // A read that finishes after a newer read or broadcast started is stale and dropped.
  const read = () => {
    const n = ++seq
    void readPublicLive(key).then((s) => live && n === seq && s && onState(s))
  }
  const channel = supabase.channel('public:' + key, { config: { private: true } })
    .on('broadcast', { event: 'state' }, (m) => {
      if (!live || !m.payload || !Array.isArray((m.payload as PublicLive).matches)) return
      seq++
      onState(m.payload as PublicLive)
    })
    .subscribe((status) => {
      joined = status === 'SUBSCRIBED'
      if (joined) read()
    })
  const poll = setInterval(() => !joined && read(), POLL)
  return () => {
    live = false
    clearInterval(poll)
    void supabase.removeChannel(channel)
  }
}
