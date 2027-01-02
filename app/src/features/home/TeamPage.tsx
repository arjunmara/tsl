import { useEffect, useId, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { forgetRefused, queuedFor, send, useOutbox } from '../../domain/commands'
import { serverNow } from '../../domain/clock'
import { formatDay, inZone } from '../../domain/format'
import { candidateLine, lastOpenDay, overlayForm, registrationClosed, reopened, sameQuestions, signSignature, teamForm, type RegistrationForm, type SameQuestion } from '../../domain/registration'
import { messageFor, messages } from '../../domain/messages'
import { newLink } from '../../domain/teamCode'
import { formStatus, linkToken, registrationUrl, rememberLink, type Team } from '../../domain/teams'
import { seasonProgress } from '../../domain/teamProgress'
import { ConfirmSheet } from '../../ui/ConfirmSheet'
import { backIcon, DestructiveButton, IconButton, PrimaryButton, SecondaryButton } from '../../ui/Button'
import { TeamMark } from '../../ui/TeamMark'
import { teamLogoUrl } from '../../domain/teamLogo'
import { StatusPill } from '../../ui/StatusPill'
import { blocked } from '../auth/form'
import { Problem } from '../auth/Screen'
import { useOnline } from '../app/online'
import { ClosedTeam, TeamEditor } from '../register/Register'
import { SquadSlot } from '../register/Squad'
import { UUID } from '../setup/Setup'
import { RemoveTeam } from './RemoveTeam'
import { seasonQs, type Head } from './Home'
import { shareLink, teamStatusText, useTeams } from './Teams'

/**
 * /t/:tournamentId/teams/:teamId, inside the Tournament home's Teams tab: one Team, its Registration link (share,
 * reissue, revoke) and the Team manager's form sections, which an Organiser fills from a paper sheet (Story 2.6).
 */
export function TeamPage({ tournamentId, teamId, h }: { tournamentId: string; teamId: string; h: Head }) {
  if (!UUID.test(teamId)) return <Problem text={messages.team_missing} />
  return <OneTeam key={teamId} tournamentId={tournamentId} teamId={teamId} h={h} />
}

// A Team whose status changed opens its Players afresh, so the page waits while something is being typed or a sheet is open.
const idle = () => !document.activeElement?.matches('input, textarea, select') && !document.querySelector('dialog[open]')

function OneTeam({ tournamentId, teamId, h }: { tournamentId: string; teamId: string; h: Head }) {
  const navigate = useNavigate()
  const { teams, reload, retry } = useTeams(tournamentId, h.season.id, idle)
  const [notice, setNotice] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const team = Array.isArray(teams) ? teams.find((t) => t.id === teamId) : undefined
  const canReissue = h.season.status === 'setup' || h.season.status === 'registration'
  const back = () => navigate(`/t/${tournamentId}${seasonQs(h)}`, { state: { tab: 'teams' } })


  async function run(name: string, args: Record<string, unknown>, onRefused?: () => void) {
    setProblem(null)
    setNotice('')
    setBusy(true)
    const r = await send(name, { season_id: h.season.id, ...args }, { scope: tournamentId })
    setBusy(false)
    if (!r.ok && r.code !== 'queued') {
      if (r.commandId) void forgetRefused(r.commandId)
      onRefused?.()
      setProblem(messageFor(r.code))
      return null
    }
    reload()
    return r
  }

  async function reissue(t: Team) {
    if (busy) return
    const linkId = crypto.randomUUID()
    const { token, hash } = await newLink()
    rememberLink(linkId, token)
    const r = await run('reissue_registration_link', { team_id: t.id, link_id: linkId, token_hash: hash }, () => rememberLink(linkId, null))
    if (!r) return
    setNotice(r.code === 'queued' ? `${messages.offline} The new link works once it's sent; share it now or later.`
      : t.linkId ? 'New link made. The old link no longer works.' : 'New link made. Share it with the Team manager.')
  }

  async function revoke(t: Team) {
    if (!t.linkId || busy) return
    const r = await run('revoke_registration_link', { link_id: t.linkId })
    if (!r) return
    // Forgotten only once the server has it: a queued revoke refused later leaves the link working and shareable here.
    if (r.ok) rememberLink(t.linkId, null)
    setNotice(r.code === 'queued' ? `${messages.offline} The link stops working once this is sent.` : `The link for ${t.name} no longer works.`)
  }

  const token = team ? linkToken(team.linkId) : null
  const linkCard = useRef<HTMLElement>(null)
  /** The bare link, to forward by hand. A phone without it goes to the card that says why and makes a new one. */
  async function copyLink(t: Team) {
    if (!token) return linkCard.current?.scrollIntoView({ block: 'center' })
    try {
      await navigator.clipboard.writeText(registrationUrl(token))
      setNotice(`Link for ${t.name} copied. Paste it in a message.`)
    } catch {
      setNotice(`The link couldn't be copied. Select it in the Registration link card and copy it.`)
    }
  }
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  return (
    <div className="team-pane">
      <header className="team-bar">
        <IconButton label="Back to Teams" onClick={back}>{backIcon}</IconButton>
        <h2 className="title">{team?.name ?? 'Team'}</h2>
      </header>
      <div className="team-page">
        <p role="status" className="body">{notice}</p>
        <Problem text={problem} />
        {!Array.isArray(teams) ? (
          teams ? (
            <>
              <Problem text={teams === 'offline' ? messages.offline : messages.teams_unknown} />
              <SecondaryButton label="Try loading again" onClick={retry} />
            </>
          ) : <p className="body" aria-busy="true">Loading the Team…</p>
        ) : !team ? <Problem text={messages.team_missing} /> : (
          <>
            <p className="team-name">
              <TeamMark src={teamLogoUrl(team.logoPath)} colour={team.kitColour} />
              <span className="body">Team code {team.code}</span>
              <StatusPill state={team.status === 'approved' && !team.squad ? 'done' : 'pending'} label={teamStatusText(team)} />
            </p>
            {h.season.status !== 'finished' && <SecondaryButton label={token ? "Copy this Team's link" : "Show this Team's link"} onClick={() => void copyLink(team)} />}
            {/* On a laptop the Squad's progress and Players render here, above the link and review cards (FT-11, design 4). */}
            <div ref={setSlot} className="squad-top" />
            <section ref={linkCard} className="card">
              <h2 className="body-strong">Registration link</h2>
              {token ? (
                <>
                  <label className="meta" htmlFor="team-link">Registration link for {team.name}</label>
                  <input id="team-link" className="ui-input" readOnly value={registrationUrl(token)} onFocus={(e) => e.currentTarget.select()} />
                  <SecondaryButton label="Share link" onClick={() => void shareLink(team, token, h).then(setNotice)} />
                </>
              ) : team.linkId ? (
                <p className="body">This phone doesn't have this Team's link. It stays on the phone that made it. Make a new link to share it from here; the old link then stops working.</p>
              ) : <p className="body">This Team has no working link.</p>}
              {canReissue && (team.linkId ? (
                <DestructiveButton label={token ? 'Reissue link' : 'Make a new link'} sheetTitle={`Make a new link for ${team.name}?`}
                  before="The current link lets the Team manager register" after="The current link stops working and the new link replaces it"
                  actionLabel="Make a new link" onConfirm={() => void reissue(team)} />
              ) : <PrimaryButton label="Make a new link" onClick={() => void reissue(team)} />)}
              {team.linkId && (
                <DestructiveButton label="Revoke link" sheetTitle={`Revoke the link for ${team.name}?`} before="The link lets the Team manager register"
                  after="The link stops working. You can make a new link later" actionLabel="Revoke link" onConfirm={() => void revoke(team)} />
              )}
              {!canReissue && <p className="meta">New links can't be made once the Season has started.</p>}
            </section>
            {(canReissue || h.season.status === 'started') && <Review team={team} tournamentId={tournamentId} seasonId={h.season.id} started={h.season.status === 'started'} done={reload}
              rearrange={() => navigate(`/t/${tournamentId}${seasonQs(h)}`, { state: { tab: 'matches' } })} deleted={back} />}
            <SquadSlot.Provider value={slot}>
              {/* By the server's status: a review still being sent must not close the form (or the document check) it was sent from. */}
              <TeamSheet key={`${team.saved ?? team.status}${team.squad ?? ''}`} tournamentId={tournamentId} seasonId={h.season.id} teamId={team.id} />
            </SquadSlot.Provider>
          </>
        )}
      </div>
    </div>
  )
}

/** The Team's form as its manager sees it, read through the Organiser's membership; as text once the Season has started. */
function TeamSheet({ tournamentId, seasonId, teamId }: { tournamentId: string; seasonId: string; teamId: string }) {
  const [form, setForm] = useState<RegistrationForm | 'missing' | 'offline' | 'unknown' | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    void load(seasonId, teamId).then((f) => live && setForm(f))
    return () => {
      live = false
    }
  }, [seasonId, teamId, attempt])
  if (form === null) return <p className="body" aria-busy="true">Loading the Players and Staff…</p>
  if (typeof form === 'string') {
    return (
      <>
        <Problem text={form === 'offline' ? messages.offline : form === 'missing' ? messages.team_missing : messages.team_form_unknown} />
        <SecondaryButton label="Try loading the Team again" onClick={() => (setForm(null), setAttempt((n) => n + 1))} />
      </>
    )
  }
  // After start an Organiser still fixes the Squad, each change confirmed first (Story 3.6); a withdrawn Team stays text.
  return (form.seasonStatus === 'setup' || form.seasonStatus === 'registration' || form.seasonStatus === 'started') && form.team.status !== 'withdrawn' ? (
    <>
      <SignedTerms form={form} />
      {form.seasonStatus !== 'started' && <Reopen form={form} tournamentId={tournamentId} done={() => setAttempt((n) => n + 1)} />}
      <Editor key={attempt} initial={form} load={async () => { const f = await load(seasonId, teamId); return typeof f === 'string' ? null : f }} />
    </>
  ) : <><SignedTerms form={form} /><ClosedTeam form={form} /></>
}

