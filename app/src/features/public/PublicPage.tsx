import { useEffect, useId, useState, type KeyboardEvent } from 'react'
import { useParams } from 'react-router'
import { formatDate, inZone } from '../../domain/format'
import { readPublicPage, type PublicPage } from '../../domain/publicPage'
import { KitDot } from '../../ui/KitDot'
import { SecondaryButton } from '../../ui/Button'
import { Problem } from '../auth/Screen'

type Match = NonNullable<PublicPage['matches']>[number]
type Team = NonNullable<PublicPage['teams']>[number]
const TABS = [['matches', 'Matches'], ['table', 'Table'], ['scorers', 'Scorers'], ['teams', 'Teams']] as const
type Tab = (typeof TABS)[number][0]

/** /f/:key: the public tournament page for fans. No sign-in; English only (fans are the widest audience; the Nepali toggle comes with the live view). */
export function PublicPagePage() {
  const { key = '' } = useParams()
  const [state, setState] = useState<Awaited<ReturnType<typeof readPublicPage>> | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [tab, setTab] = useState<Tab>('matches')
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
        {tab === 'matches' && <Matches page={page} teams={teams} />}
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

function Matches({ page, teams }: { page: PublicPage; teams: Map<string, Team> }) {
  const all = page.matches ?? []
  if (!all.length) return <p className="body">The matches are not published yet.</p>
  const events = page.events ?? []
  const card = (m: Match) => {
    const played = m.status !== 'scheduled'
    const mine = events.filter((e) => e.match_id === m.id)
    return (
      <li key={m.id} className="card">
        <p className="meta">{m.label ? `${m.round} · ${m.label}` : m.round}{m.status === 'live' && ' · Live now'}</p>
        <span className="match-sides">
          <span className="match-side">{side(teams, m.home, m.home_src)}</span>
          {played && !m.void ? <span className="match-side" aria-label="score">{m.hg ?? 0}–{m.ag ?? 0}</span> : <span className="meta" aria-label="versus"> v </span>}
          <span className="match-side">{side(teams, m.away, m.away_src)}</span>
        </span>
        {m.home_pens !== null && m.away_pens !== null && <p className="meta">Shootout {m.home_pens}–{m.away_pens}</p>}
        {m.void ? <p className="meta">Result void: {teams.get(m.void_team ?? '')?.name ?? 'A team'} withdrew</p> : m.walkover ? <p className="meta">Awarded 3–0 as a walkover</p> : mine.length > 0 && (
          <ul className="meta">
            {mine.map((e, i) => (
              <li key={i}>{e.minute}′ {e.kind === 'goal' ? `Goal${e.own_goal ? ' (own goal)' : ''}` : `${e.card === 'red' ? 'Red' : 'Yellow'} card`}{e.name && ` · ${e.name}`}{e.team && ` (${code(teams, e.team)})`}</li>
            ))}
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
                <tr key={r.team}>
                  <th scope="row">{code(teams, r.team)}{r.provisional && <abbr title="Provisional until a shootout is recorded"> *</abbr>}</th>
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
        <li key={i} className="card"><span className="body-strong">{s.name ?? 'Unknown'}</span> <span className="meta">{code(teams, s.team)} · {s.goals} {s.goals === 1 ? 'goal' : 'goals'}</span></li>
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
        <li key={x.id} className="card"><KitDot colour={x.kit} /> <span className="body-strong">{x.name}</span> <span className="meta">{x.code}{x.withdrawn && ' · withdrawn'}</span></li>
      ))}
    </ul>
  )
}
