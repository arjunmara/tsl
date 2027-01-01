import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { serverNow } from '../../domain/clock'
import { dropQueuedClock, dropQueuedRelease, dropQueuedGoal, forgetRefused, keepConsole, keptConsole, myQueued, noteVersion, send, useOutbox } from '../../domain/commands'
import { applyQueued, askTakeOver, benchFor, carded, clockCommand, dropPeriodEnd, periodName, readScene, elapsedAt, eventMinute, eventText, minuteSaid, goalMinute, handOverScoring, playerNames, goalsOf, readStreamSponsors, type StreamSponsor, periodButtons, pitchOf, readConsole, readScoringState, scorerName, stepClock, subsReason, takeOverScoring, takeScoring, timeoutReason, sceneLabels, type ClockOp, type Console as ConsoleData, type ConsoleTeam, type EventKind, type MatchEvent, type Scene, type ScoringState } from '../../domain/console'
import { formatDate, inZone } from '../../domain/format'
import { overlayLink } from '../../domain/overlay'
import { t } from '../../lang'
import { messageFor, messages } from '../../domain/messages'
import { PrimaryButton, SecondaryButton } from '../../ui/Button'
import { ConfirmSheet } from '../../ui/ConfirmSheet'
import { LangToggle } from '../../ui/LangToggle'
import { Problem } from '../auth/Screen'
import { setConsoleMode } from '../save-status/mode'
import { Unavailable, UUID } from '../setup/Setup'
import { useTimeUp, useWakeLock } from './Clock'
import { AwardsSheet, awardGroups, type Finish } from './Awards'
import { EventEditors } from './EventEditors'
import { EventLog } from './EventLog'
import { EventButtons } from './EventButtons'
import { detailChanges, detailExtras } from './goalDetail'
import { GoalButtons } from './GoalButtons'
import { Following, HandOverSheet } from './Handover'
import { Picker, type PickGroup } from './Picker'
import { PreMatch, startDraft, type Drafts } from './PreMatch'
import { SaveStatusBar } from '../save-status/SaveStatusBar'
import { Scoreboard } from './Scoreboard'
import { StreamMenu } from './StreamMenu'
import { UndoToast } from './UndoToast'

// A refusal for the lock or a revoked phone: the command stays in the outbox and goes to the hand-back (zero events lost); anything else is dropped.
// The command ids of the queued changes shown on the console of this page, and whether one had to wait (module state: read from handlers).
const appliedIds: string[] = []
const waitedFlag = { on: false }
const markWaited = () => void (waitedFlag.on = true)
const held = (code: string | null) => code === 'not_scoring_device' || code === 'not_authorized'

// Only a tap on "Share goal" needs the Templates, so they load then (OPT-1).
const GoalSheet = lazy(() => import('../graphics/Pack').then((m) => ({ default: m.GoalSheet })))

/**
 * /t/:tournamentId/score/:matchId (an Organiser) and /score/:matchId (a Scorer phone): the scoring console, full screen with no App bar or
 * Tab bar (Story 4.2). Opening it takes scoring when nobody holds the Match; one held by another phone opens read-only.
 */
export function Console({ scorer }: { scorer?: boolean }) {
  const { tournamentId = '', matchId = '' } = useParams()
  if ((!scorer && !UUID.test(tournamentId)) || !UUID.test(matchId)) return <Unavailable />
  return <Load key={matchId} tournamentId={tournamentId} matchId={matchId} scorer={!!scorer} />
}

