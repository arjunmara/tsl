import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import type { Console } from '../../domain/console'
import { combinedCaption, emptyReason, graphicFile, matchOfConsole, packConsole, packData, type Kind, type Pack as PackT, type PlayerData } from '../../domain/graphics'
import { matchMeta, matchSeason, seasonMatches, type Match } from '../../domain/matches'
import { t } from '../../lang'
import { messages } from '../../domain/messages'
import { backIcon, IconButton, PrimaryButton, SecondaryButton } from '../../ui/Button'
import { LangToggle } from '../../ui/LangToggle'
import { Sheet } from '../../ui/Sheet'
import { Problem } from '../auth/Screen'
import { sideText, useMatches } from '../home/Fixtures'
import { readHead } from '../home/Home'
import { Unavailable, UUID } from '../setup/Setup'
import { useTeams } from '../home/Teams'
import { canShareFiles, PlayerCard, ResultCard, saveBlob, type CardState } from './GraphicCard'

const KINDS: Kind[] = ['goal', 'card', 'missed', 'mom', 'fair']

/** /t/:tournamentId/m/:matchId/pack: the Post-match pack of a finished Match (Story 5.4), read fresh at every opening. Nothing is uploaded or written. */
export function PackPage() {
  const { tournamentId = '', matchId = '' } = useParams()
  if (!UUID.test(tournamentId) || !UUID.test(matchId)) return <Unavailable />
  return <Load key={matchId} tournamentId={tournamentId} matchId={matchId} />
}

function Load({ tournamentId, matchId }: { tournamentId: string; matchId: string }) {
  const navigate = useNavigate()
  const seasonParam = useSearchParams()[0].get('season') ?? undefined
  const qs = seasonParam ? `?season=${seasonParam}` : ''
  const [found, setFound] = useState<{ seasonId: string; match: Match } | 'missing' | 'offline' | 'unknown' | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    void (async () => {
      const h = await readHead(tournamentId, seasonParam)
      if (!live) return
      if (typeof h === 'string') return setFound(h)
      const r = await seasonMatches(h.season.id)
      if (!live) return
      const match = 'code' in r ? null : r.matches.find((m) => m.id === matchId)
      // An old link without ?season= to a Match of an earlier Season: open it in its own Season.
      const other = !('code' in r) && !match && !seasonParam ? await matchSeason(matchId) : null
      if (!live) return
      if (other && other !== h.season.id) return void navigate(`?season=${other}`, { replace: true })
      setFound('code' in r ? r.code : match ? { seasonId: h.season.id, match } : 'missing')
    })()
    return () => {
      live = false
    }
  }, [tournamentId, matchId, seasonParam, attempt, navigate])
  if (found === 'missing') return <Unavailable />
  return (
    <main className="home">
      <header className="home-bar">
        <IconButton label="Back to the Match" onClick={() => navigate(`/t/${tournamentId}/m/${matchId}${qs}`)}>{backIcon}</IconButton>
        <h1 className="title home-title">Post-match pack</h1>
      </header>
      <div className="home-panel">
        {found === null ? (
          <div aria-busy="true"><p className="ui-visually-hidden">Loading</p><div className="skeleton-card" /></div>
        ) : typeof found === 'string' ? (
          <>
            <Problem text={found === 'offline' ? messages.offline : messages.fixtures_unknown} />
            <SecondaryButton label="Try loading the pack again" onClick={() => (setFound(null), setAttempt((n) => n + 1))} />
          </>
        ) : found.match.status !== 'finished' ? (
          <>
            <p className="body">{messages.pack_not_finished}</p>
            <SecondaryButton label="Check the pack again" onClick={() => (setFound(null), setAttempt((n) => n + 1))} />
          </>
        ) : <PackBody tournamentId={tournamentId} seasonId={found.seasonId} match={found.match} />}
      </div>
    </main>
  )
}

