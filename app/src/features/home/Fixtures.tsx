import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { t } from '../../lang'
import { DndContext, KeyboardSensor, MouseSensor, TouchSensor, useDraggable, useDroppable, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core'
import { forgetRefused, queuedFor, runCommand, send, useOutbox } from '../../domain/commands'
import { suggestFixtures } from '../../domain/fixtures'
import { formatDate, inZone } from '../../domain/format'
import { allClashes, matchMeta, overlayMatches, ownFormatText, seasonMatches, staleFixtures, type Match } from '../../domain/matches'
import { messageFor, messages } from '../../domain/messages'
import type { Team } from '../../domain/teams'
import { PrimaryButton, SecondaryButton } from '../../ui/Button'
import { ConfirmSheet } from '../../ui/ConfirmSheet'
import { StatusPill } from '../../ui/StatusPill'
import { Problem } from '../auth/Screen'
import { useOnline } from '../app/online'
import { PackLink } from '../graphics/Pack'
import { Draw, useDraw } from './Draw'
import { seasonQs, type Head } from './Home'
import { Standings, useStandings } from './Standings'
import { useTeams } from './Teams'

/** The Season's Fixtures in order, with this user's pending swaps and kick-offs laid over; reloads when the signal returns. */
export function useMatches(tournamentId: string, seasonId: string) {
  const [matches, setMatches] = useState<Match[] | 'offline' | 'unknown' | null>(null)
  const [published, setPublished] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const pending = useOutbox().entries.length
  useEffect(() => {
    const again = () => setAttempt((n) => n + 1)
    window.addEventListener('online', again)
    return () => window.removeEventListener('online', again)
  }, [])
  useEffect(() => {
    let live = true
    void (async () => {
      const r = await seasonMatches(seasonId)
      const queued = await queuedFor(tournamentId)
      if (!live) return
      setMatches('code' in r ? r.code : overlayMatches(r.matches, queued, seasonId))
      if (!('code' in r)) setPublished(r.published)
    })()
    return () => {
      live = false
    }
  }, [tournamentId, seasonId, attempt, pending])
  return { matches, published, reload: () => setAttempt((n) => n + 1), retry: () => (setMatches(null), setAttempt((n) => n + 1)) }
}

/** A side as the card shows it: the Team's code, or the source label while the Team is not known. */
export const sideText = (teamId: string | null, src: string | null, byId: Map<string, Team>) =>
  teamId ? byId.get(teamId)?.code ?? '?' : src ?? '?'

/** A side's code, with the Team's full name as the browser's tooltip on hover. */
export const Side = ({ teamId, src, byId }: { teamId: string | null; src: string | null; byId: Map<string, Team> }) =>
  <span className="match-side" title={teamId ? byId.get(teamId)?.name : undefined}>{sideText(teamId, src, byId)}</span>

/** "4–2", "4–4 · pens 5–3" after a shootout, "3–0 (walkover)", or "3–0 forfeit" (FT-9: the played score is in `playedText`). */
export const resultText = (m: Match) => m.hg == null || m.ag == null ? '' : m.forfeitTo ? `${m.forfeitTo === m.homeTeamId ? '3–0' : '0–3'} forfeit` : `${m.hg ?? 0}–${m.ag ?? 0}${m.homePens != null ? ` · pens ${m.homePens}–${m.awayPens}` : ''}${m.walkover ? ' (walkover)' : ''}`

/** "Played 1–3": what a forfeited Match was really played as; empty for any other Match. */
export const playedText = (m: Match) => (m.forfeitTo && m.hg != null && m.ag != null ? `Played ${m.hg}–${m.ag}` : '')

/** "Kick-off not set", or the BS and AD day with the time. */
export function kickOffText(kickOff: string | null) {
  if (!kickOff) return t('Kick-off not set')
  const z = inZone(kickOff)
  return `${formatDate(z.date)} · ${z.time}`
}

/**
 * The Matches tab from the Draw on (Stories 3.1, 3.2): the "Suggest fixtures" action, the Match cards, and the Draw board
 * below. The phone works out the pairings and sends the whole list in one command that needs a signal.
 */
export function Fixtures({ tournamentId, head: h, fallback, onPublished, onOpenGraphics }: { tournamentId: string; head: Head; fallback: string; /** Told each time the read says otherwise: also when the answer to publishing was lost. */ onPublished?: (published: boolean) => void; onOpenGraphics?: () => void }) {
  const navigate = useNavigate()
  const { teams } = useTeams(tournamentId, h.season.id)
  const { slots } = useDraw(tournamentId, h.season.id)
  const { matches, published, reload, retry } = useMatches(tournamentId, h.season.id)
  const standings = useStandings(h.season.id, Array.isArray(matches) && matches.length > 0)
  const online = useOnline()
  const pending = useOutbox().entries.filter((e) => e.scope === tournamentId && e.state === 'pending').length
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [justPublished, setJustPublished] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [clashing, setClashing] = useState<string[] | null>(null)
  const [arranging, setArranging] = useState(false)
  const inflight = useRef(false) // a swap sent, its result not on the cards yet: the versions shown are stale
  const moved = useRef<{ id: string; dir: 'up' | 'down'; idx: number } | null>(null)
  const list = useRef<HTMLUListElement>(null)
  // A dragged Match's new order, shown until the list read after its swaps arrives (`until`: the list it replaces; null while they are sent).
  const [hold, setHold] = useState<{ ids: string[]; until: unknown } | null>(null)
  const chain = useRef(false)
  const latest = useRef<unknown>(null)
  const sensors = useSensors(useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { distance: 8 } }), useSensor(KeyboardSensor))
  const league = h.season.structure.structure === 'league'
  const editable = h.season.status === 'registration'
  const started = h.season.status === 'started'
  // After start an Organiser can still rearrange the Fixtures, each swap confirmed first (Story 3.6).
  const [asking, setAsking] = useState<{ title: string; before: string; after: string; go: () => void } | null>(null)

  useEffect(() => onPublished?.(published), [published, onPublished])

  // After a Move up / Move down the card sits somewhere else in the list; put focus back on its button.
  useEffect(() => {
    latest.current = matches
    if (chain.current) return
    inflight.current = false
    const m = moved.current
    if (!m || !Array.isArray(matches) || matches.findIndex((x) => x.id === m.id) === m.idx) return
    moved.current = null
    const card = list.current?.querySelector(`[data-card="${m.id}"]`)
    ;(card?.querySelector<HTMLElement>(`[data-dir="${m.dir}"]`) ?? card?.querySelector<HTMLElement>('[data-dir]'))?.focus()
  }, [matches])

  if (!Array.isArray(matches)) {
    return matches === null
      ? <div aria-busy="true"><p className="ui-visually-hidden">Loading</p><div className="skeleton-card" /></div>
      : <>
        <Problem text={matches === 'offline' ? messages.offline : messages.fixtures_unknown} />
        <SecondaryButton label="Try loading the Fixtures again" onClick={retry} />
      </>
  }
  const approved = Array.isArray(teams) ? teams.filter((t) => t.status === 'approved') : []
  const approvedIds = new Set(approved.map((t) => t.id))
  const byId = new Map(Array.isArray(teams) ? teams.map((t) => [t.id, t]) : [])
  const placed = new Set(Array.isArray(slots) ? slots.map((s) => s.teamId) : [])
  const ready = league ? approved.length >= 2 : approved.length >= 2 && approved.every((t) => placed.has(t.id))

  async function suggest(replace: boolean) {
    if (busy) return
    setBusy(true)
    setNotice('')
    setProblem(null)
    const fixtures = suggestFixtures(h.season.structure, approved, (Array.isArray(slots) ? slots : []).filter((x) => approvedIds.has(x.teamId)))
    const r = await runCommand('suggest_fixtures', { season_id: h.season.id, fixtures, replace })
    if (r.ok) setNotice('Fixtures suggested')
    else setProblem(messageFor(r.code))
    setBusy(false)
    reload()
  }

  /** Sends one edit through the outbox. A conflict goes to the hand-back sheet; any other refusal is said here. */
  async function edit(name: string, args: Record<string, unknown>, confirmed = false) {
    setProblem(null)
    const r = await send(name, { season_id: h.season.id, ...args }, { scope: tournamentId, ...(confirmed ? { confirmed: true as const } : {}) })
    if (confirmed && (r.ok || r.code === 'queued')) setNotice(messages.moved_logged)
    if (!r.ok && r.code !== 'queued' && r.code !== 'version_conflict') {
      if (r.commandId) void forgetRefused(r.commandId)
      setProblem(messageFor(r.code))
    }
    if (!r.ok && r.code !== 'queued') {
      moved.current = null
      inflight.current = false
    }
    return r.ok || r.code === 'queued'
  }
  const doSwap = (a: Match, b: Match, confirmed: boolean) => inflight.current ? undefined
    : (inflight.current = true, setNotice(''), edit('swap_fixtures', { match_a: a.id, version_a: a.version, match_b: b.id, version_b: b.version }, confirmed))
  const swap = (a: Match, b: Match) => {
    if (inflight.current) return
    if (!started) return doSwap(a, b, false)
    const [na, nb] = [pairName(a), pairName(b)]
    const [pa, pb] = [matches.indexOf(a) + 1, matches.indexOf(b) + 1]
    setAsking({ title: `Swap ${na} and ${nb}?`, before: `${na} is Match ${pa}, ${nb} is Match ${pb}`, after: `${nb} is Match ${pa}, ${na} is Match ${pb}`,
      go: () => void doSwap(a, b, true) })
  }
  const move = (i: number, dir: 'up' | 'down') => {
    if (inflight.current) return
    moved.current = { id: matches[i]!.id, dir, idx: i }
    void swap(matches[i]!, matches[dir === 'up' ? i - 1 : i + 1]!)
  }
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    const a = matches.find((m) => m.id === active.id)
    const b = matches.find((m) => m.id === over?.id)
    if (!a || !b || a === b || inflight.current) return
    if (started) swap(a, b)
    else void drop(matches.indexOf(a), matches.indexOf(b))
  }
  /** Moves the Match at `from` to `to`, the ones between shifting by one: a swap with each neighbour on the way, so any point it stops at is a valid order. */
  async function drop(from: number, to: number) {
    if (!Array.isArray(matches)) return
    const step = from < to ? 1 : -1
    const ids = matches.map((m) => m.id)
    ids.splice(to, 0, ids.splice(from, 1)[0]!)
    chain.current = inflight.current = true
    setNotice('Saving the new order')
    setHold({ ids, until: null })
    let a = matches[from]!
    let ok = true
    for (let i = from; ok && i !== to; i += step) {
      const b = matches[i + step]!
      ok = await edit('swap_fixtures', { match_a: a.id, version_a: a.version, match_b: b.id, version_b: b.version })
      a = { ...a, version: a.version + 1 }
    }
    chain.current = false
    setHold(ok ? { ids, until: latest.current } : null)
    setNotice(ok ? `${pairName(a)} is now Match ${to + 1}` : '')
    reload()
  }
  async function publish() {
    if (busy) return
    setBusy(true)
    setNotice('')
    setProblem(null)
    const r = await runCommand('publish_fixtures', { season_id: h.season.id })
    setJustPublished(r.ok)
    if (r.ok) setNotice('Fixtures published')
    else setProblem(messageFor(r.code))
    setBusy(false)
    reload()
  }

  const sides = new Map((standings.data?.sides ?? []).map((x) => [x.matchId, x]))
  const pairName = (m: Match) => {
    const s = sides.get(m.id)
    return `${sideText(s ? s.homeTeamId : m.homeTeamId, m.homeSrc, byId)} v ${sideText(s ? s.awayTeamId : m.awayTeamId, m.awaySrc, byId)}`
  }
  const holding = hold && (hold.until === null || hold.until === matches) ? hold.ids : null
  const shown = holding ? [...matches].sort((a, b) => holding.indexOf(a.id) - holding.indexOf(b.id)) : matches
  const waiting = pending > 0 || !!holding
  const draggable = editable && !published && !arranging && matches.length > 1
  /** Matches played at the same time are said first, every one of them; the Organiser can still publish. */
  function askPublish() {
    const lines = allClashes(h.season.settings, matches as Match[]).map(({ a, b, shared }) =>
      `${pairName(a)} (${kickOffText(a.kickOff)}) and ${pairName(b)} (${kickOffText(b.kickOff)})${shared ? `: ${byId.get(shared)?.code ?? '?'} plays in both` : ''}.`)
    if (lines.length) setClashing(lines)
    else void publish()
  }
  // Fixtures made before a Team was withdrawn, or approved, no longer match the Teams (FT-2); only said, never changed here.
  const stale = Array.isArray(teams) ? staleFixtures(matches, teams, started) : { gone: [], missing: [] }
  const codes = (ids: string[]) => ids.map((id) => byId.get(id)?.code ?? '?').join(', ')
  const isStale = stale.gone.length > 0 || stale.missing.length > 0
  // Only when a new suggestion would be accepted: the whole Draw recorded and nothing still waiting to send (a queued approval).
  const canResuggest = editable && !published && online && matches.length > 0 && ready && !waiting
  const missing = matches.filter((m) => !m.kickOff).length
  const action = !(editable || started) || !h.season.structure.structure ? null : matches.length ? (
    <>
      {arranging ? <PrimaryButton label="Finish arranging" onClick={() => (moved.current = null, setArranging(false))} />
        : <SecondaryButton label="Arrange fixtures" onClick={() => setArranging(true)} />}
      {editable && !published && (!online ? <><p className="meta">Suggesting fixtures needs a signal.</p><p className="meta">Publishing fixtures needs a signal.</p></> : (
        <>
          {!isStale && <SecondaryButton label="Suggest fixtures again" onClick={() => setConfirm(true)} />}
          {waiting ? <PrimaryButton label="Publish fixtures" disabled disabledReason="Waiting for your changes to send." />
            : missing ? <PrimaryButton label="Publish fixtures" disabled disabledReason={`${missing} ${missing === 1 ? 'Match has' : 'Matches have'} no kick-off time.`} />
            : <PrimaryButton label="Publish fixtures" onClick={askPublish} />}
        </>
      ))}
    </>
  ) : !online ? (
    <p className="meta">Suggesting fixtures needs a signal.</p>
  ) : ready ? (
    <PrimaryButton label="Suggest fixtures" onClick={() => void suggest(false)} />
  ) : (
    <PrimaryButton label="Suggest fixtures" disabled disabledReason={league ? 'Approve at least two Teams first.' : 'Record the whole draw first.'} />
  )

  // "Next up" (Story 4.2, UX-3): the first live Match, else the next scheduled one with both Teams known, carries the tab's one Primary;
  // any other live Match, and the next scheduled one while a Match is live, keep "Score this match" as a Secondary.
  const known = (m: Match) => { const s = sides.get(m.id); return !!((s ? s.homeTeamId : m.homeTeamId) && (s ? s.awayTeamId : m.awayTeamId)) }
  const nextMatch = started ? matches.find((m) => m.status === 'live') ?? matches.find((m) => (m.status ?? 'scheduled') === 'scheduled' && known(m)) : undefined
  // The next scheduled Match stays reachable while another is live (a second phone scores it).
  const nextScheduled = started ? matches.find((m) => (m.status ?? 'scheduled') === 'scheduled' && known(m))?.id : undefined
  const scorable = (m: Match) => started && (m.status === 'live' || m.id === nextScheduled) && m.id !== nextMatch?.id
  const bodyOf = (m: Match) => {
    const s = sides.get(m.id)
    const home = sideText(s ? s.homeTeamId : m.homeTeamId, m.homeSrc, byId)
    const away = sideText(s ? s.awayTeamId : m.awayTeamId, m.awaySrc, byId)
    const own = ownFormatText(h.season.settings, m)
    const body = (
      <>
        <span className="meta">{matchMeta(m)}</span>
        <span className="match-sides">
          <Side teamId={s ? s.homeTeamId : m.homeTeamId} src={m.homeSrc} byId={byId} />
          <span className="meta" aria-label="versus">v</span>
          <Side teamId={s ? s.awayTeamId : m.awayTeamId} src={m.awaySrc} byId={byId} />
        </span>
        {m.status === 'finished'
          ? <span className="match-result"><StatusPill state="done" label="FT" /><span className="body-strong">{resultText(m)}</span>{m.forfeitTo && <span className="meta">{playedText(m)}</span>}</span>
          : m.status === 'live'
            ? <span className="match-result"><StatusPill state="live" label="Live" /><span className="body-strong">{resultText(m) || '0–0'}</span></span>
            : <span className="meta">{kickOffText(m.kickOff)}</span>}
        {own && <span className="meta">{own}</span>}
      </>
    )
    return { home, away, body }
  }
  const card = (m: Match, i: number) => {
    const { home, away, body } = bodyOf(m)
    if (!arranging) {
      const open = (
        <button type="button" className={`card match-card${m.forfeitTo ? ' is-withdrawn' : ''}`} onClick={() => navigate(`/t/${tournamentId}/m/${m.id}${seasonQs(h)}`)}>
          {body}
          <svg className="match-chevron" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 5l7 7-7 7" /></svg>
        </button>
      )
      if (draggable) return <ArrangeCard key={m.id} id={m.id} index={i} direct name={`${home} v ${away}`}>{open}</ArrangeCard>
      return <li key={m.id}>
        {open}
        {m.status === 'finished' && <PackLink tournamentId={tournamentId} matchId={m.id} qs={seasonQs(h)} />}
        {scorable(m) && <SecondaryButton label="Score this match" onClick={() => navigate(`/t/${tournamentId}/score/${m.id}`)} />}
      </li>
    }
    return (
      <ArrangeCard key={m.id} id={m.id} index={i} swaps={started} name={`${home} v ${away}`} onUp={i > 0 ? () => move(i, 'up') : undefined}
        onDown={i < matches.length - 1 ? () => move(i, 'down') : undefined}>
        {body}
      </ArrangeCard>
    )
  }
  const rounds = published && !arranging ? [...new Set(matches.map((m) => m.round))] : null

  return (
    <div className="fixtures">
      {!started && published && <StatusPill state="done" label="Published" />}
      {h.season.status === 'finished' && <p className="meta">{messages.season_finished}</p>}
      {!started && action}
      {isStale && (
        <div role="status" className="card">
          {stale.gone.length > 0 && <p className="body">Fixtures name {codes(stale.gone)}, no longer in this Season.</p>}
          {stale.missing.length > 0 && <p className="body">{codes(stale.missing)} {stale.missing.length === 1 ? 'has' : 'have'} no Fixtures.</p>}
          {published && !started && <p className="meta">The Fixtures are published, so they can't be suggested again.</p>}
          {editable && !published && !ready && <p className="meta">Record the whole draw first.</p>}
          {canResuggest && <SecondaryButton label="Suggest fixtures again" onClick={() => setConfirm(true)} />}
        </div>
      )}
      <p role="status" aria-live="polite" className="body-strong">{notice}</p>
      {justPublished && onOpenGraphics && <SecondaryButton label="Open the fixtures Graphics" onClick={onOpenGraphics} />}
      <Problem text={problem} />
      {nextMatch && !arranging && (
        <section className="card next-up" aria-label="Next up">
          <h3 className="body-strong">Next up</h3>
          {bodyOf(nextMatch).body}
          <PrimaryButton label="Score this match" onClick={() => navigate(`/t/${tournamentId}/score/${nextMatch.id}`)} />
        </section>
      )}
      {matches.length > 0 && (rounds ? rounds.map((r) => (
        <section key={r}>
          <h3 className="body-strong">{r}</h3>
          <ul className="cards">{matches.map((m, i) => m.round === r && card(m, i))}</ul>
        </section>
      )) : (
        <DndContext sensors={sensors} onDragEnd={onDragEnd}>
          {draggable && <p className="meta">Drag a Match by its handle to change the order. Its kick-off time stays with it.</p>}
          <ul className="cards" ref={list}>{shown.map(card)}</ul>
        </DndContext>
      ))}
      {started && published && <StatusPill state="done" label="Published" />}
      {started && action}
      {matches.length > 0 && !arranging && standings.data && (
        <Standings seasonId={h.season.id} rows={standings.data.rows} matches={matches} sides={sides} byId={byId}
          canRecord={h.season.status === 'started'} reload={standings.reload} />
      )}
      {league ? (!matches.length && !editable && <p className="body">{fallback}</p>)
        : ((editable && !published) || !matches.length) && <Draw tournamentId={tournamentId} head={h} fallback={fallback} onOpenGraphics={onOpenGraphics} />}
      {league && !matches.length && editable && !ready && <p className="body">{fallback}</p>}
      <ConfirmSheet open={!!asking} title={asking?.title ?? ''} before={asking?.before ?? ''} after={asking?.after ?? ''}
        actionLabel="Swap these two Fixtures" note={messages.logged_note} onConfirm={() => asking?.go()}
        onClose={() => (inflight.current || (moved.current = null), setAsking(null))} />
      <ConfirmSheet open={!!clashing} title={clashing?.length === 1 ? 'Publish with 2 Matches at the same time?' : `Publish with ${clashing?.length ?? 0} clashes?`} before="Not published" after="Published"
        note={clashing?.join('\n')} actionLabel="Publish the Fixtures anyway" onConfirm={() => void publish()} onClose={() => setClashing(null)} />
      <ConfirmSheet open={confirm} title={`Replace the ${matches.length} suggested Fixtures?`} before={`${matches.length} suggested Fixtures`}
        after="a new suggestion" actionLabel="Replace the Fixtures" destructive onConfirm={() => void suggest(true)} onClose={() => setConfirm(false)} />
    </div>
  )
}

