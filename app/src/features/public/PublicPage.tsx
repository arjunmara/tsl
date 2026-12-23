import { useEffect, useId, useState, type KeyboardEvent } from 'react'
import { useParams } from 'react-router'
import { formatDate, inZone } from '../../domain/format'
import { capMs, clockText, serverNow, syncClock } from '../../domain/clock'
import { POLL, readPublicLive, readPublicPage, watchPublicLive, type LiveMatch, type PublicLive, type PublicPage } from '../../domain/publicPage'
import { TeamMark } from '../../ui/TeamMark'
import { teamLogoUrl } from '../../domain/teamLogo'
import { SecondaryButton } from '../../ui/Button'
import { Problem } from '../auth/Screen'

type Match = NonNullable<PublicPage['matches']>[number]
type Team = NonNullable<PublicPage['teams']>[number]
const TABS = [['matches', 'Matches'], ['table', 'Table'], ['scorers', 'Scorers'], ['teams', 'Teams']] as const
type Tab = (typeof TABS)[number][0]

/** /f/:key (the key or the link name): the public tournament page for fans. No sign-in; English only (fans are the widest audience; the Nepali toggle comes with the live view). */
export function PublicPagePage() {
  const { key = '' } = useParams()
  const [state, setState] = useState<Awaited<ReturnType<typeof readPublicPage>> | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [tab, setTab] = useState<Tab>('matches')
  const [live, setLive] = useState<PublicLive | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [shown, setShown] = useState(!document.hidden)
  const ids = useId()
  useEffect(() => {
    const again = () => setAttempt((n) => n + 1)
    window.addEventListener('online', again)
    return () => window.removeEventListener('online', again)
  }, [])
  useEffect(() => {
    let live = true
    void readPublicPage(key).then((r) => live && setState(r))
    return () => {
      live = false
    }
  }, [key, attempt])
  // The live state: one read with the page, then the channel only while a Match is live and the page is shown. When the last live Match ends the page is read again for its result.
  const cur = state && 'page' in state ? state.page : null
  const topic = cur?.key ?? key
  const online = !!state && 'page' in state && !state.kept
  const liveNow = live ? live.matches.length : (cur?.matches ?? []).filter((m) => m.status === 'live').length
  const isLive = liveNow > 0
  // A Match that went live between the two reads: the live state has it, the page's list still says scheduled or lacks it.
  const behind = !!cur && !!live?.matches.some((x) => (cur.matches ?? []).find((m) => m.id === x.id)?.status !== 'live')
  useEffect(() => {
    void syncClock()
    const vis = () => setShown(!document.hidden)
    document.addEventListener('visibilitychange', vis)
    return () => document.removeEventListener('visibilitychange', vis)
  }, [])
  useEffect(() => {
    if (!online) return
    let on = true
    void readPublicLive(key).then((l) => on && l && setLive(l))
    return () => {
      on = false
    }
  }, [key, online, attempt])
  useEffect(() => {
    if (!online || !shown || !isLive) return
    return watchPublicLive(topic, (l) => {
      setLive((prev) => {
        if (prev && prev.matches.length > l.matches.length) setAttempt((n) => n + 1)
        return l
      })
    })
  }, [topic, online, shown, isLive])
  // Opened before kick-off: while shown, with Matches still to play and none live, read the page again every 60 s (2 x the poll) so a Match going live is picked up.
  const waiting = !!cur && (cur.matches ?? []).some((m) => m.status === 'scheduled')
  useEffect(() => {
    if (!online || !shown || (isLive ? !behind : !waiting)) return
    const id = setInterval(() => setAttempt((n) => n + 1), POLL * 2)
    return () => clearInterval(id)
  }, [online, shown, isLive, waiting, behind])
  const keys = (e: KeyboardEvent) => {
    const i = TABS.findIndex(([k]) => k === tab)
    const next = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : null
    if (next === null) return
    const to = TABS[(next + TABS.length) % TABS.length]![0]
    setTab(to)
    document.getElementById(`${ids}-tab-${to}`)?.focus()
  }

  if (!state) return <main className="screen"><p className="body" aria-busy="true">Opening the tournament…</p></main>
  if ('code' in state) {
    return (
      <main className="screen">
        <h1 className="title">{state.code === 'off' ? 'This page is not public.' : 'No signal and nothing saved yet.'}</h1>
        {state.code === 'off'
          ? <p className="body">Ask the organiser for the current link.</p>
          : <><Problem text="This page needs a signal the first time you open it." /><SecondaryButton label="Open the tournament again" onClick={() => setAttempt((n) => n + 1)} /></>}
      </main>
    )
  }
  const { page, kept } = state
  const teams = new Map((page.teams ?? []).map((x) => [x.id, x]))
  return (
    <main className="home">
      <header className="home-bar">
        <div className="home-title">
          <div>
            <h1 className="title">{page.tournament}</h1>
            <p className="meta">{page.season ? `Season ${page.season.number}${page.season.venue ? ` · ${page.season.venue}` : ''}` : 'No Season has started yet.'}</p>
          </div>
        </div>
      </header>
      {kept && <p role="status" className="meta">No signal. Showing what was last saved on this phone.</p>}
      <div role="tablist" aria-label="Tournament" className="tab-bar" onKeyDown={keys}>
        {TABS.map(([k, label]) => (
          <button key={k} type="button" role="tab" id={`${ids}-tab-${k}`} aria-selected={tab === k} aria-controls={`${ids}-panel`}
            tabIndex={tab === k ? 0 : -1} className="tab body-strong" onClick={() => setTab(k)}>{label}</button>
        ))}
      </div>
      <section role="tabpanel" id={`${ids}-panel`} aria-labelledby={`${ids}-tab-${tab}`} tabIndex={0} className="home-panel">
        {tab === 'matches' && <Matches page={page} teams={teams} live={new Map((live?.matches ?? []).map((m) => [m.id, m]))} open={open} onOpen={setOpen} />}
        {tab === 'table' && <Table page={page} teams={teams} />}
        {tab === 'scorers' && <Scorers page={page} teams={teams} />}
        {tab === 'teams' && <Teams page={page} />}
      </section>
    </main>
  )
}