/** The Team's latest signed agreement to the rules (FT-10): who, when (BS and AD), the signature and the rules they signed. */
function SignedTerms({ form }: { form: RegistrationForm }) {
  const a = form.acceptance
  const [url, setUrl] = useState<string | null>(null)
  const path = a?.signaturePath
  useEffect(() => {
    let live = true
    if (path) void signSignature(path).then((u) => live && setUrl(u))
    return () => {
      live = false
    }
  }, [path])
  return (
    <section className="card">
      <h2 className="body-strong">Signed terms</h2>
      {a ? (
        <>
          <p className="body">Signed by {a.signerName} · {formatDay(inZone(a.signedAt).date)}</p>
          {a.terms !== form.rules.terms && <p className="meta">The rules have changed since. This Team signs again before it can be sent.</p>}
          {url && <img src={url} width={300} height={120} alt={`Signature of ${a.signerName}`} />}
          <details>
            <summary className="body">Show the rules they signed</summary>
            <div className="body terms-text" tabIndex={0} role="region" aria-label="Rules they signed">{a.terms}</div>
          </details>
        </>
      ) : <p className="body">No signed terms: keep the paper copy.</p>}
    </section>
  )
}

/**
 * Once the deadline has passed (Story 2.9): whether the Team manager's link is closed or reopened, and "Reopen link" with a
 * reason and a new closing date (reopen_registration_link). Organisers edit until the Season starts either way.
 */
