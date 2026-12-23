import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { serverNow } from '../../domain/clock'
import { formatDate, inZone } from '../../domain/format'
import { emptyProgress, managerMessage, needsOf, overBy, seasonProgress, shortOf, waNumber, type SeasonProgress, type TeamProgress } from '../../domain/teamProgress'
import { teamLogoUrl } from '../../domain/teamLogo'
import { linkToken, registrationUrl, type Team } from '../../domain/teams'
import { SecondaryButton } from '../../ui/Button'
import { StatusPill } from '../../ui/StatusPill'
import { TeamMark } from '../../ui/TeamMark'
import { RemoveTeam } from './RemoveTeam'
import { seasonQs, type Head } from './Home'

/** The chart's data, read again each time the Teams list is (every 10 s while it is on screen). 'failed' only while nothing has been read yet. */
export function useProgress(seasonId: string, teams: unknown, on: boolean): SeasonProgress | 'failed' | null {
  const [got, setGot] = useState<{ seasonId: string; progress: SeasonProgress | 'failed' } | null>(null)
  useEffect(() => {
    if (!on || !Array.isArray(teams)) return
    let live = true
    void seasonProgress(seasonId).then((r) => live && setGot((old) => (r ? { seasonId, progress: r }
      : old?.seasonId === seasonId ? old : { seasonId, progress: 'failed' })))
    return () => {
      live = false
    }
  }, [seasonId, teams, on])
  return got?.seasonId === seasonId ? got.progress : null
}

const DAY = 86_400_000
const daysTo = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY)
const today = () => inZone(serverNow()).date
const unfinished = (t: Team) => t.status === 'invited' || t.status === 'returned'

function lastAdded(at: string | null): string {
  if (!at) return 'Nothing yet'
  const n = daysTo(inZone(at).date, today())
  return n <= 0 ? 'Today' : n === 1 ? 'Yesterday' : `${n} days ago`
}

/** "5 of 12 Teams are in, and 5 days are left". */
export function chartTitle(teams: Team[], deadline: string | null, now = today()): string {
  const live = teams.filter((t) => t.status !== 'withdrawn')
  const done = live.filter((t) => !unfinished(t)).length
  const left = deadline ? daysTo(now, deadline) : null
  return `${done} of ${live.length} ${live.length === 1 ? 'Team is' : 'Teams are'} in`
    + (left === null ? '' : left < 0 ? ', and registration has closed' : left === 0 ? ', and registration closes today' : left === 1 ? ', and 1 day is left' : `, and ${left} days are left`)
}

// Those that wait for the Organiser first, then the ones closest to them; approved and withdrawn Teams last.
const ORDER: Record<Team['status'], number> = { submitted: 0, returned: 1, invited: 2, approved: 3, withdrawn: 4 }

const Tick = ({ on, due }: { on: boolean; due: boolean }) => (
  <span className={on ? 'chart-tick chart-tick-on' : due ? 'chart-tick chart-tick-due' : 'chart-tick'}>
    <span aria-hidden="true">{on ? '✓' : ''}</span><span className="ui-visually-hidden">{on ? 'Yes' : due ? 'Missing' : 'None'}</span>
  </span>
)
/** One mark each: filled = there, orange outline = still needed, grey outline = room left. */
const Marks = ({ have, need, room }: { have: number; need: number; room: number }) => (
  <span className={have + need + room > 18 ? 'chart-marks chart-marks-thin' : 'chart-marks'} aria-hidden="true">
    {Array.from({ length: have + need + room }, (_, i) => <i key={i} className={i < have ? 'on' : i < have + need ? 'due' : undefined} />)}
  </span>
)