const code = (teams: Map<string, Team>, id: string | null) => (id ? teams.get(id)?.code ?? '?' : null)
const side = (teams: Map<string, Team>, id: string | null, src: string | null) => (id ? teams.get(id)?.name ?? '?' : src ?? 'To be decided')
const when = (iso: string | null) => (iso ? `${formatDate(inZone(iso).date)} · ${inZone(iso).time}` : 'Time to be set')

const eventLine = (e: NonNullable<PublicPage['events']>[number], teams: Map<string, Team>) =>
  `${e.minute}′ ${e.kind === 'goal' ? `Goal${e.own_goal ? ' (own goal)' : ''}` : `${e.card === 'red' ? 'Red' : 'Yellow'} card`}${e.name ? ` · ${e.name}` : ''}${e.team ? ` (${code(teams, e.team)})` : ''}`

/** The running time of a live Match, on the server's clock as the Overlay shows it; ticks every second while the clock runs. */
function LiveClock({ clock }: { clock: LiveMatch['clock'] }) {
  const [, tick] = useState(0)
  useEffect(() => {
    if (!clock.running) return
    const id = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(id)
  }, [clock.running])
  const since = clock.running && clock.anchor_at ? Math.max(0, serverNow().getTime() - Date.parse(clock.anchor_at)) : 0
  const ms = capMs((Number.isFinite(clock.elapsed_ms) ? clock.elapsed_ms : 0) + (Number.isFinite(since) ? since : 0), clock.limit_ms, clock.added)
  return <span data-live-clock>{clock.interval ? 'Interval' : clockText(ms, clock.limit_ms, clock.added)}</span>
}

/** A live Match's card: big score, the clock and its latest goals and cards; it opens the Match view with all of them by minute. */
function LiveCard({ m, live, teams, open, onOpen }: { m: Match; live: LiveMatch; teams: Map<string, Team>; open: boolean; onOpen: (id: string | null) => void }) {
  const names = `${side(teams, m.home, m.home_src)} ${live.hg}–${live.ag} ${side(teams, m.away, m.away_src)}`
  const list = open ? live.events : live.events.slice(-3)
  return (
    <li className="card">
      <button type="button" className="match-card" aria-expanded={open} aria-label={`${open ? 'Close' : 'Open'} the live match: ${names}`} onClick={() => onOpen(open ? null : m.id)}>
        <p className="meta">{m.label ? `${m.round} · ${m.label}` : m.round} · Live now · <LiveClock clock={live.clock} /></p>
        <span className="match-sides">
          <span className="match-side">{side(teams, m.home, m.home_src)}</span>
          <span className="match-side" aria-label="score">{live.hg}–{live.ag}</span>
          <span className="match-side">{side(teams, m.away, m.away_src)}</span>
        </span>
        {live.home_pens !== null && live.away_pens !== null && <span className="meta">Shootout {live.home_pens}–{live.away_pens}</span>}
      </button>
      {list.length > 0 && <ul className="meta" aria-label="Goals and cards">{list.map((e, i) => <li key={i}>{eventLine(e, teams)}</li>)}</ul>}
      {open && list.length === 0 && <p className="meta">No goals or cards yet.</p>}
    </li>
  )
}