function Reopen({ form, tournamentId, done }: { form: RegistrationForm; tournamentId: string; done: () => void }) {
  const today = inZone(serverNow()).date
  const [writing, setWriting] = useState(false)
  const [reason, setReason] = useState('')
  const [until, setUntil] = useState(today)
  const [errors, setErrors] = useState<{ reason?: string; until?: string }>({})
  const [problem, setProblem] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const id = useId()
  const t = form.team
  if (!form.deadline || today <= form.deadline || t.status === 'approved') return null
  const day = formatDay(lastOpenDay(form)!)

  async function reopen() {
    const n = reason.trim()
    const e = { ...(!n || n.length > 200 ? { reason: messages.reason_invalid } : {}), ...(!until || until < today ? { until: messages.reopen_date_invalid } : {}) }
    setErrors(e)
    if (Object.keys(e).length || busy) return
    setProblem(null)
    setBusy(true)
    const r = await send('reopen_registration_link', { team_id: t.id, reason: n, until }, { scope: tournamentId })
    setBusy(false)
    if (!r.ok && r.code !== 'queued') {
      if (r.commandId) void forgetRefused(r.commandId)
      return setProblem(messageFor(r.code))
    }
    setWriting(false)
    setReason('')
    setNotice(r.code === 'queued' ? `${messages.offline} The link reopens once this is sent.` : `${t.name}'s link is open until ${formatDay(until)}.`)
    done()
  }

  const field = (key: 'reason' | 'until') => ({
    id: `${id}-${key}`, className: key === 'reason' ? 'ui-input ui-textarea' : 'ui-input', 'aria-invalid': errors[key] ? true : undefined,
    'aria-describedby': errors[key] ? `${id}-${key}-error` : undefined,
  })
  const error = (key: 'reason' | 'until') => errors[key] && <p id={`${id}-${key}-error`} className="meta ui-error">{errors[key]}</p>
  return (
    <section className="card">
      <h2 className="body-strong">Registration deadline</h2>
      <p className="body">{registrationClosed(form) ? `The link closed on ${day}. The Team manager can only read it.`
        : reopened(form) ? `Reopened until ${day}: ${t.reopenReason}` : `Open until ${day}.`}</p>
      <p role="status" className="body">{notice}</p>
      <Problem text={problem} />
      {writing ? (
        <>
          <div className="ui-field">
            <label className="body-strong" htmlFor={`${id}-reason`}>Reason for reopening</label>
            <textarea {...field('reason')} rows={3} maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
            {error('reason')}
          </div>
          <div className="ui-field">
            <label className="body-strong" htmlFor={`${id}-until`}>New closing date</label>
            <input {...field('until')} type="date" min={today} value={until} onChange={(e) => setUntil(e.target.value)} />
            {until && <p className="meta">Open through {formatDay(until)}</p>}
            {error('until')}
          </div>
          <PrimaryButton label="Reopen this Team's link" onClick={() => void reopen()} />
          <SecondaryButton label="Cancel reopening" onClick={() => (setWriting(false), setErrors({}))} />
        </>
      ) : <SecondaryButton label="Reopen link" onClick={() => setWriting(true)} />}
    </section>
  )
}

