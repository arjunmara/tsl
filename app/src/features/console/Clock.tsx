import { useEffect, useState } from 'react'
import { clockText, serverNow } from '../../domain/clock'
import { elapsedAt, timeUp, type ClockState } from '../../domain/console'

/** Redraws the caller when the running clock reaches its limit, so "Time up" appears without a tap. */
export function useTimeUp(clock: ClockState | null): boolean {
  const [fired, tick] = useState(0)
  const limit = clock?.limitMs
  // Each firing runs this again, so a timer that fired early (the clock offset moved) is set once more until the limit is reached.
  useEffect(() => {
    if (!clock || !clock.running || limit == null || clock.added || clock.interval) return
    const left = limit - elapsedAt(clock, serverNow())
    if (left <= 0) return
    const t = setTimeout(() => tick((n) => n + 1), left + 50)
    return () => clearTimeout(t)
  }, [clock, limit, fired])
  return !!clock && timeUp(clock, serverNow())
}

/** The Match clock as mm:ss ("20:00 +0:45" in added time), redrawn four times a second from the server-corrected time, with "Time up" at the limit while `live`. Not a live region: nothing announces it. */
export function Clock({ clock, live = true }: { clock: ClockState; live?: boolean }) {
  const [, tick] = useState(0)
  useEffect(() => {
    if (!clock.running) return
    const t = setInterval(() => tick((n) => n + 1), 250)
    return () => clearInterval(t)
  }, [clock.running])
  const now = serverNow()
  return (
    <>
      <span className="clock-time" data-testid="clock">{clockText(elapsedAt(clock, now), clock.limitMs, clock.added)}</span>
      {live && timeUp(clock, now) && <span className="body-strong scoreboard-timeup" data-testid="time-up"> Time up</span>}
    </>
  )
}

/** Keeps the screen on while the console is open. The browser drops the lock when the page is hidden, so it is asked for again when shown. */
export function useWakeLock() {
  useEffect(() => {
    let lock: WakeLockSentinel | null = null
    let pending = false
    let gone = false
    const ask = async () => {
      if (gone || pending || document.visibilityState !== 'visible' || (lock && !lock.released)) return
      pending = true
      try {
        const got = (await navigator.wakeLock?.request('screen')) ?? null
        if (gone) void got?.release()
        else lock = got
      } catch {
        // No wake lock here (or refused): the screen may dim, the clock stays right.
      } finally {
        pending = false
      }
    }
    void ask()
    document.addEventListener('visibilitychange', ask)
    return () => {
      gone = true
      document.removeEventListener('visibilitychange', ask)
      void lock?.release()
    }
  }, [])
}
