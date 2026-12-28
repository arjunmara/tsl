import { useEffect, useId, useLayoutEffect, useState, type Dispatch, type SetStateAction } from 'react'
import { forgetRefused, send } from '../../domain/commands'
import { formatDay } from '../../domain/format'
import { messageFor, messages } from '../../domain/messages'
import { documentLabel, signScan, type RegistrationForm, type SquadPlayer } from '../../domain/registration'
import { PrimaryButton, SecondaryButton } from '../../ui/Button'
import { Sheet } from '../../ui/Sheet'
import { blocked } from '../auth/form'
import { scanOptional } from '../../domain/squadProgress'
import { Problem } from '../auth/Screen'

const sent = (f: RegistrationForm) => f.team.status === 'submitted' || f.team.status === 'approved'
/** Ready to check: type, number and a scan that has arrived. Without a scan (an EMIS number, or a paper entry) only once the Team is sent. */
const waits = (f: RegistrationForm, { eligibility: e }: SquadPlayer) =>
  !!(e?.documentType && e.documentNumber && !e.verified && (e.scanPath || (sent(f) && !e.scanName)))
const REASONS = ['The photo is blurred', "It's the wrong document", 'Part of it is cut off', "The details don't match"]
/** For an EMIS number without a scan, checked by hand on the government website. */
const EMIS_REASONS = ["The EMIS number wasn't found", "The details don't match"]
/** Why a new photo is needed, for the scan that was looked at: a newer scan starts afresh. */
type Refused = Record<string, { why: string; path: string | null }>
const isRefused = (r: Refused, p: SquadPlayer) => !!r[p.id] && r[p.id]!.path === (p.eligibility?.scanPath ?? null)

/** Checks a Team's documents one after another on a laptop (FT-19): the scan beside what the form says; Y accepts, N asks for a new photo. */
export function DocumentCheck({ form, reload }: { form: RegistrationForm; reload: () => Promise<void> }) {
  const [ids, setIds] = useState<string[] | null>(null)
  // Kept here, so closing the sheet loses no reason.
  const [refused, setRefused] = useState<Refused>({})
  const waiting = form.players.filter((p) => waits(form, p))
  if (!waiting.length && !ids) return null
  const n = waiting.length
  return (
    <>
      <PrimaryButton label={n === 1 ? 'Check 1 document' : `Check ${n} documents`} onClick={() => setIds(waiting.map((p) => p.id))} />
      <Sheet open={!!ids} title={`${form.team.name}: check the documents`} closeLabel="Close the document check" onClose={() => setIds(null)}>
        {({ close }) => ids && <Desk ids={ids} form={form} reload={reload} refused={refused} setRefused={setRefused} close={close} />}
      </Sheet>
    </>
  )
}