async function load(seasonId: string, teamId: string) {
  const r = await teamForm(seasonId, teamId)
  return 'form' in r ? overlayForm(r.form, await queuedFor(teamId)) : r.code
}

function Editor({ initial, load }: { initial: RegistrationForm; load: () => Promise<RegistrationForm | null> }) {
  const [form, setForm] = useState(initial)
  return <TeamEditor form={form} setForm={setForm} load={load} />
}

/**
 * Approve, return with a note, or withdraw the Team (Story 2.8). Status is the server's (approve_team, return_team,
 * withdraw_team); the Team list lays pending reviews over it. A refusal is said here in words and dropped.
 */
function Review({ team, tournamentId, seasonId, started, done, rearrange, deleted }: { team: Team; tournamentId: string; seasonId: string; started: boolean; done: () => void; rearrange: () => void; deleted: () => void }) {
  const [writing, setWriting] = useState(false)
  const [note, setNote] = useState('')
  const [noteError, setNoteError] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const noteId = useId()
  const s = formStatus(team.status, team.squad)
  const confirmed = team.status === 'approved' && !!team.squad
  // Same-person questions the manager raised (Story 6.3): each is answered before the Team can be approved. Answered ones stay hidden even while queued.
  const [questions, setQuestions] = useState<SameQuestion[] | 'unread' | null>(null)
  const [answered, setAnswered] = useState<string[]>([])
  useEffect(() => {
    let live = true
    void sameQuestions(team.id).then((q) => live && setQuestions(q ?? 'unread'))
    return () => {
      live = false
    }
  }, [team.id, s])
  // How many of its documents are added and checked, read again when a check is sent from the form below; 'unread' offline or refused.
  const [read, setRead] = useState<{ players: number; added: number; checked: number } | 'unread' | null>(null)
  const [asking, setAsking] = useState(false)
  const sent = useOutbox().entries.length
  const online = useOnline()
  const docs = online ? read : 'unread'
  useEffect(() => {
    if (s !== 'submitted' || started || !online) return
    let live = true
    // A read that hangs must not hold the approval back.
    const late = setTimeout(() => setRead((r) => r ?? 'unread'), 5000)
    void seasonProgress(seasonId).then((p) => {
      const players = p?.teams[team.id]?.players
      if (live) setRead(players ? { players: players.length, added: players.filter((x) => x.document).length, checked: players.filter((x) => x.document && !x.toCheck).length } : 'unread')
    })
    return () => {
      live = false
      clearTimeout(late)
    }
  }, [seasonId, team.id, s, started, sent, online])
  const counted = docs && docs !== 'unread' ? docs : null
  const unchecked = counted ? counted.players - counted.checked : 0
  const approve = () => void review('approve_team', {}, `${team.name} is approved`)
  const open = Array.isArray(questions) ? questions.filter((q) => !answered.includes(q.playerId)) : []

  async function review(name: string, args: Record<string, unknown>, said: string) {
    if (busy) return false
    setProblem(null)
    setNotice('')
    setBusy(true)
    const r = await send(name, { team_id: team.id, ...args }, { scope: tournamentId })
    setBusy(false)
    if (!r.ok && r.code !== 'queued') {
      if (r.commandId) void forgetRefused(r.commandId)
      setProblem(r.code === 'lineup_violation' && r.message ? `Can't approve: ${r.message}` : messageFor(r.code))
    } else {
      setWriting(false)
      setNote('')
      setNotice(r.code === 'queued' ? `${messages.offline} ${said} once it's sent.` : said)
    }
    done()
    return r.ok || r.code === 'queued'
  }

  async function answer(q: SameQuestion, same: boolean) {
    const sent = await review('answer_same_person', { player_id: q.playerId, same, expected_version: q.version },
      same ? `${q.name} is now counted as the same person as before` : `${q.name} stays a separate Player`)
    if (sent) setAnswered((a) => [...a, q.playerId])
  }

  function sendNote() {
    const n = note.trim()
    if (!n || n.length > 500) return setNoteError(messages.note_invalid)
    setNoteError(null)
    void review('return_team', { note: n }, `${team.name} is returned. The Team manager sees your note on their link`)
  }

  return (
    <section className="card">
      <h2 className="body-strong">Review</h2>
      <p className="body">{s === 'withdrawn' ? 'This Team is withdrawn. It stays out of the Draw and its link can only be read.'
        : started ? 'The tournament has started. A Team that drops out can still be withdrawn.'
        : confirmed ? (s === 'submitted' ? 'In the Draw. The Team manager sent the Squad for review.'
          : 'In the Draw, and its Squad is still to come. Its manager can register until the tournament starts; after that only you can add Players. If the Team never comes, withdraw it: its opponent gets a walkover.')
        : s === 'approved' ? 'Approved: this Team can be placed in the Draw. Its manager can no longer change it.'
          : s === 'submitted' ? 'The Team manager sent this Team for review.'
            : s === 'returned' ? 'Returned to the Team manager. They can change it and send it again.'
              : 'The Team manager hasn\'t sent this Team for review yet.'}</p>
      <p role="status" className="body">{notice}</p>
      <Problem text={problem} />
      {started && s === 'withdrawn' && <SecondaryButton label="Rearrange the remaining Matches" onClick={rearrange} />}
      {!started && open.map((q) => (
        <div key={q.playerId} role="group" aria-label={`Same person question for ${q.name}`}>
          <p className="body">{q.candidate ? candidateLine(q.candidate) : `Same person as an earlier ${q.name}?`}</p>
          <PrimaryButton label="Confirm same person" onClick={() => void answer(q, true)} {...blocked(busy && 'Saving your answer…')} />
          <SecondaryButton label="Not the same person" onClick={() => void answer(q, false)} />
        </div>
      ))}
      {!started && questions === 'unread' && <p className="meta">Pending same-person questions will be checked when this is sent.</p>}
      {!started && s === 'submitted' && (
        <>
          {counted && counted.players > 0 && <p className="body">Documents: {counted.added} of {counted.players} added, {counted.checked} of {counted.players} checked.</p>}
          {docs === 'unread' && <p className="meta">The documents can't be counted now. Check them before you approve.</p>}
          <PrimaryButton label="Approve team" onClick={() => (unchecked > 0 ? setAsking(true) : approve())}
            {...blocked(open.length > 0 ? 'Answer each same-person question first.' : !docs && 'Counting the documents…')} />
          <ConfirmSheet open={asking} title={`Approve ${team.name} with ${unchecked} ${unchecked === 1 ? 'document' : 'documents'} not checked?`}
            before={`${counted?.checked ?? 0} of ${counted?.players ?? 0} documents checked`} after={`${team.name} is approved`}
            note="To check them first, cancel and open each Player below." actionLabel="Approve the Team anyway" onConfirm={approve} onClose={() => setAsking(false)} />
        </>
      )}
      {!started && team.status !== 'approved' && team.status !== 'withdrawn' && (
        <>
          <SecondaryButton label="Add Team to the draw now" onClick={() => void review('confirm_team', {}, `${team.name} is in the Draw`)} />
          <p className="meta">For a Team that has agreed to play. It can register later.</p>
        </>
      )}
      {!started && (s === 'submitted' || s === 'approved') && (writing ? (
        <>
          <div className="ui-field">
            <label className="body-strong" htmlFor={noteId}>Note for the Team manager</label>
            <textarea id={noteId} className="ui-input ui-textarea" rows={4} maxLength={500} value={note} aria-invalid={noteError ? true : undefined}
              aria-describedby={noteError ? `${noteId}-error` : undefined} onChange={(e) => setNote(e.target.value)} autoFocus />
            {noteError && <p id={`${noteId}-error`} className="meta ui-error">{noteError}</p>}
          </div>
          <PrimaryButton label="Send note and return team" onClick={sendNote} />
          <SecondaryButton label="Discard the note" onClick={() => (setWriting(false), setNote(''), setNoteError(null))} />
        </>
      ) : <SecondaryButton label="Return with note" onClick={() => setWriting(true)} />)}
      <RemoveTeam team={team} tournamentId={tournamentId} seasonId={seasonId} started={started} withdrawn={(said) => (setProblem(null), setNotice(said), done())} deleted={() => (done(), deleted())} />
    </section>
  )
}
