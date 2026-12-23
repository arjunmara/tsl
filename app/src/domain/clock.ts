import { supabase } from './supabase'

// Server-corrected time: the offset from app.server_now(), asked at app start, when the signal comes back
// and when the page is shown again, taking the round trip's midpoint. Until an answer arrives (or when none
// ever does) the offset is 0. A failed call keeps the last offset.
let offset = 0
let asked = 0
let applied = 0
const MAX_ROUND_TRIP = 5000

export async function syncClock() {
  const n = ++asked
  try {
    const sent = Date.now()
    const { data, error } = await supabase.schema('app').rpc('server_now')
    const back = Date.now()
    const t = Date.parse(String(data))
    // A slow answer says little about the clock; an older answer never overwrites a newer one.
    if (error || Number.isNaN(t) || back - sent > MAX_ROUND_TRIP || n < applied) return
    applied = n
    offset = t - (sent + back) / 2
  } catch {
    // Keep the last offset.
  }
}

export const serverNow = () => new Date(Date.now() + offset)

// The Match clock's time limit (0060). One display rule for the console, the Overlay and anything else that prints the clock.

/** Shown time: the elapsed time, never past the period's limit unless added time was asked for. A clock with no limit (before 0060) is uncapped. */
export const capMs = (ms: number, limit?: number | null, added?: boolean): number => (limit == null || added ? ms : Math.min(ms, limit))

/** "20:00", then "20:00 +1:30" while added time counts; ms is the capped time from capMs. Past an hour the minutes keep counting. */
export function clockText(ms: number, limit?: number | null, added?: boolean): string {
  const two = (n: number) => String(n).padStart(2, '0')
  const mmss = (t: number) => `${two(Math.floor(t / 60))}:${two(t % 60)}`
  const s = Math.floor(Math.max(0, ms) / 1000)
  if (!added || limit == null || ms <= limit) return mmss(s)
  const extra = s - Math.floor(limit / 1000)
  return `${mmss(Math.floor(limit / 1000))} +${Math.floor(extra / 60)}:${two(extra % 60)}`
}

/** The period has reached its limit and no added time was asked for: "Time up". */
export const reachedLimit = (ms: number, limit?: number | null, added?: boolean): boolean => limit != null && !added && ms >= limit
