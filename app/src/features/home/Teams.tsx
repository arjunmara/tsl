import { Fragment, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { forgetRefused, queuedFor, send, useOutbox } from '../../domain/commands'
import { formatDate } from '../../domain/format'
import { messageFor, messages } from '../../domain/messages'
import { CODE, newLink, suggestCode } from '../../domain/teamCode'
import { emailInvite, formStatus, linkToken, openRegistration, overlayTeams, registrationUrl, rememberLink, seasonTeams, type Team, type TeamStatus } from '../../domain/teams'
import { PrimaryButton, SecondaryButton } from '../../ui/Button'
import { Field } from '../../ui/Field'
import { TeamMark } from '../../ui/TeamMark'
import { teamLogoUrl } from '../../domain/teamLogo'
import { StatusPill } from '../../ui/StatusPill'
import { blocked, useForm } from '../auth/form'
import { Problem } from '../auth/Screen'
import { ApplyLinkCard } from './ApplyLinkCard'
import { seasonQs, type Head } from './Home'
import { ReturningTeams } from './ReturningTeams'
import { TeamChart, useProgress } from './TeamChart'
import { TeamImport } from './TeamImport'
import { useDesk } from '../../ui/useDesk'

export const teamStatusLabel: Record<TeamStatus, string> = { invited: 'Invited', submitted: 'Submitted', approved: 'Approved', returned: 'Returned', withdrawn: 'Withdrawn' }
/** A Team's status in words, with what one confirmed for the Draw before it registered still owes. */
export const teamStatusText = (t: Team) => (t.status !== 'approved' || !t.squad ? teamStatusLabel[t.status] : t.squad === 'sent' ? 'In the Draw, Squad to review' : 'In the Draw, Squad to come')

const POLL_MS = 10_000
const always = () => true

/**
 * The Season's Teams with this user's pending Team commands laid over; reloads as they send and when the signal returns.
 * poll (a constant function): the list also reads again every 10 s and on coming back to the screen, whenever poll() is true, so a Team
 * that registers or sends itself shows up on its own.
 */
export function useTeams(tournamentId: string, seasonId: string, poll?: () => boolean) {
  const [teams, setTeams] = useState<Team[] | 'offline' | 'unknown' | null>(null)
  const [attempt, setAttempt] = useState(0)
  const pending = useOutbox().entries.length
  useEffect(() => {
    const again = () => setAttempt((n) => n + 1)
    const shown = () => void (!document.hidden && poll?.() && again())
    window.addEventListener('online', again)
    document.addEventListener('visibilitychange', shown)
    return () => {
      window.removeEventListener('online', again)
      document.removeEventListener('visibilitychange', shown)
    }
  }, [poll])
  const loaded = useRef('')
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    // Counted from the end of a read, so a slow signal never cuts a read short.
    const later = () => {
      timer = setTimeout(() => (!document.hidden && poll?.() ? setAttempt((n) => n + 1) : later()), POLL_MS)
    }
    void (async () => {
      const r = await seasonTeams(seasonId)
      const queued = await queuedFor(tournamentId)
      if (!live) return
      if (!('code' in r)) {
        loaded.current = seasonId
        setTeams(overlayTeams(r.teams, queued, seasonId))
      } else if (!poll || loaded.current !== seasonId) setTeams(r.code) // else the list on screen stays; the next read tries again
      if (poll) later()
    })()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [tournamentId, seasonId, attempt, pending, poll])
  return { teams, reload: () => setAttempt((n) => n + 1), retry: () => (setTeams(null), setAttempt((n) => n + 1)) }
}

/** Setup a Team needs first: the photo-consent statement and all three dates (open_registration's setup_incomplete). */
export const setupMissing = (h: Head) => {
  const a = h.season.answers
  return !a.photo_consent.trim() ? 'rules' : !a.starts_on || !a.ends_on || !a.registration_deadline ? 'dates' : null
}

/**
 * Hands the Team's link and a ready message to the share sheet; without Web Share, copies both. Returns the words to
 * show (empty when shared).
 */