function Desk({ ids, form, reload, refused, setRefused, close }: {
  ids: string[]; form: RegistrationForm; reload: () => Promise<void>; refused: Refused; setRefused: Dispatch<SetStateAction<Refused>>; close: () => void
}) {
  // Accepted here: offline the form itself can't say so yet.
  const [accepted, setAccepted] = useState<string[]>([])
  const [at, setAt] = useState(ids[0]!)
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [scan, setScan] = useState<{ path: string; url: string | null } | null>(null)
  const [seen, setSeen] = useState<string | null>(null)
  const [view, setView] = useState({ zoom: 1, turn: 0 })
  const [attempt, setAttempt] = useState(0)
  const all = ids.flatMap((id) => form.players.find((p) => p.id === id) ?? [])
  const open = all.filter((p) => waits(form, p) && !accepted.includes(p.id))
  const left = open.filter((p) => !isRefused(refused, p))
  const again = open.filter((p) => isRefused(refused, p))
  const player = left.find((p) => p.id === at) ?? left[0]
  const e = player?.eligibility
  const path = e?.scanPath ?? null
  const byNumber = !path && scanOptional(e?.documentType ?? null)
  // Only a Team that was sent can be returned, and none once the Season has started.
  const canRefuse = sent(form) && form.seasonStatus !== 'started'

  useEffect(() => {
    if (!path) return
    let live = true
    void signScan(path).then((url) => live && setScan({ path, url }))
    return () => {
      live = false
    }
  }, [path, attempt])
  const url = path && scan?.path === path ? scan.url : null
  // Never accepted unseen: the picture must be on screen first (a paper record has none).
  const ready = !!player && (!path || seen === path)

  /** A reason given by mistake is taken back, and the document is looked at again. */
  function lookAgain(id: string) {
    setRefused((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== id)))
    go(id)
  }
  function go(id: string) {
    setAt(id)
    setAsking(false)
    setProblem(null)
    setView({ zoom: 1, turn: 0 })
  }
  const nextOf = (id: string) => left[(left.findIndex((p) => p.id === id) + 1) % left.length]?.id ?? id
  async function accept() {
    if (!player || !ready || busy) return
    const next = nextOf(player.id)
    setProblem(null)
    setBusy(true)
    const r = await send('verify_eligibility', { team_id: form.team.id, player_id: player.id }, { scope: form.team.id, versionOf: player.eligibility!.id })
    if (r.ok || r.code === 'queued') {
      setAccepted((a) => [...a, player.id])
      go(next)
    } else {
      // A document changed meanwhile is dropped, not handed back: it has to be looked at again.
      if (r.commandId) void forgetRefused(r.commandId)
      setProblem(r.code === 'version_conflict' ? 'This document changed while you were checking it. Look at it again.' : messageFor(r.code))
    }
    await reload()
    setBusy(false)
  }
  function refuse(why: string) {
    if (!player || busy) return
    setRefused((r) => ({ ...r, [player.id]: { why, path } }))
    go(nextOf(player.id))
  }

  // A layout effect: the keys change in the same moment as the screen, so one never acts on the document shown before.
  useLayoutEffect(() => {
    const key = (ev: KeyboardEvent) => {
      if (ev.repeat || ev.ctrlKey || ev.metaKey || ev.altKey || (ev.target as HTMLElement).matches?.('input, textarea, select')) return
      const k = ev.key.toLowerCase()
      if (k === 'y' && !asking) void accept()
      else if (k === 'n' && canRefuse && player && ready && !busy) setAsking(true)
      else return
      ev.preventDefault()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })

  if (!player) return <Done form={form} again={again} refused={refused} total={all.length} lookAgain={lookAgain} close={() => (setRefused({}), close())} />
  return (
    <div className="doc-check">
      <nav aria-label="Documents to check">
        <h3 className="meta">{left.length} left</h3>
        <ul>
          {left.map((p) => (
            <li key={p.id}><button type="button" aria-current={p.id === player.id || undefined} onClick={() => go(p.id)}><b>{p.shirtNumber}</b> {p.name}</button></li>
          ))}
        </ul>
        {again.length > 0 && (
          <>
            <h3 className="meta">{again.length} to send again</h3>
            <ul>{again.map((p) => <li key={p.id}><button type="button" aria-label={`Check ${p.name} again`} onClick={() => lookAgain(p.id)}><b>{p.shirtNumber}</b> {p.name}</button></li>)}</ul>
          </>
        )}
      </nav>
      <div className="doc-scan">
        {byNumber ? <p className="body">No scan needed: look up this EMIS number on the government website and compare the details.</p>
          : !path ? <p className="body">No scan: this document was entered from paper. Compare it with the paper copy.</p>
          : url ? (
            <div className="doc-view">
              <div className="doc-page" style={{ width: `${view.zoom * 100}%` }}>
                <img key={url} src={url} alt={`${documentLabel(e!.documentType)} for ${player.name}`} style={{ transform: `rotate(${view.turn}deg)` }}
                  onLoad={() => setSeen(path)} onError={() => setScan({ path, url: null })} />
              </div>
            </div>
          ) : scan?.path === path ? (
            <>
              <Problem text={messages.scan_view_failed} />
              <SecondaryButton label="Load the document again" onClick={() => (setScan(null), setAttempt((x) => x + 1))} />
            </>
          ) : <p className="body" aria-busy="true">Opening the document…</p>}
        {url && (
          <div className="chart-send">
            <SecondaryButton label="Zoom in" onClick={() => setView((v) => ({ ...v, zoom: Math.min(4, v.zoom + 0.5) }))} />
            <SecondaryButton label="Zoom out" onClick={() => setView((v) => ({ ...v, zoom: Math.max(1, v.zoom - 0.5) }))} />
            <SecondaryButton label="Turn the document" onClick={() => setView((v) => ({ ...v, turn: v.turn + 90 }))} />
          </div>
        )}
      </div>
      <section className="doc-facts" aria-label={`What the form says about ${player.name}`}>
        <h3 className="title">Does it match?</h3>
        <dl>
          <dt className="meta">Name</dt><dd>{player.name}</dd>
          <dt className="meta">Date of birth</dt><dd>{player.dateOfBirth ? formatDay(player.dateOfBirth) : 'Not given'}</dd>
          <dt className="meta">Document</dt><dd>{documentLabel(e!.documentType)}</dd>
          <dt className="meta">Number</dt><dd>{e!.documentNumber}</dd>
        </dl>
        <Problem text={problem} />
        {asking ? (
          <div role="group" aria-label={byNumber ? 'What is wrong with this number?' : 'Why is a new photo needed?'} className="doc-why"
            onKeyDown={(ev) => {
              if (ev.key !== 'Escape') return
              ev.preventDefault()
              ev.stopPropagation()
              setAsking(false)
            }}>
            <p className="body-strong">{byNumber ? 'What is wrong with this number?' : 'Why is a new photo needed?'}</p>
            {(byNumber ? EMIS_REASONS : REASONS).map((r, i) => <button key={r} type="button" autoFocus={i === 0} className="ui-button ui-secondary" onClick={() => refuse(r)}>{r}</button>)}
            <SecondaryButton label="Go back to the document" onClick={() => setAsking(false)} />
          </div>
        ) : (
          <>
            <PrimaryButton label="It matches, show the next one" onClick={() => void accept()} {...blocked(busy ? 'Saving…' : !ready && 'Wait for the document to open.')} />
            {canRefuse && <SecondaryButton label={byNumber ? 'Ask for a corrected number' : 'Ask for a new photo'} onClick={() => !busy && setAsking(true)} />}
            <p className="meta">Press Y if it matches{canRefuse ? (byNumber ? ', N to ask for a corrected number' : ', N to ask for a new photo') : ''}.{path && ' The scan is deleted after you accept it.'}</p>
          </>
        )}
      </section>
    </div>
  )
}