function Matches({ page, teams, live, open, onOpen }: { page: PublicPage; teams: Map<string, Team>; live: Map<string, LiveMatch>; open: string | null; onOpen: (id: string | null) => void }) {
  const all = page.matches ?? []
  if (!all.length) return <p className="body">The matches are not published yet.</p>
  const events = page.events ?? []
  const card = (m: Match) => {
    const l = live.get(m.id)
    if (m.status === 'live' && l) return <LiveCard key={m.id} m={m} live={l} teams={teams} open={open === m.id} onOpen={onOpen} />
    const played = m.status !== 'scheduled'
    const mine = events.filter((e) => e.match_id === m.id)
    return (
      <li key={m.id} className={m.forfeit_to ? 'card is-withdrawn' : 'card'}>
        <p className="meta">{m.label ? `${m.round} · ${m.label}` : m.round}{m.status === 'live' && ' · Live now'}</p>
        <span className="match-sides">
          <span className="match-side">{side(teams, m.home, m.home_src)}</span>
          {played ? <span className="match-side" aria-label="score">{m.forfeit_to ? `${m.forfeit_to === m.home ? '3–0' : '0–3'} forfeit` : `${m.hg ?? 0}–${m.ag ?? 0}`}</span> : <span className="meta" aria-label="versus"> v </span>}
          <span className="match-side">{side(teams, m.away, m.away_src)}</span>
        </span>
        {m.home_pens !== null && m.away_pens !== null && <p className="meta">Shootout {m.home_pens}–{m.away_pens}</p>}
        {m.forfeit_to && <p className="meta">Played {m.hg ?? 0}–{m.ag ?? 0}</p>}
        {m.walkover ? <p className="meta">Awarded 3–0 as a walkover</p> : mine.length > 0 && (
          <ul className="meta">
            {mine.map((e, i) => <li key={i}>{eventLine(e, teams)}</li>)}
          </ul>
        )}
        <p className="meta">{when(m.kick_off)}</p>
      </li>
    )
  }
  const by = (status: (s: string) => boolean) => all.filter((m) => status(m.status))
  const list = (title: string, ms: Match[]) => ms.length > 0 && (
    <section aria-label={title}>
      <h2 className="body-strong">{title}</h2>
      <ul className="cards">{ms.map(card)}</ul>
    </section>
  )
  return (
    <>
      {list('Live now', by((s) => s === 'live'))}
      {list('Coming up', by((s) => s === 'scheduled'))}
      {list('Results', by((s) => s === 'finished').reverse())}
    </>
  )
}

const groupName = (grp: number) => (grp === 0 ? 'League table' : `Group ${String.fromCharCode(64 + grp)}`)

function Table({ page, teams }: { page: PublicPage; teams: Map<string, Team> }) {
  const rows = page.standings ?? []
  const knockout = (page.matches ?? []).filter((m) => m.stage === 'knockout')
  const rounds = [...new Set(knockout.map((m) => m.round))]
  if (!rows.length && !knockout.length) return <p className="body">The table starts when the matches are played.</p>
  return (
    <>
      {[...new Set(rows.map((r) => r.grp))].sort((a, b) => a - b).map((g) => (
        <section key={g} className="standings" aria-label={groupName(g)}>
          <table>
            <caption className="body-strong">{groupName(g)}</caption>
            <thead>
              <tr>
                <th scope="col">Team</th>
                {['P', 'W', 'D', 'L', 'GF', 'GA', 'GD', 'Pts'].map((h) => <th key={h} scope="col">{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.filter((r) => r.grp === g).map((r) => (
                <tr key={r.team} className={r.withdrawn ? 'is-withdrawn' : undefined}>
                  <th scope="row">{code(teams, r.team)}{r.withdrawn && <span className="meta"> Withdrawn</span>}{r.provisional && <abbr title="Provisional until a shootout is recorded"> *</abbr>}</th>
                  {[r.p, r.w, r.d, r.l, r.gf, r.ga, r.gd, r.pts].map((v, i) => <td key={i}>{v}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ))}
      {rounds.length > 0 && (
        <section className="bracket" aria-label="Knockout bracket">
          <h2 className="body-strong">Knockout bracket</h2>
          {rounds.map((r) => (
            <div key={r}>
              <p className="meta">{r}</p>
              <ul className="cards">
                {knockout.filter((m) => m.round === r).map((m) => (
                  <li key={m.id} className="card bracket-match">
                    {m.label && <span className="meta">{m.label}</span>}{' '}
                    <span className="match-side">{side(teams, m.home, m.home_src)}</span>
                    <span className="meta" aria-label="versus"> v </span>
                    <span className="match-side">{side(teams, m.away, m.away_src)}</span>
                    {m.status === 'finished' && <span className="meta"> · {m.hg ?? 0}–{m.ag ?? 0}</span>}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      )}
    </>
  )
}

function Scorers({ page, teams }: { page: PublicPage; teams: Map<string, Team> }) {
  const list = page.scorers ?? []
  if (!list.length) return <p className="body">No goals have been scored yet.</p>
  return (
    <ol className="cards">
      {list.map((s, i) => (
        <li key={i} className={s.withdrawn ? 'card is-withdrawn' : 'card'}><span className="body-strong">{s.name ?? 'Unknown'}</span> <span className="meta">{code(teams, s.team)}{s.withdrawn && ' · Withdrawn'} · {s.goals} {s.goals === 1 ? 'goal' : 'goals'}</span></li>
      ))}
    </ol>
  )
}

function Teams({ page }: { page: PublicPage }) {
  const list = page.teams ?? []
  if (!list.length) return <p className="body">No teams yet.</p>
  return (
    <ul className="cards">
      {list.map((x) => (
        <li key={x.id} className="card"><TeamMark src={teamLogoUrl(x.logo)} colour={x.kit} /> <span className="body-strong">{x.name}</span> <span className="meta">{x.code}{x.withdrawn && ' · withdrawn'}</span></li>
      ))}
    </ul>
  )
}