function Load({ tournamentId, matchId, scorer }: { tournamentId: string; matchId: string; scorer: boolean }) {
  const navigate = useNavigate()
  const hash = useLocation().hash
  const [c, setC] = useState<ConsoleData | 'none' | 'offline' | 'unknown' | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [drafts, setDrafts] = useState<Drafts | null>(null)
  const [swapped, setSwapped] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [airQueued, setAirQueued] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [today] = useState(() => inZone(serverNow()).date)
  // The Match's version as this phone expects the server to have it: each clock command raises it by one, queued or not.
  const version = useRef(0)
  // The last scoring state seen: whether this phone held scoring, and the Match's version and event stamp.
  const seen = useRef({ holder: false, version: 0, stamp: null as string | null })
  // The open picker: a goal's scorer, a goal's assist, or the steps of an event (card colour, Player off, ...).
  const [picker, setPicker] = useState<{ team: string } | { assist: string } | { ev: EventKind; card?: 'yellow' | 'red'; off?: string; again?: string } | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  // "Start half-time" can be taken back for 8 seconds (Story 7.3); resume: the clock was running before it.
  const [half, setHalf] = useState<{ resume: boolean; text: string } | null>(null)
  // The Overlay's manual scene ('auto' when none), read from the server.
  const [scene, setScene] = useState<Scene | null>(null)
  // The Season's Sponsors for "Show ad" (Story 7.4).
  const [sponsors, setSponsors] = useState<StreamSponsor[]>([])
  const [menuOpen, setMenuOpen] = useState(false)
  // The Overlay key for "Copy Overlay link", only when the Season is Paid (an Organiser's phone).
  const [copyKey, setCopyKey] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [shareGoal, setShareGoal] = useState<string | null>(null)
  const [ask, setAsk] = useState<{ title: string; before: string; after: string; action: string; destructive?: boolean; run: () => void } | null>(null)
  const [announce, setAnnounce] = useState('')
  // The whistle (Story 4.6): the clock stopped here at `at`; the Awards sheet and Finish match send end_match with that time.
  const [fin, setFin] = useState<Finish | null>(null)
  // The clock as it was before "End the match", so "Back to the match" on the Finish sheet undoes the whistle (nothing was sent yet).
  const beforeWhistle = useRef<ConsoleData['clock'] | null>(null)
  // Who holds scoring, read every 2 s (Story 4.8); handOpen: the Hand over sheet.
  const [st, setSt] = useState<ScoringState | null>(null)
  const [handOpen, setHandOpen] = useState(false)
  const { entries } = useOutbox()
  useWakeLock()
  // The running period has reached its limit (0060): the next-period button becomes the main one and Pause goes.
  const timedOut = useTimeUp(typeof c === 'object' && c ? c.clock : null)

  // What this screen shows is kept on the phone with the command ids of the queued changes already in it, so a reload with no signal opens it again.
  // Set when a change had to wait: once the queue empties, the console is read again (the On-air flag, the ids the server gave).
  useEffect(() => {
    if (typeof c === 'object' && c) void keepConsole(matchId, c, appliedIds)
  }, [c, matchId])
  const onAirNow = typeof c === 'object' && !!c?.onAir
  useEffect(() => {
    setConsoleMode(onAirNow ? 'on-air' : 'console')
    return () => setConsoleMode(null)
  }, [onAirNow])

  const streamOk = typeof c === 'object' && !!c && c.match.seasonStatus === 'started' && c.teams.length === 2 && (scorer ? c.holder && c.onAir : true)
  const sceneSeason = typeof c === 'object' && c ? c.match.seasonId : ''
  const sceneKey = typeof c === 'object' && c ? `${c.clock.period}:${c.clock.interval}` : ''
  useEffect(() => {
    if (!streamOk) return
    let live = true
    void readScene(sceneSeason).then((s) => live && s && setScene(s))
    void readStreamSponsors(sceneSeason).then((l) => live && setSponsors(l))
    return () => {
      live = false
    }
  // The server resets a manual scene on a period change and on Undo, so the control reads it again then.
  }, [streamOk, sceneSeason, onAirNow, sceneKey])

  const tid = typeof c === 'object' && c ? c.match.tournamentId : ''
  useEffect(() => {
    if (!streamOk || scorer || !tid) return
    let live = true
    void overlayLink(tid).then((l) => live && setCopyKey(typeof l === 'object' && l.paid ? l.key : null))
    return () => {
      live = false
    }
    // Read again each time the stream menu opens: another phone may have made a new Overlay link (OV-1).
  }, [streamOk, scorer, tid, menuOpen])

  // Reads the console again, keeping the changes still in the outbox (waiting or held for the hand-back) as they are shown here.
  async function reread(full = false, hadScoring = true) {
    const again = await readConsole(matchId)
    if (typeof again !== 'object' || !('match' in again)) return null
    // A move of scoring: this phone's Match, clock, score and who holds it come from the server; a phone that has just become the holder also takes the line-ups.
    const gained = full && again.holder && !hadScoring
    if (gained) {
      setDrafts(Object.fromEntries(again.teams.map((tm) => [tm.teamId, startDraft(tm)])))
      setConfirmed(again.teams.length === 2 && again.teams.every((tm) => tm.lineup))
    }
    const keep = new Set((await myQueued()).flatMap((e) => [e.commandId, String(e.args.event_id ?? '')]))
    again.events.forEach((e) => void noteVersion(e.id, e.version ?? 1))
    setC((x) => {
      if (!x || typeof x !== 'object') return x
      const mine = (e: MatchEvent) => keep.has(e.id)
      const events = [...again.events.map((s) => (mine(s) ? x.events.find((l) => l.id === s.id) ?? s : s)), ...x.events.filter((l) => mine(l) && !again.events.some((s) => s.id === l.id))]
      return { ...x, ...(full ? { match: again.match, clock: again.clock, score: again.score, holder: again.holder, held: again.held, ...(gained ? { teams: again.teams } : {}) } : {}),
        onAir: again.onAir, events: events.sort((a, b) => b.enteredAt.localeCompare(a.enteredAt)) }
    })
    return again.match.version
  }
  // The queue of changes that waited has emptied: read the console once more.
  const waitingNow = entries.some((e) => e.state === 'pending')
  const wasWaiting = useRef(false)
  useEffect(() => {
    if (wasWaiting.current && !waitingNow && waitedFlag.on && typeof c === 'object' && c?.holder) {
      waitedFlag.on = false
      void reread()
      void readScene(sceneSeason).then((x) => x && setScene(x))
    }
    wasWaiting.current = waitingNow
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only the queue emptying matters
  }, [waitingNow])

  useEffect(() => {
    let live = true
    void (async () => {
      // A release still waiting from leaving this Match earlier would let go of scoring again once this console holds it (FT-3).
      await dropQueuedRelease(matchId)
      // With no signal the read isn't tried: with an expired token it would wait for a refresh that cannot happen.
      // The scoring state is read first: its stamp is never newer than the console read after it, so a change in between shows on the first poll.
      const base = navigator.onLine ? await readScoringState(matchId) : null
      if (base) seen.current = { ...seen.current, version: base.version, stamp: base.stamp }
      let first = navigator.onLine ? await readConsole(matchId) : { code: 'offline' as const }
      if (!live) return
      // No signal: the kept console with the changes still waiting to send applied to it, if this phone has opened the Match before.
      const kept = typeof first === 'object' && 'code' in first && first.code === 'offline' ? await keptConsole(matchId) : null
      if (kept) first = kept.console as ConsoleData
      if (!live) return
      if (first === 'none') return setC('none')
      if ('code' in first) return setC(first.code)
      let r: ConsoleData = first
      if (!kept && !r.holder && r.match.status !== 'finished' && r.match.seasonStatus === 'started' && r.teams.length === 2) {
        const tm = await takeScoring(r.match.seasonId, matchId)
        if (!live) return
        if (tm.ok) {
          const again = await readConsole(matchId)
          if (!live) return
          if (typeof again === 'object' && 'match' in again) r = again
        } else if (tm.code !== 'scoring_elsewhere') {
          setProblem(tm.code === 'offline' ? t(messages.take_offline) : messageFor(tm.code))
        }
      }
      // The changes still waiting (this phone's, from this page or an earlier one) go on top of the read; the kept console already holds some.
      const queue = await myQueued()
      if (!live) return
      r = applyQueued(r, queue, kept?.applied ?? [])
      appliedIds.splice(0, appliedIds.length, ...(kept?.applied ?? []), ...queue.map((e) => e.commandId))
      if (kept) waitedFlag.on = true
      version.current = r.match.version
      r.events.forEach((e) => void noteVersion(e.id, e.version ?? 1))
      r.teams.forEach((tm) => tm.squad.forEach((p) => playerNames.set(p.playerId, p.name)))
      setDrafts(Object.fromEntries(r.teams.map((tm) => [tm.teamId, startDraft(tm)])))
      setConfirmed(r.teams.length === 2 && r.teams.every((tm) => tm.lineup))
      setC(r)
    })()
    return () => {
      live = false
    }
  }, [matchId, attempt])

  // Leaving a Match that has not started lets go of scoring, so a phone that only looked does not block the Scorer (FT-3). Queued: it also goes later offline.
  const leaving = useRef<string | null>(null)
  const toRelease = typeof c === 'object' && c && c.holder && c.match.status === 'scheduled' ? c.match.seasonId : null
  useEffect(() => {
    leaving.current = toRelease
  }, [toRelease])
  useEffect(() => {
    // Queued on the Match's own scope, behind its line-ups and clock commands, so it never overtakes a change entered before leaving. Once per visit.
    let sent = false
    const release = () => {
      const season = leaving.current
      if (season && !sent) void send('release_scoring', { season_id: season, match_id: matchId }, { scope: matchId })
      sent ||= !!season
    }
    // A page the browser froze and restores (back-forward cache) already let go on pagehide: read again, which takes scoring again.
    const restored = (e: PageTransitionEvent) => e.persisted && (sent = false, setAttempt((n) => n + 1))
    window.addEventListener('pagehide', release)
    window.addEventListener('pageshow', restored)
    return () => {
      window.removeEventListener('pagehide', release)
      window.removeEventListener('pageshow', restored)
      release()
    }
  }, [matchId])

  // Every console polls the light scoring state every 2 s (one read at a time) and reads the whole console again when something moved: the holder changed,
  // or, on a phone that does not hold scoring, the Match's version or its events changed. That is how a read-only phone follows the clock and the score.
  const polling = typeof c === 'object' && c !== null && c.match.status !== 'finished' && c.match.seasonStatus === 'started'
  const holderNow = typeof c === 'object' && !!c && c.holder
  useEffect(() => {
    seen.current.holder = holderNow
  }, [holderNow])
  useEffect(() => {
    if (!polling) return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    let busy = false
    const tick = async () => {
      if (busy) return
      busy = true
      const s = navigator.onLine && !document.hidden ? await readScoringState(matchId) : null
      if (live && s) {
        setSt(s)
        const was = seen.current
        const moved = was.holder ? !s.mine : s.mine || (was.stamp !== null && (s.version !== was.version || s.stamp !== was.stamp))
        was.version = s.version
        was.stamp = s.stamp
        if (moved) version.current = (await reread(true, was.holder)) ?? version.current
      }
      busy = false
      if (live) timer = setTimeout(() => void tick(), 2000)
    }
    // Paused while the tab is hidden; back on screen, an immediate read.
    const shown = () => {
      if (!document.hidden) {
        clearTimeout(timer)
        void tick()
      }
    }
    document.addEventListener('visibilitychange', shown)
    void tick()
    return () => {
      live = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', shown)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- reread only reads refs, state setters and the Match id
  }, [polling, matchId])

  const leave = () => navigate(scorer ? { pathname: '/score', hash } : `/t/${tournamentId}`, { state: { tab: 'matches', note: t('The clock keeps running.') } })

  if (c === null) return <main className="console" aria-busy="true"><SaveStatusBar /><p className="body">{t('Opening the match…')}</p></main>
  if (c === 'none') return <Unavailable />
  if (typeof c === 'string') {
    return (
      <main className="console" tabIndex={-1}>
        <SaveStatusBar />
        {scorer && <LangToggle />}
        <Problem text={t(c === 'offline' ? messages.console_unopened : messages.console_unknown)} />
        <SecondaryButton label={t('Try opening the match again')} onClick={() => (setC(null), setAttempt((n) => n + 1))} />
        <SecondaryButton label={t('Leave console')} onClick={leave} />
      </main>
    )
  }

  const ordered = swapped ? [...c.teams].reverse() : c.teams
  const [home, away] = ordered
  const ready = c.teams.length === 2 && drafts && home && away
  const readOnly = !c.holder || c.match.status !== 'scheduled'
  const kits = Object.fromEntries(ordered.map((tm) => [tm.teamId, drafts?.[tm.teamId]?.kit ?? tm.registeredKit ?? '']))
  const running = c.match.seasonStatus === 'started' && c.match.status !== 'finished'
  const day = c.match.kickOff ? inZone(c.match.kickOff).date : today
  const onAir = c.onAir
  const scope = c.match.seasonId
  // The score is the undeleted goals per Team, in the Scoreboard's order.
  const view = { ...c, score: { home: home ? goalsOf(c.events, home.teamId) : 0, away: away ? goalsOf(c.events, away.teamId) : 0 } }
  const waiting = new Set(entries.filter((e) => e.state === 'pending').flatMap((e) => [e.commandId, String(e.args.event_id ?? '')]))
  const live = c.holder && c.match.status === 'live' && running
  const level = !!home && !!away && c.match.stage === 'knockout' && view.score.home === view.score.away
  const buttons = periodButtons(c.clock, c.rules, level)
  const teamOf = (id: string | null | undefined) => c.teams.find((tm) => tm.teamId === id)
  const picksOf = (tm: ConsoleTeam) => drafts?.[tm.teamId]?.picks ?? {}
  // On the pitch now: the starters with each sub applied (the goal picker, the assist picker and Edit goal use it).
  const squadOf = (tm: ConsoleTeam | undefined) => (tm && drafts ? pitchOf(tm, picksOf(tm), c.events).on : [])

  async function confirm() {
    if (!ready || !drafts || busy || !home || !away) return
    setBusy(true)
    setProblem(null)
    const side = (tm: typeof home) => ({ team_id: tm.teamId, kit_colour: drafts[tm.teamId]!.kit, formation: drafts[tm.teamId]!.formation ?? null,
      starters: tm.squad.filter((p) => drafts[tm.teamId]!.picks[p.playerId] === 'start').map((p) => p.playerId),
      bench: tm.squad.filter((p) => drafts[tm.teamId]!.picks[p.playerId] === 'bench').map((p) => p.playerId) })
    const cid = crypto.randomUUID()
    appliedIds.push(cid)
    const r = await send('confirm_lineups', { season_id: scope, match_id: matchId, home: side(home), away: side(away) }, { scope: matchId, commandId: cid })
    setBusy(false)
    if (r.ok || r.code === 'queued') {
      setConfirmed(true)
      setNotice(r.ok ? '' : t(messages.lineups_queued))
    } else {
      setProblem(r.code === 'lineup_invalid' && r.message ? r.message : messageFor(r.code))
    }
  }

  // A clock command: the clock changes on this phone at once (offline too), then the command goes through the outbox with the time of the tap.
  async function clockStep(op: ClockOp, ms?: number, end?: { at: string; args: Record<string, unknown> }) {
    if (!c || typeof c === 'string') return
    const at = end ? new Date(end.at) : serverNow()
    // For undo, ms is the resume flag: 1 when the clock was running before the half-time began.
    const step = stepClock(c.clock, op, at, c.rules, ms, op === 'undo' ? ms === 1 : undefined)
    if (!step) return
    // The toast shows once the command is accepted or queued.
    const pending = op === 'next' && step.clock.interval && !c.clock.interval
      ? { resume: c.clock.running, text: t('{period} ended', { period: periodName(c.clock.period, c.rules).replace(/^./, (x) => x.toUpperCase()) }) } : null
    setHalf(null)
    const expected = version.current++
    const cid = crypto.randomUUID()
    appliedIds.push(cid)
    setProblem(null)
    setNotice('')
    setC((x) => x && typeof x === 'object' ? { ...x, clock: step.clock, match: { ...x.match, status: step.status ?? x.match.status },
      events: step.event ? [{ id: cid, kind: step.event, period: step.clock.period, minute: Math.floor(step.clock.elapsedMs / 60000), enteredAt: at.toISOString(),
        home: view.score.home, away: view.score.away }, ...x.events] : step.undo ? dropPeriodEnd(x.events, step.clock.period) : x.events } : x)
    const r = await send(clockCommand[op], { season_id: scope, match_id: matchId, expected_version: expected, at: at.toISOString(), ...(op === 'set' ? { elapsed_ms: ms } : {}),
      ...(op === 'undo' ? { resume: ms === 1 } : {}), ...end?.args }, { scope: matchId, commandId: cid })
    if (r.ok || r.code === 'queued') setHalf(pending)
    // The server resets a manual scene on a period change; read it once the command is accepted, not before it reaches the server.
    if (r.ok) void readScene(scope).then((x) => x && setScene(x))
    // Finish match (Organiser): on to the Post-match pack, whether it went through or is waiting for a signal.
    const toPack = () => end && !scorer && navigate(`/t/${tournamentId}/m/${matchId}/pack`)
    if (r.ok) return (setFin(null), toPack())
    if (r.code === 'queued') return (setFin(null), setNotice(t(messages.clock_queued)), markWaited(), toPack())
    if (held(r.code)) return setProblem(messageFor(r.code))
    if (r.commandId) void forgetRefused(r.commandId)
    await dropQueuedClock(matchId)
    setProblem(r.code === 'downstream_started' && r.message ? r.message : messageFor(r.code))
    const again = await readConsole(matchId)
    if (typeof again === 'object' && 'match' in again) {
      version.current = again.match.version
      setC(again)
    }
  }

  // A goal command's answer: queued stays on this phone; a conflict goes to the hand-back; any other refusal is said once. Then the goals are read
  // again, keeping the ones (and the changes) still waiting in the outbox.
  async function settle(r: { ok: boolean; code: string | null; commandId?: string; message?: string | null }) {
    if (r.ok) return
    if (r.code === 'queued') return (setNotice(t(messages.clock_queued)), markWaited())
    if (r.code !== 'version_conflict') {
      if (r.commandId && !held(r.code)) {
        void forgetRefused(r.commandId)
        void dropQueuedGoal(r.commandId)
      }
      // The limits name the Team in the server's own words.
      setProblem((r.code === 'timeout_used' || r.code === 'subs_used') && r.message ? r.message : messageFor(r.code))
    }
    await reread()
  }

  // The whistle: the clock stops on this phone at this tap and the Awards sheet opens; nothing is sent until Finish match.
  function whistle() {
    if (!c || typeof c === 'string') return
    const at = serverNow()
    const step = stepClock(c.clock, 'end', at, c.rules)
    if (!step) return
    beforeWhistle.current = c.clock
    setC({ ...c, clock: step.clock })
    setFin({ at: at.toISOString(), step: 'sheet', hp: '', ap: '', mom: null, fair: null })
  }
  function finish() {
    if (!fin || !home || !away) return
    const pens = level ? { home_pens: Number(fin.hp), away_pens: Number(fin.ap) } : {}
    void clockStep('end', undefined, { at: fin.at, args: { home_pens: null, away_pens: null, ...pens, mom_player_id: fin.mom, fair_player_id: fin.fair } })
  }

  // Records a goal for a Team at once (offline too): who is a Player id, 'own' or 'unknown'. The minute and time are those of the tap.
  function goal(tm: ConsoleTeam, who: string) {
    if (!c || typeof c === 'string' || !home || !away) return false
    const at = serverNow()
    const id = crypto.randomUUID()
    appliedIds.push(id)
    const own = who === 'own'
    const player = own || who === 'unknown' ? null : who
    const e: MatchEvent = { id, kind: 'goal', period: c.clock.period, minute: goalMinute(c.clock, c.rules, at), enteredAt: at.toISOString(), home: null, away: null,
      teamId: tm.teamId, playerId: player, assistId: null, ownGoal: own, version: 1, clockMs: Math.floor(elapsedAt(c.clock, at)) }
    const events = [e, ...c.events]
    setProblem(null)
    setNotice('')
    setC({ ...c, events })
    setToast(id)
    setHalf(null)
    setAnnounce(t('Goal for {code}, {who}, {minute}. {home} {homeGoals}, {away} {awayGoals}.', { code: tm.code, who: own ? t('own goal') : player ? scorerName(e, tm) : t('unknown scorer'),
      minute: minuteSaid(e, c.rules), home: home.code, homeGoals: goalsOf(events, home.teamId), away: away.code, awayGoals: goalsOf(events, away.teamId) }))
    // The goal's version is 1 until its changes come back; each change replays from the outbox's base version for the goal.
    void noteVersion(id, 1)
    void send('record_goal', { season_id: scope, match_id: matchId, team_id: tm.teamId, player_id: player, own_goal: own, period: e.period,
      minute: e.minute, at: e.enteredAt, clock_ms: e.clockMs }, { scope: matchId, commandId: id }).then(settle)
    // The goal is saved; the sheet goes on to its optional details (an own goal has none).
    if (!own) setPicker({ assist: id })
    return !own
  }

  // Records a card, foul, sub, timeout or missed penalty at once (offline too); same outbox scope as goals and the clock.
  function record(kind: EventKind, tm: ConsoleTeam, player: string | null, on: string | null, card: 'yellow' | 'red' | null) {
    if (!c || typeof c === 'string') return
    const at = serverNow()
    const id = crypto.randomUUID()
    appliedIds.push(id)
    const e: MatchEvent = { id, kind, period: c.clock.period, minute: goalMinute(c.clock, c.rules, at), enteredAt: at.toISOString(), home: null, away: null,
      teamId: tm.teamId, playerId: player, playerOnId: on, card, clockMs: Math.floor(elapsedAt(c.clock, at)), version: 1 }
    setProblem(null)
    setNotice('')
    // From the newest state: a sending-off records two cards in one tap.
    setC((x) => (x && typeof x === 'object' ? { ...x, events: [e, ...x.events] } : x))
    setToast(id)
    setHalf(null)
    void noteVersion(id, 1)
    void send('record_event', { season_id: scope, match_id: matchId, kind, team_id: tm.teamId, player_id: player, player_on_id: on, card, period: e.period, minute: e.minute,
      clock_ms: e.clockMs, at: e.enteredAt }, { scope: matchId, commandId: id }).then(settle)
  }
  // The picker's steps for an event: card colour, then Player; Team; Player off, then Player coming on; Player.
  function stepOf(f: { ev: EventKind; card?: 'yellow' | 'red'; off?: string; again?: string }): { title: string; groups?: PickGroup[]; extras?: { label: string; value: string; reason?: string }[]; pick: (who: string) => boolean } | null {
    if (!c || typeof c === 'string' || !home || !away) return null
    const pair = [home, away]
    const everyone = (tm: ConsoleTeam): PickGroup => {
      const p = pitchOf(tm, picksOf(tm), c.events)
      return { heading: tm.name, players: [...p.on, ...p.bench.map((b) => ({ ...b, note: t('Bench') }))] }
    }
    const owner = (id: string) => c.teams.find((tm) => tm.squad.some((p) => p.playerId === id))
    const teams = (verb: string, reason?: (tm: ConsoleTeam) => string | null) => pair.map((tm) => ({ label: t('{verb} for {team}', { verb, team: tm.name }), value: tm.teamId, reason: reason?.(tm) ?? undefined }))
    const byTeam = (id: string) => c.teams.find((tm) => tm.teamId === id)
    if (f.ev === 'card' && !f.card) return { title: t('Which card?'), extras: [{ label: t('Give yellow card'), value: 'yellow' }, { label: t('Give red card'), value: 'red' }], pick: (v) => (setPicker({ ev: 'card', card: v as 'yellow' | 'red' }), true) }
    if (f.again) {
      const tm = owner(f.again)
      const name = tm?.squad.find((p) => p.playerId === f.again)?.name ?? ''
      // A second yellow is stored as a yellow and a red, which the Overlay announces as a second yellow.
      return { title: t('Second yellow for {name}. Send them off?', { name }), extras: [{ label: t('Send off {name}', { name }), value: 'off' }, { label: t('Give only the yellow card'), value: 'stay' }],
        pick: (v) => {
          if (!tm) return false
          record('card', tm, f.again!, null, 'yellow')
          if (v === 'off') record('card', tm, f.again!, null, 'red')
          return false
        } }
    }
    if (f.ev === 'card' && f.card === 'yellow') return { title: t('Who got the yellow card?'), groups: pair.map(everyone), pick: (id) => {
      if (carded(c.events, id, 'yellow')) return setPicker({ ev: 'card', card: 'yellow', again: id }), true
      if (owner(id)) record('card', owner(id)!, id, null, 'yellow')
      return false
    } }
    if (f.ev === 'card') return { title: t('Who got the red card?'), groups: pair.map(everyone), pick: (id) => (owner(id) && record('card', owner(id)!, id, null, f.card!), false) }
    if (f.ev === 'foul') return { title: t('Which Team fouled?'), extras: teams(t('Record foul')), pick: (id) => (byTeam(id) && record('foul', byTeam(id)!, null, null, null), false) }
    if (f.ev === 'timeout') return { title: t('Which Team takes the timeout?'), extras: teams(t('Record timeout'), (tm) => timeoutReason(c, tm)), pick: (id) => (byTeam(id) && record('timeout', byTeam(id)!, null, null, null), false) }
    if (f.ev === 'missed_penalty') return { title: t('Who missed the penalty?'), groups: pair.map(everyone), pick: (id) => (owner(id) && record('missed_penalty', owner(id)!, id, null, null), false) }
    if (!f.off) return { title: t('Who goes off?'), groups: pair.map((tm) => ({ heading: tm.name, players: pitchOf(tm, picksOf(tm), c.events).on, reason: subsReason(c, tm) ?? undefined })),
      pick: (id) => (setPicker({ ev: 'sub', off: id }), true) }
    const tm = owner(f.off)
    const bench = tm ? benchFor(c, tm, picksOf(tm)) : []
    return { title: t('Who comes on for {name}?', { name: tm?.squad.find((p) => p.playerId === f.off)?.name ?? '' }), groups: tm ? [{ heading: tm.name, players: bench, reason: bench.length ? undefined : t('No one on the {code} bench can come on.', { code: tm.code }) }] : [], pick: (id) => (tm && record('sub', tm, f.off!, id, null), false) }
  }
  // A change to a goal: applied here at once, then sent in the goal's own chain (a held conflict stops only that goal's later changes).
  function change(id: string, name: string, args: Record<string, unknown>, apply: (events: MatchEvent[]) => MatchEvent[]) {
    setProblem(null)
    setNotice('')
    setC((x) => (x && typeof x === 'object' ? { ...x, events: apply(x.events) } : x))
    const cid = crypto.randomUUID()
    appliedIds.push(cid)
    void send(name, { season_id: scope, event_id: id, ...args }, { scope: id, versionOf: id, commandId: cid }).then(settle)
  }
  // Takes a goal away (Undo, Delete goal): one still waiting to send is dropped from the outbox, otherwise the server deletes it.
  async function takeAway(id: string) {
    if (!c || typeof c === 'string' || !home || !away) return
    const rest = c.events.filter((x) => x.id !== id)
    setC((x) => (x && typeof x === 'object' ? { ...x, events: x.events.filter((y) => y.id !== id) } : x))
    if (c.events.find((x) => x.id === id)?.kind === 'goal') setAnnounce(`Goal removed. ${home.code} ${goalsOf(rest, home.teamId)}, ${away.code} ${goalsOf(rest, away.teamId)}.`)
    setToast(null)
    if (await dropQueuedGoal(id)) return
    const cid = crypto.randomUUID()
    appliedIds.push(cid)
    void send('delete_event', { season_id: scope, event_id: id }, { scope: id, versionOf: id, commandId: cid }).then(settle)
  }
  const patch = (id: string, p: Partial<MatchEvent>) => (events: MatchEvent[]) => events.map((x) => (x.id === id ? { ...x, ...p } : x))
  const toastEvent = c.events.find((x) => x.id === toast)
  const toastText = toastEvent && (toastEvent.kind === 'goal' ? t('Goal · {who} {minute} · {code}', { who: scorerName(toastEvent, teamOf(toastEvent.teamId)), minute: eventMinute(toastEvent, c.rules), code: teamOf(toastEvent.teamId)?.code ?? '' })
    : `${eventText(toastEvent, teamOf(toastEvent.teamId))} ${eventMinute(toastEvent, c.rules)}`)
  const flow = picker && 'ev' in picker ? stepOf(picker) : null
  const pickTeam = picker && 'team' in picker ? teamOf(picker.team) : undefined
  const assistEvent = picker && 'assist' in picker ? c.events.find((x) => x.id === picker.assist) : undefined
  const assistTeam = teamOf(assistEvent?.teamId)

  // Hand over, ask and take over need a signal: sent at once, never queued.
  async function moveScoring(run: () => Promise<{ ok: boolean; code: string | null }>) {
    if (busy) return
    setBusy(true)
    setProblem(null)
    setNotice('')
    const r = await run()
    setBusy(false)
    if (!r.ok) setProblem(r.code === 'offline' ? t(messages.move_offline) : messageFor(r.code))
    if (r.ok || r.code === 'version_conflict' || r.code === 'device_not_approved') version.current = (await reread(true, typeof c === 'object' && !!c && c.holder)) ?? version.current
  }
  const handOver = (deviceId: string) => void moveScoring(() => handOverScoring(scope, matchId, deviceId, version.current))
  const askToTake = () => void moveScoring(async () => {
    const r = await askTakeOver(scope, matchId)
    if (r.ok) setSt((x) => (x ? { ...x, request: { id: '', status: 'pending' } } : x))
    return r
  })
  const takeOver = () => void moveScoring(() => takeOverScoring(scope, matchId))

  // A scene is sent at once (queued offline), with no sheet; the control then shows what the server holds.
  async function pickScene(next: Scene) {
    setScene(next)
    setProblem(null)
    const r = await send('set_scene', { season_id: scope, scene: next }, { scope: matchId })
    if (r.ok) {
      const now = await readScene(scope)
      if (now) setScene(now)
    } else if (r.code !== 'queued') {
      setProblem(messageFor(r.code))
      setScene(await readScene(scope))
    }
  }

  // An ad is sent at once (queued offline), with no sheet; the Overlay shows it for 10 seconds.
  async function showAd(x: StreamSponsor) {
    setProblem(null)
    const r = await send('show_ad', { season_id: scope, sponsor_id: x.id, seconds: 10 }, { scope: matchId })
    if (!r.ok && r.code !== 'queued') setProblem(messageFor(r.code))
  }

  async function show() {
    if (busy) return
    setBusy(true)
    setProblem(null)
    const r = await send('show_on_stream', { season_id: scope, match_id: matchId }, { scope: matchId })
    setBusy(false)
    if (r.ok) setC((x) => (x && typeof x === 'object' ? { ...x, onAir: true } : x))
    else if (r.code === 'queued') setAirQueued(true)
    else setProblem(messageFor(r.code))
  }

  // Pre-match step: a scheduled Match whose line-ups are not confirmed yet shows only the stream action and the line-ups.
  const pre = !!ready && c.match.status === 'scheduled' && !confirmed
  const canStream = c.match.seasonStatus === 'started' && c.teams.length === 2 && c.match.status !== 'finished'
  const lineupsReady = c.teams.length === 2 && c.teams.every((tm) => !!tm.lineup)
  // A Line-ups pick without both line-ups falls back to the automatic scene in the database (0066), so it reads Auto here too.
  const sceneText = !scene || scene === 'auto' || (scene === 'lineups' && !lineupsReady) ? t('Auto') : t('{scene} (manual)', { scene: t(sceneLabels[scene]) })
  const airText = <><span className="console-air-dot" aria-hidden="true">●</span>{t('On the stream · {scene}', { scene: sceneText })}</>
  const menu = streamOk && !fin && c.match.status !== 'finished'
    ? <StreamMenu scene={scene} onPick={(s) => void pickScene(s)} sponsors={sponsors} onShowAd={(x) => void showAd(x)} open={menuOpen} setOpen={setMenuOpen} copyKey={copyKey} lineupsReady={lineupsReady} /> : null
  const title = ready ? `${c.match.round ? `${c.match.round} · ` : ''}${home.code} v ${away.code}` : t('Match')
  // Why the controls are read-only, in words (Following covers a Match held elsewhere).
  const unheld = c.match.status !== 'finished' && c.match.seasonStatus === 'started' && c.teams.length === 2 && !c.holder && !c.held
  const reason = c.match.status === 'finished' ? t('This Match is finished.') : c.match.seasonStatus !== 'started' ? t(messages.console_not_started)
    : c.teams.length < 2 ? t('This Match has no Teams yet.') : unheld ? t('Nobody is scoring this Match.') : null
  // Secondary, so Confirm line-ups (Pre-match) or Start clock stays the one Primary.
  const streamAction = (scorer ? c.holder : true) && canStream && !onAir && !airQueued && <SecondaryButton label={t('Show on stream')} onClick={busy ? undefined : () => void show()} />

  return (
    <main className="console" tabIndex={-1}>
      <header className="console-strip">
        <SecondaryButton label={t('Leave console')} onClick={leave} />
        <h1 className="title console-title">{title}</h1>
        <p className="meta console-date">{formatDate(day)}</p>
        {onAir && (menu
          ? <button type="button" className="console-air body-strong" aria-expanded={menuOpen} aria-label={menuOpen ? t('On the stream · {scene}. Close stream menu', { scene: sceneText }) : t('On the stream · {scene}. Open stream menu', { scene: sceneText })} onClick={() => setMenuOpen(!menuOpen)}>{airText}</button>
          : <p className="console-air body-strong">{airText}</p>)}
      </header>
      {scorer && <LangToggle />}
      {scorer && c.match.status === 'finished' && <PrimaryButton label={t('Open the post-match pack')} onClick={() => navigate({ pathname: `/score/${matchId}/pack`, hash })} />}
      {!c.holder && c.held && <Following st={st} scorer={scorer} canAsk={running} busy={busy} onAsk={askToTake}
        onTake={() => setAsk({ title: t('Take over scoring from {who}?', { who: st?.holderLabel ?? t("an organiser's phone") }), before: t('Scoring on {who}', { who: st?.holderLabel ?? t("an organiser's phone") }), after: t('Scoring on this phone'), action: t('Take over scoring'), run: takeOver })} />}
      {!(ready && home && away) && <SaveStatusBar />}
      <Problem text={problem} />
      <p className="meta" role="status" aria-live="polite">{notice}</p>
      {airQueued && !onAir && <p className="meta" role="status">{t('Goes on the stream when the signal returns.')}</p>}
      {reason && <p className="body" role="status">{reason}</p>}
      {unheld && <PrimaryButton label={t('Score this match')} onClick={busy ? undefined : () => void moveScoring(() => takeScoring(scope, matchId))} />}
      {pre && streamAction}
      {pre && menu}
      {pre && <SaveStatusBar />}
      {ready && home && away && !pre && (
        <>
          <div className="console-body">
          <div className="console-controls">
          {streamAction}
          <Scoreboard c={view} home={home} away={away} kits={kits} canCorrect={c.holder && running} onCorrect={(ms) => void clockStep('set', ms)}
            onHandOver={c.holder && running ? () => setHandOpen(true) : undefined} />
          {c.holder && running && fin && <PrimaryButton label={t('Finish match')} onClick={() => setFin({ ...fin, step: 'sheet' })} />}
          {c.holder && running && !fin && (
            <div className="clock-controls">
              {c.clock.interval || timedOut ? null : c.clock.running
                ? <button type="button" className="ui-button ui-primary clock-pause" onClick={() => void clockStep('pause')}><span className="clock-pause-icon" aria-hidden="true" />{t('Pause clock')}</button>
                : c.clock.period === 0 && !confirmed
                  ? null
                  : <PrimaryButton label={c.clock.period === 0 ? t('Start clock') : t('Resume clock')} onClick={() => void clockStep('start')} />}
              <div className="period-row">{buttons.map((b, i) => b.op === 'end'
                // One confirmation: "End the match" opens the Finish sheet, whose "Finish match" ends it (UX-6).
                ? timedOut && i === 0
                  ? <PrimaryButton key={b.label} label={b.label} onClick={whistle} />
                  : <SecondaryButton key={b.label} label={b.label} onClick={whistle} />
                : timedOut && i === 0
                  ? <PrimaryButton key={b.label} label={b.label} onClick={() => void clockStep('next')} />
                  : <SecondaryButton key={b.label} label={b.label} onClick={() => void clockStep('next')} />)}
                {timedOut && c.rules.clockFormat === 'running' && !c.clock.added && <SecondaryButton label={t('Add time')} onClick={() => void clockStep('add')} />}</div>
            </div>
          )}
          {live && !fin && !c.clock.interval && <GoalButtons home={home} away={away} kits={kits} onGoal={(tm) => setPicker({ team: tm.teamId })} />}
          {/* Not under the goal's details sheet: its 8 seconds start when the sheet closes. */}
          {toastEvent && live && !assistEvent && <UndoToast key={toastEvent.id} label={toastEvent.kind === 'goal' ? t('Goal recorded') : t('Event recorded')} text={toastText ?? ''}
            onUndo={() => void takeAway(toastEvent.id)}
            onAddAssist={toastEvent.kind !== 'goal' || toastEvent.ownGoal || toastEvent.assistId || toastEvent.goalType ? null : () => setPicker({ assist: toastEvent.id })} onExpire={() => setToast(null)} />}
          {half && live && !fin && <UndoToast key="half" label={t('Half-time started')} text={half.text} onAddAssist={null} onExpire={() => setHalf(null)}
            onUndo={() => (setHalf(null), void clockStep('undo', half.resume ? 1 : 0))} />}
          {live && !fin && <EventButtons rules={c.rules} onPick={(ev) => setPicker({ ev })} />}
          {menu}
          <SaveStatusBar />
          </div>
          <EventLog c={c} waiting={waiting} onEdit={live ? (e) => setEditing(e.id) : null} onShare={(e) => setShareGoal(e.id)} />
          {shareGoal && <Suspense fallback={null}><GoalSheet c={c} eventId={shareGoal} scorer={scorer} onClose={() => setShareGoal(null)} /></Suspense>}
          </div>
        </>
      )}
      {ready && drafts && c.match.status === 'scheduled' && confirmed && (
        <div className="prematch card">
          <p className="body-strong" role="status">{t('Line-ups confirmed · {home} {homeN} · {away} {awayN}', { home: home.code, homeN: Object.keys(drafts[home.teamId]?.picks ?? {}).length, away: away.code, awayN: Object.keys(drafts[away.teamId]?.picks ?? {}).length })}</p>
          {!readOnly && <SecondaryButton label={t('Change line-ups')} onClick={() => setConfirmed(false)} />}
        </div>
      )}
      {ready && drafts && c.match.status === 'scheduled' && !confirmed && (
        <PreMatch c={c} teams={ordered} drafts={drafts} setDrafts={(d) => (setConfirmed(false), setDrafts(d))} readOnly={readOnly} confirmed={confirmed} busy={busy}
          onSwap={() => (setConfirmed(false), setSwapped((s) => !s))} onConfirm={() => void confirm()} />
      )}
      <p className="ui-visually-hidden" role="status" aria-live="polite">{announce}</p>
      {flow && <Picker title={flow.title} groups={flow.groups} extras={flow.extras} onPick={flow.pick} onClose={() => setPicker(null)} />}
      <Picker title={flow ? null : pickTeam ? t('Who scored for {team}?', { team: pickTeam.name }) : assistTeam ? t('Who assisted for {team}, or how was it scored?', { team: assistTeam.name }) : null}
        players={pickTeam ? squadOf(pickTeam) : squadOf(assistTeam).filter((p) => p.playerId !== assistEvent?.playerId)}
        extras={pickTeam ? [{ label: t('Own goal'), value: 'own' }, { label: t('Unknown scorer'), value: 'unknown' }] : detailExtras()} skip={assistEvent && t('Skip goal details')}
        onPick={(who) => {
          if (pickTeam) return goal(pickTeam, who)
          if (assistEvent) detailChanges(assistEvent, who).forEach((d) => change(assistEvent.id, d.name, d.args, patch(assistEvent.id, d.patch)))
        }}
        onClose={() => {
          // Focus goes back to the Goal button of the Team that scored.
          if (assistTeam) document.querySelector<HTMLElement>(`button[aria-label="${t('GOAL {code}', { code: assistTeam.code })}"]`)?.focus()
          setPicker(null)
        }} />
      {fin && home && away && (
        <>
          <AwardsSheet fin={fin} setFin={setFin} home={home} away={away} shootout={level} score={`${view.score.home}–${view.score.away}`} onFinish={finish}
            onBack={() => { const was = beforeWhistle.current; setFin(null); if (was) setC((x) => (x && typeof x === 'object' ? { ...x, clock: was } : x)) }}
            nameOf={(id) => (id ? c.teams.flatMap((tm) => tm.squad).find((p) => p.playerId === id)?.name ?? t('None') : t('None'))} />
          <Picker title={fin.step === 'mom' ? t('Who is the Man of the Match?') : fin.step === 'fair' ? t('Who is the Fair Player?') : null} groups={awardGroups(ordered, picksOf)}
            extras={[{ label: t('Skip'), value: 'skip' }]} chosen={(fin.step === 'mom' ? fin.mom : fin.fair) ?? 'skip'}
            onPick={(who) => (setFin((f) => (f ? { ...f, [f.step === 'mom' ? 'mom' : 'fair']: who === 'skip' ? null : who } : f)), false)}
            onClose={() => setFin((f) => (f && (f.step === 'mom' || f.step === 'fair') ? { ...f, step: 'sheet' } : f))} />
        </>
      )}
      <EventEditors c={c} home={home!} away={away!} editing={editing} onClose={() => setEditing(null)} onAssist={(id) => setPicker({ assist: id })} picksOf={picksOf}
        setProblem={setProblem} ask={setAsk} change={change} takeAway={(id) => void takeAway(id)} />
      <HandOverSheet open={handOpen} devices={st?.mine ? st.devices : []} blocked={entries.length > 0} onPick={handOver} onClose={() => setHandOpen(false)} />
      <ConfirmSheet open={!!ask} title={ask?.title ?? ''} before={ask?.before ?? ''} after={ask?.after ?? ''} actionLabel={ask?.action ?? ''} destructive={ask?.destructive}
        note={t('This is logged.')} onClose={() => setAsk(null)} onConfirm={() => ask?.run()} />
    </main>
  )
}