/* eslint-disable react-hooks/refs -- dnd-kit's setters and props, not React refs read in render */
/** One Match card that can be dragged: a handle, the card (also where a drag can land), and while arranging Move up / Move down at 48px, 8px apart. `direct`: the card in the plain list; `swaps`: a drop swaps the two instead of moving one in. */
function ArrangeCard({ id, index, name, direct, swaps, onUp, onDown, children }: { id: string; index: number; name: string; direct?: boolean; swaps?: boolean; onUp?: () => void; onDown?: () => void; children: React.ReactNode }) {
  const drag = useDraggable({ id, data: { index } })
  const drop = useDroppable({ id })
  const t = drag.transform
  const over = !drop.isOver || drag.isDragging ? '' : swaps ? ' is-over' : Number(drop.active?.data.current?.index) < index ? ' is-over-after' : ' is-over-before'
  return (
    <li ref={(n) => (drag.setNodeRef(n), drop.setNodeRef(n))} data-card={id}
      className={`${direct ? 'match-drag' : 'card match-arrange'}${drag.isDragging ? ' is-dragging' : ''}${over}`}
      style={t ? { transform: `translate(${t.x}px, ${t.y}px)` } : undefined}>
      <button type="button" ref={drag.setActivatorNodeRef} className="match-handle" aria-label={`Drag ${name} to another place`}
        {...drag.listeners} {...drag.attributes}>
        <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true">
          <circle cx="9" cy="6" r="1.6" /><circle cx="15" cy="6" r="1.6" /><circle cx="9" cy="12" r="1.6" /><circle cx="15" cy="12" r="1.6" />
          <circle cx="9" cy="18" r="1.6" /><circle cx="15" cy="18" r="1.6" />
        </svg>
      </button>
      <div className="match-arrange-body">{children}</div>
      {!direct && <div className="match-moves">
        {onUp && <button type="button" data-dir="up" className="ui-button ui-secondary" aria-label={`Move up ${name}`} onClick={onUp}>Move up</button>}
        {onDown && <button type="button" data-dir="down" className="ui-button ui-secondary" aria-label={`Move down ${name}`} onClick={onDown}>Move down</button>}
      </div>}
    </li>
  )
}
/* eslint-enable react-hooks/refs */