/** The Organiser's Teams chart on a laptop (FT-19): one row per Team, one mark per Player and document, so every gap is seen at once. */
export function TeamChart({ tournamentId, head: h, teams, progress, onAdd, onShare, onRemoved }: {
  tournamentId: string; head: Head; teams: Team[]; progress: SeasonProgress; onAdd?: () => void; onShare?: (t: Team) => void; /** Gets what to tell the Organiser. */ onRemoved: (said: string) => void
}) {
  const navigate = useNavigate()
  const [openId, setOpenId] = useState<string | null>(null)
  const body = useRef<HTMLTableSectionElement>(null)
  const { min, max } = progress
  const of = (t: Team) => progress.teams[t.id] ?? emptyProgress
  // Only registration has gaps to chase: afterwards an empty mark is just empty.
  const chasing = h.season.status === 'setup' || h.season.status === 'registration'
  const rows = teams.map((t) => ({ t, p: of(t), due: chasing && unfinished(t) })).sort((a, b) => ORDER[a.t.status] - ORDER[b.t.status] || Number(b.p.opened) - Number(a.p.opened))
  const open = rows.find((r) => r.t.id === openId)
  const due = rows.filter((r) => r.due)
  const deadline = h.season.answers.registration_deadline || null
  const waiting = chasing ? teams.filter((t) => t.status === 'submitted').length : 0
  const sum = (f: (p: TeamProgress) => number) => {
    const xs = due.map((r) => f(r.p)).filter((n) => n > 0)
    return { n: xs.reduce((a, b) => a + b, 0), teams: xs.length }
  }
  const total = (s: { n: number; teams: number }, one: string, many: string) => (s.n ? `${s.n} ${s.n === 1 ? one : many} in ${s.teams} ${s.teams === 1 ? 'Team' : 'Teams'}` : 'None')
  const page = (t: Team) => navigate(`/t/${tournamentId}/teams/${t.id}${seasonQs(h)}`)

  const focus = (id: string | null) => body.current?.querySelector<HTMLElement>(`[data-team="${id}"]`)?.focus()
  const close = () => (focus(openId), setOpenId(null))
  // Its own button goes away with the column, so the focus moves to the Team's name first.
  const show = (id: string) => (focus(id), setOpenId(id))
  // Up and Down go through the Teams; an open Team follows.
  function keys(e: KeyboardEvent) {
    const from = (e.target as HTMLElement).dataset.team
    if (!from || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return
    const to = rows[rows.findIndex((r) => r.t.id === from) + (e.key === 'ArrowDown' ? 1 : -1)]
    if (!to) return
    e.preventDefault()
    focus(to.t.id)
    if (openId) setOpenId(to.t.id)
  }
  function stands(t: Team, p: TeamProgress) {
    if (t.status === 'submitted') return <StatusPill state="pending" label="Waiting for you" />
    if (t.status === 'approved') return 'Approved'
    if (t.status === 'withdrawn') return 'Withdrawn'
    const needs = needsOf(p, min, max)
    const words = !p.opened ? "Hasn't opened the link" : needs.length ? needs.slice(0, 2).join(', ') + (needs.length > 2 ? `, ${needs.length - 2} more` : '') : 'Ready, not sent yet'
    return t.status === 'returned' ? `Returned: ${needs.length ? words : 'not sent again yet'}` : words
  }

  return (
    <div className={open ? 'team-chart team-chart-open' : 'team-chart'} onKeyDown={(e) => e.key === 'Escape' && openId && !(e.target as HTMLElement).closest('dialog') && close()}>
      <div className="chart-main">
        <header className="chart-head">
          <div>
            <h2 className="title">{chasing ? chartTitle(teams, deadline) : `${teams.filter((t) => t.status !== 'withdrawn').length} Teams`}</h2>
            {waiting > 0 && <p className="meta">{waiting === 1 ? '1 waits' : `${waiting} wait`} for your review.</p>}
          </div>
          {onAdd && <SecondaryButton label="Add a Team" onClick={onAdd} />}
        </header>
        <div className="chart-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Team</th><th scope="col">Logo</th><th scope="col">Contact</th>
                <th scope="col">Players{min !== null && max !== null ? `, ${min} to ${max}` : ''}</th><th scope="col">Documents, one each</th>
                <th scope="col">Staff</th><th scope="col">Rules</th>
                {!open && <><th scope="col">Where it stands</th><th scope="col" className="chart-last">Last addition</th><th scope="col"><span className="ui-visually-hidden">Action</span></th></>}
              </tr>
            </thead>
            <tbody ref={body} onKeyDown={keys}>
              {rows.map(({ t, p, due: d }) => {
                const n = p.players.length
                const docs = p.players.filter((x) => x.document).length
                const short = d ? shortOf(p, min) : 0
                return (
                  <tr key={t.id} className={`${t.id === openId ? 'chart-open' : ''} ${chasing && t.status === 'submitted' ? 'chart-yours' : ''}`}>
                    <th scope="row">
                      <button type="button" data-team={t.id} className="chart-team" aria-expanded={t.id === openId} aria-label={`Show ${t.name}`} onClick={() => setOpenId(t.id === openId ? null : t.id)}>
                        <TeamMark src={teamLogoUrl(t.logoPath)} colour={t.kitColour} /><span>{t.name}</span>
                      </button>
                    </th>
                    <td><Tick on={p.logo} due={d} /></td>
                    <td><Tick on={!!(p.phone || p.email)} due={d} /></td>
                    <td><span className="chart-count"><b>{n}</b><Marks have={n} need={short} room={max === null ? 0 : Math.max(0, max - n - short)} /></span></td>
                    <td>{n ? <span className="chart-count"><b>{docs}/{n}</b><Marks have={docs} need={d ? n - docs : 0} room={d ? 0 : n - docs} /></span> : <span className="meta">No Players yet</span>}</td>
                    <td><Tick on={p.staff > 0} due={false} /></td>
                    <td>{p.signed === null ? <span className="meta">None</span> : <Tick on={p.signed} due={d} />}</td>
                    {!open && (
                      <>
                        <td className="chart-stands">{stands(t, p)}</td>
                        <td className="meta chart-last">{lastAdded(p.lastAt)}</td>
                        <td className="chart-act">
                          {chasing && t.status === 'submitted' ? <button type="button" className="ui-button ui-primary" aria-label={`Review ${t.name}`} onClick={() => page(t)}>Review Team</button>
                            : d && <button type="button" className="ui-button ui-secondary" aria-label={`Message ${t.name}'s manager`} onClick={() => show(t.id)}>Message manager</button>}
                        </td>
                      </>
                    )}
                  </tr>
                )
              })}
            </tbody>
            {due.length > 0 && (
              <tfoot>
                <tr>
                  <th scope="row">Still missing</th>
                  <td>{due.filter((r) => !r.p.logo).length}</td>
                  <td>{due.filter((r) => !r.p.phone && !r.p.email).length}</td>
                  <td>{total(sum((p) => shortOf(p, min)), 'Player', 'Players')}</td>
                  <td>{total(sum((p) => p.players.filter((x) => !x.document).length), 'document', 'documents')}</td>
                  <td />
                  <td>{due.some((r) => r.p.signed !== null) ? due.filter((r) => r.p.signed === false).length : ''}</td>
                  {!open && <td colSpan={3} className="chart-closes">{deadline && `Registration closes ${formatDate(deadline)}`}</td>}
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>
      {open && <Beside key={open.t.id} team={open.t} p={open.p} due={open.due} min={min} max={max} deadline={deadline} close={close} page={() => page(open.t)} share={onShare && (() => onShare(open.t))}
        remove={h.season.status !== 'finished' && <RemoveTeam key={open.t.id} team={open.t} tournamentId={tournamentId} seasonId={h.season.id} started={!chasing}
          withdrawn={(said) => (close(), onRemoved(said))} deleted={() => (setOpenId(null), onRemoved(`${open.t.name} is deleted.`))} />} />}
    </div>
  )
}

/** The Team opened beside the chart: who to call, the message written from what is missing, and each Player's document. */
function Beside({ team: t, p, due, min, max, deadline, close, page, share, remove }: {
  team: Team; p: TeamProgress; due: boolean; min: number | null; max: number | null; deadline: string | null; close: () => void; page: () => void; share?: () => void
  remove: ReactNode
}) {
  const [said, setSaid] = useState('')
  const token = linkToken(t.linkId)
  const message = managerMessage(t.name, p, min, max, deadline && deadline >= today() ? formatDate(deadline) : null, token && registrationUrl(token))
  const text = encodeURIComponent(message)
  const over = overBy(p, max)
  async function copy() {
    try {
      await navigator.clipboard.writeText(message)
      setSaid('Message copied.')
    } catch {
      setSaid("Couldn't copy the message. Select it and copy it yourself.")
    }
  }
  return (
    <aside className="chart-beside" aria-label={t.name}>
      <header>
        <TeamMark src={teamLogoUrl(t.logoPath)} colour={t.kitColour} />
        <div><h2 className="title">{t.name}</h2><p className="meta">{t.code} · last addition: {lastAdded(p.lastAt).toLowerCase()}</p></div>
        <button type="button" className="ui-button ui-secondary" aria-label={`Close ${t.name}`} onClick={close}>Close</button>
      </header>
      <p className="body">{[p.phone, p.email].filter(Boolean).join(' · ') || 'No phone number or email yet.'}</p>
      {due && (
        <section className="chart-message">
          <h3 className="body-strong">Message to the Team manager</h3>
          <p className="body">{message}</p>
          <div className="chart-send">
            <a className="ui-button ui-primary" target="_blank" rel="noreferrer" href={`https://wa.me/${waNumber(p.phone) ?? ''}?text=${text}`}>Send in WhatsApp</a>
            {p.email && <a className="ui-button ui-secondary" href={`mailto:${encodeURIComponent(p.email)}?subject=${encodeURIComponent(`${t.name}: finish your registration`)}&body=${text}`}>Send by email</a>}
            <SecondaryButton label="Copy message" onClick={() => void copy()} />
            {share && <SecondaryButton label="Share link" onClick={share} />}
          </div>
          {!token && <p className="meta">This device doesn't have the Team's link, so the message can't include it.</p>}
          <p role="status" className="meta">{said}</p>
        </section>
      )}
      <h3 className="body-strong">{p.players.length} {p.players.length === 1 ? 'Player' : 'Players'}, {p.players.filter((x) => x.document).length} with documents{over ? ` · ${over} over the limit` : ''}</h3>
      <div className="chart-send">
        <button type="button" className={due ? 'ui-button ui-secondary' : 'ui-button ui-primary'} onClick={page}>{t.status === 'submitted' ? 'Review Team' : 'Open Team page'}</button>
        {!due && share && <SecondaryButton label="Share link" onClick={share} />}
      </div>
      <ul className="chart-players">
        {p.players.map((x) => <li key={x.id}><b>{x.shirt}</b><span>{x.name}</span><span className={x.document ? 'meta' : 'body-strong'}>{x.document ? 'Document added' : 'No document'}</span></li>)}
      </ul>
      {remove}
    </aside>
  )
}
