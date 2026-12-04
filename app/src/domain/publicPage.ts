import { supabase } from './supabase'

/** What a fan may see (supabase/migrations/0072): names already gated by the database; no date of birth, photo, document, Staff or contact. */
export type PublicPage = {
  tournament: string
  season: { number: number; status: string; starts_on: string | null; venue: string | null } | null
  teams?: { id: string; name: string; code: string; kit: string | null; withdrawn: boolean }[]
  matches?: { id: string; ord: number; stage: 'group' | 'knockout' | 'league'; round: string; label: string | null; home: string | null; away: string | null
    home_src: string | null; away_src: string | null; kick_off: string | null; status: string; hg: number | null; ag: number | null
    home_pens: number | null; away_pens: number | null; walkover: boolean; void?: boolean; void_team?: string | null }[]
  standings?: { grp: number; pos: number; team: string; p: number; w: number; d: number; l: number; gf: number; ga: number; gd: number; pts: number; provisional: boolean }[]
  scorers?: { name: string | null; team: string; goals: number }[]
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

/** An Organiser's public page: the key (null until first turned on) and whether it is on; 'offline' when it could not be read. */
export async function publicPageLink(tournamentId: string): Promise<{ key: string | null; enabled: boolean } | 'offline'> {
  try {
    const { data, error } = await supabase.schema('app').rpc('public_page_link', { p_tournament_id: tournamentId })
    if (error || !data || typeof data !== 'object') return 'offline'
    return data as { key: string | null; enabled: boolean }
  } catch {
    return 'offline'
  }
}