/** "The photo is blurred: Sagar Thapa, Nabin Gharti." One line per reason, for the return note. */
export function refusalNote(names: Record<string, string[]>): string {
  const lines = Object.entries(names).map(([why, who]) => `${why}: ${who.join(', ')}.`)
  return `Please send these documents again. ${lines.join(' ')}`
}

function Done({ form, again, refused, total, lookAgain, close }: {
  form: RegistrationForm; again: SquadPlayer[]; refused: Refused; total: number; lookAgain: (id: string) => void; close: () => void
}) {
  const byReason: Record<string, string[]> = {}
  for (const p of again) (byReason[refused[p.id]!.why] ??= []).push(p.name)
  const [note, setNote] = useState(() => refusalNote(byReason))
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const id = useId()
  async function giveBack() {
    if (busy) return
    if (!note.trim() || note.trim().length > 500) return setProblem(messages.note_invalid)
    setProblem(null)
    setBusy(true)
    const r = await send('return_team', { team_id: form.team.id, note: note.trim() }, { scope: form.team.tournamentId })
    setBusy(false)
    if (!r.ok && r.code !== 'queued') {
      if (r.commandId) void forgetRefused(r.commandId)
      return setProblem(messageFor(r.code))
    }
    close()
  }
  return (
    <div className="doc-done">
      <p className="body-strong" role="status">{again.length ? `${total - again.length} of ${total} documents accepted.` : 'Every document here is accepted.'}</p>
      {again.length ? (
        <>
          <div className="ui-field">
            <label className="body-strong" htmlFor={id}>Note for the Team manager</label>
            <textarea id={id} className="ui-input ui-textarea" rows={5} value={note} onChange={(ev) => setNote(ev.target.value)} autoFocus />
            {note.trim().length > 500 && <p className="meta ui-error">{note.trim().length} characters. Shorten it to 500 or fewer.</p>}
          </div>
          <Problem text={problem} />
          <PrimaryButton label="Send note and return team" onClick={() => void giveBack()} {...blocked(busy && 'Returning the Team…')} />
          <SecondaryButton label={`Check ${again[0]!.name} again`} onClick={() => lookAgain(again[0]!.id)} />
        </>
      ) : <PrimaryButton label="Go back to the Team" onClick={close} />}
    </div>
  )
}