function PackBody({ tournamentId, seasonId, match, scorer = false }: { tournamentId: string; seasonId: string; match: Match; scorer?: boolean }) {
  const [pack, setPack] = useState<PackT | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [gen, setGen] = useState(0)
  const sharing = useRef(false)
  const [states, setStates] = useState<CardState[]>([])
  const [notice, setNotice] = useState('')
  const [words, setWords] = useState('')
  const shown = useRef('')
  useEffect(() => {
    let live = true
    void packData(tournamentId, seasonId, match, scorer).then((r) => {
      if (!live) return
      if ('code' in r) return setProblem(t(r.code === 'offline' ? messages.offline : r.code === 'unavailable' ? messages.pack_scorer_only : messages.graphic_failed))
      setProblem(null)
      // Signing makes a new URL every read: only changed content (the cut-out aside) needs new PNGs.
      const k = JSON.stringify({ ...r, players: r.players.map((d) => ({ ...d, base: 0, cutout: !!d.cutout })), result: r.result })
      if (k === shown.current) return
      shown.current = k
      // New content: forget the PNGs of the old one and make every card afresh.
      setStates([])
      setGen((n) => n + 1)
      setPack(r)
    })
    return () => {
      live = false
    }
  }, [tournamentId, seasonId, match, scorer, attempt])

  const again = () => setAttempt((n) => n + 1)
  const set = (i: number) => (s: CardState) => setStates((x) => (x[i] === s ? x : Object.assign([...x], { [i]: s })))
  // Cards are made one at a time in pack order: a card waits until each one before it has a PNG or a failure.
  const canRender = (i: number) => Array.from({ length: i }, (_, j) => states[j]).every((s) => !!s)

  const total = pack ? 1 + pack.players.length : 0
  const pngs = states.slice(0, total).filter((s): s is Blob => s instanceof Blob)
  const allReady = !!pack && pngs.length === total

  async function shareAll() {
    if (!pack || !allReady || sharing.current) return
    sharing.current = true
    try {
      await send()
    } finally {
      sharing.current = false
    }
  }

  async function send() {
    if (!pack) return
    setNotice('')
    setWords('')
    const names = [graphicFile(pack.result), ...pack.players.map((p) => p.file)]
    const files = pngs.map((b, i) => new File([b], names[i]!, { type: 'image/png' }))
    const text = combinedCaption(pack)
    if (canShareFiles(files)) {
      try {
        await navigator.share({ files, text })
        return
      } catch (e) {
        // Cancelling the share sheet is not a problem.
        if (e instanceof DOMException && e.name === 'AbortError') return
      }
    }
    pngs.forEach((b, i) => saveBlob(b, names[i]!))
    try {
      await navigator.clipboard.writeText(text)
      setNotice(t(messages.images_saved))
    } catch {
      setNotice(t(messages.images_saved_no_copy))
      setWords(text)
    }
  }

  if (!pack) {
    return problem ? (
      <>
        <Problem text={problem} />
        <SecondaryButton label={t('Try loading the pack again')} onClick={again} />
      </>
    ) : <div aria-busy="true"><p className="ui-visually-hidden">{t('Loading')}</p><div className="skeleton-card" /></div>
  }
  return (
    <>
      <p className="meta">{matchMeta(match)}</p>
      {pack.kept && <p role="status" className="banner body-strong">{t(messages.pack_kept)}</p>}
      {allReady
        ? <PrimaryButton label={t('Share all Graphics')} onClick={() => void shareAll()} />
        : <PrimaryButton label={t('Share all Graphics')} disabled disabledReason={t('Available once every Graphic is made.')} />}
      <p role="status" aria-live="polite" className="body-strong">{notice}</p>
      {words && <p className="body graphic-caption">{words}</p>}
      <Problem text={problem} />
      <ResultCard key={`${gen}-0`} primary={false} data={pack.result} onRetry={again} canRender={canRender(0)} onState={set(0)} />
      {KINDS.map((k) => {
        const cards = pack.players.map((d, i) => ({ d, i: i + 1 })).filter((x) => x.d.kind === k)
        return cards.length === 0
          ? <p key={k} className="meta">{t(emptyReason[k])}</p>
          : cards.map(({ d, i }) => <PlayerCard key={`${gen}-${i}`} primary={false} data={d} onRetry={again} canRender={canRender(i)} onState={set(i)} />)
      })}
    </>
  )
}

/** /score/:matchId/pack: the Post-match pack on a Scorer phone that scored the Match (SC-1). Outside the Organiser shell; no Player photos, no links to Organiser screens. */
export function ScorerPackPage() {
  const { matchId = '' } = useParams()
  const navigate = useNavigate()
  const { hash } = useLocation()
  const [found, setFound] = useState<{ seasonId: string; tournamentId: string; match: Match } | 'missing' | 'offline' | 'unknown' | null>(null)
  const [attempt, setAttempt] = useState(0)
  const ok = UUID.test(matchId)
  useEffect(() => {
    if (!ok) return
    let live = true
    void packConsole(matchId).then(({ c }) => {
      if (!live) return
      if (c === 'none') return setFound('missing')
      if ('code' in c) return setFound(c.code)
      setFound({ seasonId: c.match.seasonId, tournamentId: c.match.tournamentId, match: matchOfConsole(c) })
    })
    return () => {
      live = false
    }
  }, [matchId, ok, attempt])
  const back = () => navigate({ pathname: '/score', hash })
  const retry = () => (setFound(null), setAttempt((n) => n + 1))
  return (
    <main className="home">
      <header className="home-bar">
        <IconButton label={t('Back to Matches you scored')} onClick={back}>{backIcon}</IconButton>
        <h1 className="title home-title">{t('Post-match pack')}</h1>
      </header>
      <div className="home-panel">
        <LangToggle />
        {!ok || found === 'missing' ? (
          <>
            <Problem text={t(messages.pack_scorer_only)} />
            <SecondaryButton label={t('Back to Matches you scored')} onClick={back} />
          </>
        ) : found === null ? (
          <div aria-busy="true"><p className="ui-visually-hidden">{t('Loading')}</p><div className="skeleton-card" /></div>
        ) : typeof found === 'string' ? (
          <>
            <Problem text={t(found === 'offline' ? messages.offline : messages.fixtures_unknown)} />
            <SecondaryButton label={t('Try loading the pack again')} onClick={retry} />
          </>
        ) : found.match.status !== 'finished' ? (
          <>
            <p className="body">{t(messages.pack_not_finished)}</p>
            <SecondaryButton label={t('Check the pack again')} onClick={retry} />
          </>
        ) : <PackBody tournamentId={found.tournamentId} seasonId={found.seasonId} match={found.match} scorer />}
      </div>
    </main>
  )
}