export async function shareLink(team: Team, token: string, h: Head): Promise<string> {
  const url = registrationUrl(token)
  const deadline = h.season.answers.registration_deadline
  const text = `Register ${team.name} for ${h.name} Season ${h.season.number}. Open this link to add your Players and Staff.` +
    (deadline ? ` Open until ${formatDate(deadline)}.` : '')
  try {
    if (navigator.share) return (await navigator.share({ title: `Register ${team.name}`, text, url }), '')
  } catch (e) {
    if ((e as Error).name === 'AbortError') return ''
  }
  try {
    await navigator.clipboard.writeText(`${text}\n${url}`)
    return `Link and message copied. Paste them in a message to ${team.name}'s manager.`
  } catch {
    return `Copy the link shown on ${team.name}'s page and send it to the Team manager.`
  }
}

/** "3 Teams · 1 approved, 2 waiting": how many there are and how many are approved (withdrawn ones aside). */
export function teamCount(teams: Team[]): string {
  const live = teams.filter((t) => t.status !== 'withdrawn')
  const ok = live.filter((t) => t.status === 'approved' && !t.squad).length
  const out = teams.length - live.length
  return `${live.length} ${live.length === 1 ? 'Team' : 'Teams'} · ${ok} approved` + (out ? ` · ${out} withdrawn` : '')
}