/** "Open the post-match pack" for a finished Match. */
export function PackLink({ tournamentId, matchId, qs = '' }: { tournamentId: string; matchId: string; qs?: string }) {
  return <p className="body"><Link to={`/t/${tournamentId}/m/${matchId}/pack${qs}`}>Open the post-match pack</Link></p>
}

/** The Graphics tab: one entry per finished Match of the Season, newest first. */
export function PackList({ tournamentId, seasonId, qs = '' }: { tournamentId: string; seasonId: string; qs?: string }) {
  const { matches } = useMatches(tournamentId, seasonId)
  const { teams } = useTeams(tournamentId, seasonId)
  if (matches === null || teams === null) return <div aria-busy="true"><p className="ui-visually-hidden">Loading</p><div className="skeleton-card" /></div>
  if (typeof matches === 'string') return <Problem text={matches === 'offline' ? messages.offline : messages.fixtures_unknown} />
  const byId = new Map(Array.isArray(teams) ? teams.map((t) => [t.id, t]) : [])
  const done = matches.filter((m) => m.status === 'finished').sort((a, b) => (b.kickOff ?? '').localeCompare(a.kickOff ?? '') || b.ord - a.ord)
  if (done.length === 0) return <p className="body">No finished Matches yet</p>
  return (
    <ul className="cards">
      {done.map((m) => (
        <li key={m.id}>
          <Link className="card match-card" to={`/t/${tournamentId}/m/${m.id}/pack${qs}`}>
            {`${sideText(m.homeTeamId, m.homeSrc, byId)} ${m.hg ?? 0}–${m.ag ?? 0} ${sideText(m.awayTeamId, m.awaySrc, byId)} · ${m.round}`}
          </Link>
        </li>
      ))}
    </ul>
  )
}

/** One goal's Graphic on demand (FT-1): a Sheet from the Event log of a live or finished Match; only a tap reads and renders. */
export function GoalSheet({ c, eventId, scorer, onClose }: { c: Console; eventId: string; scorer: boolean; onClose: () => void }) {
  const [data, setData] = useState<PlayerData | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    void packData(c.match.tournamentId, c.match.seasonId, matchOfConsole(c), scorer, eventId).then((r) => {
      if (!live) return
      if ('code' in r) return setProblem(t(r.code === 'offline' ? messages.offline : r.code === 'unavailable' ? messages.pack_scorer_only : messages.graphic_failed))
      // The goal was deleted (or this read doesn't have it yet): say so rather than load forever.
      const goal = r.players.find((x) => x.eventId === eventId)
      setProblem(goal ? null : t(messages.goal_gone))
      setData(goal ?? null)
    })
    return () => {
      live = false
    }
    // The goal is read once per open or retry; the console moving on underneath must not remake it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventId, scorer, attempt])
  return (
    <Sheet open title={t('Goal Graphic')} onClose={onClose}>
      {({ close }) => (
        <>
          {data ? <PlayerCard data={data} onRetry={() => (setData(null), setAttempt((n) => n + 1))} />
            : problem ? (
              <>
                <Problem text={problem} />
                {problem !== t(messages.pack_scorer_only) && <SecondaryButton label={t('Try making the Graphic again')} onClick={() => (setProblem(null), setAttempt((n) => n + 1))} />}
              </>
            ) : <div aria-busy="true"><p className="ui-visually-hidden">{t('Loading')}</p><div className="skeleton-card" /></div>}
          <SecondaryButton label={t('Close the goal Graphic')} onClick={close} />
        </>
      )}
    </Sheet>
  )
}