/** The Teams tab: setup first if it's missing, else the add form and the Team rows. */
export function Teams({ tournamentId, head: h, openId, onSeasonChange }: { tournamentId: string; head: Head; openId?: string; onSeasonChange: () => void }) {
  const navigate = useNavigate()
  const { teams, reload, retry } = useTeams(tournamentId, h.season.id, always)
  const { ref, showErrors, values } = useForm()
  const [email, setEmail] = useState('')
  const [mailto, setMailto] = useState<string | null>(null) // set when the app couldn't send the invite itself
  const [name, setName] = useState('')
  const [code, setCode] = useState<string | null>(null) // null: follows the name
  const [formKey, setFormKey] = useState(0)
  const [problem, setProblem] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  // A Team that registered itself while this list was open is named (FT-12's link); the first read names none.
  const known = useRef<Set<string> | null>(null)
  useEffect(() => {
    if (!Array.isArray(teams)) return
    const fresh = teams.filter((t) => t.contact && known.current && !known.current.has(t.id)).map((t) => t.name)
    known.current = new Set(teams.map((t) => t.id))
    if (fresh.length) setNotice(`${fresh.join(', ')} just registered.`)
  }, [teams])
  const missing = setupMissing(h)
  const list = Array.isArray(teams) ? teams : []
  // On a laptop the whole tab is the chart (FT-19); beside an open Team, on a phone, or when it can't be read, the rows.
  const wide = useDesk() && !openId
  const progress = useProgress(h.season.id, teams, wide)
  const chart = wide && list.length > 0 && progress !== 'failed'
  const suggestion = suggestCode(name, list.map((t) => t.code))
  const canAdd = h.season.status === 'setup' || h.season.status === 'registration'
  const source = h.seasons.find((x) => x.number === h.season.number - 1)
  const openTeam = (t: Team) => navigate(`/t/${tournamentId}/teams/${t.id}${seasonQs(h)}`)

  const checkCode = (v: string) => {
    const c = v.toUpperCase()
    if (!CODE.test(c)) return messages.code_invalid
    const other = list.find((t) => t.code === c)
    return other ? `${c} is already used by ${other.name}. Choose another code.` : null
  }

  /** Sends add_team (and opens registration for the first Team); the new link's token, or null when refused. */
  async function create(teamName: string, c: string): Promise<{ token: string; queued: boolean } | null> {
    setBusy(true)
    setProblem(null)
    setNotice('')
    const teamId = crypto.randomUUID()
    const linkId = crypto.randomUUID()
    const { token, hash } = await newLink()
    rememberLink(linkId, token)
    const r = await send('add_team', { season_id: h.season.id, team_id: teamId, name: teamName, code: c, link_id: linkId, token_hash: hash },
      { scope: tournamentId })
    if (!r.ok && r.code !== 'queued') {
      if (r.commandId) void forgetRefused(r.commandId)
      rememberLink(linkId, null)
      setBusy(false)
      setProblem(messageFor(r.code))
      return null
    }
    // The first Team opens registration (once: not while an open is already waiting to send).
    if (h.season.status === 'setup') {
      const o = await openRegistration(tournamentId, h.season.id)
      if (o === 'ok') onSeasonChange()
      else if (o !== 'queued') setProblem(messageFor(o))
    }
    setBusy(false)
    reload()
    return { token, queued: r.code === 'queued' }
  }

  // One form: a name, a manager's email, or both. With only an email the Team is named after it (the manager renames it in the
  // Registration form; only approved Teams are public). With an email the invite-team function emails the link from the
  // Organiser's Gmail; when it can't, a mailto link offers the phone's mail app (a link to tap: Chrome won't open a mail app
  // on its own after a slow request).
  async function add() {
    const v = values()
    if (!v || busy) return
    setMailto(null)
    const teamName = v['team-name']!
    const to = v['invite-email']!.toLowerCase()
    if (!teamName && !to) return setProblem(messages.team_name_or_email)
    const taken = list.map((t) => t.code)
    const c = (v['team-code'] || (teamName ? suggestCode(teamName, taken) : suggestCode(to.split('@')[0]!, taken) || suggestCode('TM', taken))).toUpperCase()
    if (!CODE.test(c)) return setProblem(messages.team_code_required)
    const label = teamName || to
    const made = await create(teamName || to.slice(0, 80), c)
    if (!made) return
    setName('')
    setCode(null)
    setEmail('')
    setFormKey((n) => n + 1)
    if (!to) return setNotice(made.queued ? `${messages.offline} ${label} will be added when the signal is back.` : `${label} added. Share its link below.`)
    // The function needs the Team on the server, so a queued invite goes to the mail app straight away.
    if (!made.queued) {
      setBusy(true)
      const emailed = await emailInvite(made.token, to)
      setBusy(false)
      if (emailed) return setNotice(teamName ? `${teamName} added. Invite emailed to ${to}.` : `Invite emailed to ${to}.`)
    }
    const deadline = h.season.answers.registration_deadline
    const body = `You're invited to register ${teamName || 'your team'} for ${h.name} Season ${h.season.number}. Open this link, ${teamName ? 'check' : 'set'} your team's name, add your Players and Staff, then send it.` +
      (deadline ? ` Open until ${formatDate(deadline)}.` : '') + `\n\n${registrationUrl(made.token)}`
    setMailto(`mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(`Register your team for ${h.name}`)}&body=${encodeURIComponent(body)}`)
    setNotice(made.queued ? `${messages.offline} The invite for ${to} will be added when the signal is back. Send it from your mail app.`
      : `Couldn't email ${to} from the app. Send the invite from your mail app.`)
  }

  async function share(t: Team) {
    const token = linkToken(t.linkId)
    if (!token) return openTeam(t)
    setNotice(await shareLink(t, token, h))
  }

  if (missing && h.season.status !== 'finished') {
    return (
      <>
        <p className="body">Finish setup before adding Teams: add the photo-consent statement and the Season dates.</p>
        <PrimaryButton label="Continue setup" onClick={() => navigate(h.season.setupStep < 7
          ? `/t/${tournamentId}/setup/${h.season.setupStep + 1}` : `/t/${tournamentId}/settings/${missing}`)} />
      </>
    )
  }
  return (
    <div className="teams">
      {[<Fragment key="add">
      {canAdd ? (
        <section className="card teams-add">
          <h2 className="body-strong">Add a Team</h2>
          <form key={formKey} ref={ref} noValidate onSubmit={(e) => (e.preventDefault(), void add())}>
            <Field label="Team name" name="team-name" value={name} onSave={setName}
              validate={(v) => (v.length > 80 ? messages.name_long : null)} showErrors={showErrors} autoComplete="off" />
            <Field label="Team code" name="team-code" value={code ?? suggestion} onSave={setCode} required={!!name} requiredMessage={messages.team_code_required}
              validate={checkCode} showErrors={showErrors} autoComplete="off" />
            <Field label="Team manager's email (optional)" name="invite-email" type="email" value={email} onSave={setEmail}
              validate={(v) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? null : messages.email_invalid)} showErrors={showErrors} autoComplete="off"
              emptyHint="We email them the Registration link. Leave it empty to share the link yourself." />
            <Problem text={problem} />
            {mailto && <a className="ui-button ui-secondary" href={mailto}>Email the invite from my mail app</a>}
            <PrimaryButton label={email ? 'Add team and email invite' : 'Add this Team'} onClick={() => void add()}
              {...blocked(busy && (email ? 'Adding the Team and sending the invite…' : 'Adding the Team…'))} />
          </form>
        </section>
      ) : <p className="meta">Teams can't be added once the Season has started.</p>}
      {canAdd && <ApplyLinkCard tournamentId={tournamentId} head={h} onSeasonChange={onSeasonChange} />}
      </Fragment>, <Fragment key="list">
      <p role="status" className="body">{notice}</p>
      {teams === null || (chart && !progress) ? (
        <div aria-busy="true">
          <p className="ui-visually-hidden">Loading the Teams</p>
          <div className="skeleton-row" />
          <div className="skeleton-row" />
          <div className="skeleton-row" />
        </div>
      ) : !Array.isArray(teams) ? (
        <>
          <Problem text={teams === 'offline' ? messages.offline : messages.teams_unknown} />
          <SecondaryButton label="Try loading again" onClick={retry} />
        </>
      ) : chart && progress ? (
        <TeamChart tournamentId={tournamentId} head={h} teams={teams.map((t) => ({ ...t, status: formStatus(t.status, t.squad, progress.teams[t.id]?.note) }))} progress={progress} onRemoved={(said) => (setNotice(said), reload())} onShare={h.season.status === 'finished' ? undefined : (t) => void share(t)}
          onAdd={canAdd ? () => ref.current?.querySelector('input')?.focus() : undefined} />
      ) : teams.length ? (
        <>
          <h2 className="body-strong">{teamCount(teams)}</h2>
          <ul className="cards">
            {teams.map((t) => (
              <li key={t.id} className="card team-row">
                <button type="button" className="team-open" aria-label={`Open ${t.name}`} aria-current={t.id === openId || undefined} onClick={() => openTeam(t)}>
                  <TeamMark src={teamLogoUrl(t.logoPath)} colour={t.kitColour} />
                  <span className="team-name">
                    <span className="body-strong">{t.name}</span>
                    <span className="team-meta">
                      <span className="meta">{t.code}</span>
                      <StatusPill state={t.status === 'approved' && !t.squad ? 'done' : 'pending'} label={teamStatusText(t)} />
                    </span>
                    {t.returningFrom && <span className="meta">Pre-filled from Season {h.season.number - 1}</span>}
                    {t.contact && <span className="meta">Registered itself · {t.contact}</span>}
                  </span>
                </button>
                {h.season.status !== 'finished' && <button type="button" className="ui-button ui-secondary" aria-label={`Share link for ${t.name}`} onClick={() => void share(t)}>Share link</button>}
              </li>
            ))}
          </ul>
        </>
      ) : canAdd && <p className="body">No Teams yet. Add each one {wide ? 'below' : 'above'} to send it its Registration link.</p>}
      </Fragment>].sort((a, b) => (wide ? b.key!.localeCompare(a.key!) : 0))}
      {canAdd && (
        <details className="teams-more">
          <summary className="body-strong">Other ways to add Teams</summary>
          {source && <ReturningTeams tournamentId={tournamentId} seasonId={h.season.id} seasonStatus={h.season.status} onSeasonChange={onSeasonChange} sourceId={source.id} sourceNumber={source.number} current={list} currentLoaded={Array.isArray(teams)} onSent={(n) => (setNotice(n), reload())} />}
          <TeamImport tournamentId={tournamentId} seasonId={h.season.id} seasonStatus={h.season.status} onSeasonChange={onSeasonChange} onSent={(n) => (setNotice(n), reload())} />
        </details>
      )}
    </div>
  )
}
