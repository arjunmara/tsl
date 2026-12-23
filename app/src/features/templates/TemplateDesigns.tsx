import { useEffect, useId, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { forgetRefused, send } from '../../domain/commands'
import { formatDate, inZone } from '../../domain/format'
import { messageFor } from '../../domain/messages'
import { amPlatformAdmin, KEY_RULE, storedDesigns, templateRequests, validKey, type StoredDesign, type TemplateRequest } from '../../domain/templateDesign'
import { backIcon, IconButton, PrimaryButton, SecondaryButton } from '../../ui/Button'
import { ConfirmSheet } from '../../ui/ConfirmSheet'
import { Unavailable } from '../setup/Setup'
import './templates.css'

export function useOnline() {
  const [on, setOn] = useState(navigator.onLine)
  useEffect(() => {
    const up = () => setOn(true)
    const down = () => setOn(false)
    window.addEventListener('online', up)
    window.addEventListener('offline', down)
    return () => (window.removeEventListener('online', up), window.removeEventListener('offline', down))
  }, [])
  return on
}

const day = (ts: string) => formatDate(inZone(ts).date)

/** The custom Template requests: the brief, its state in words, and a design picker with one confirmed delivery. */
function Requests({ designs }: { designs: StoredDesign[] }) {
  const online = useOnline()
  const [rows, setRows] = useState<TemplateRequest[] | 'offline' | null>(null)
  const [pick, setPick] = useState<Record<string, string>>({})
  const [asking, setAsking] = useState<{ r: TemplateRequest; d: StoredDesign } | null>(null)
  const [outcome, setOutcome] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let live = true
    void templateRequests().then((x) => live && setRows(x))
    return () => {
      live = false
    }
  }, [])

  async function deliver(r: TemplateRequest, d: StoredDesign) {
    setBusy(true)
    const res = await send('deliver_template_design', { tournament_id: r.tournamentId, key: d.key }, { scope: 'global' })
    if (!res.ok && res.commandId) void forgetRefused(res.commandId)
    setOutcome((o) => ({ ...o, [r.tournamentId]: res.ok ? `Delivered ${d.name} to ${r.tournamentName}.`
      : res.code === 'queued' ? 'Waiting for a signal: the delivery goes out when it returns.' : messageFor(res.code) }))
    // A failed re-read keeps the list as it was (the delivery itself went through).
    if (res.ok) { const next = await templateRequests(); if (next !== 'offline') setRows(next) }
    setBusy(false)
  }

  return (
    <section className="card" aria-label="Requests">
      <h2 className="body-strong">Requests</h2>
      {rows === null ? <p role="status" className="body">Loading the requests.</p>
        : rows === 'offline' ? <p role="alert" className="body">The requests couldn't be loaded. Reload the page.</p>
        : rows.length === 0 ? <p className="body">No custom Template requests yet.</p> : (
          <ul className="td-list">
            {rows.map((r) => {
              const chosen = designs.find((d) => d.key === (pick[r.tournamentId] ?? ''))
              const id = `pick-${r.tournamentId}`
              return (
                <li key={r.tournamentId} className="td-field">
                  <span className="body-strong">{r.tournamentName}</span>
                  <p className="body">{r.brief}</p>
                  <p className="meta">{r.delivered && r.templateKey && r.deliveredAt ? `Delivered ${r.templateKey} on ${day(r.deliveredAt)}` : `Waiting since ${day(r.requestedAt)}`}</p>
                  {designs.length === 0 && <p className="meta">Save a design below, then deliver it here.</p>}
                  {designs.length > 0 && (
                    <>
                      <label htmlFor={id} className="body-strong">Design for {r.tournamentName}</label>
                      <select id={id} className="ui-input" value={pick[r.tournamentId] ?? ''} onChange={(e) => (setPick((p) => ({ ...p, [r.tournamentId]: e.target.value })), setOutcome((o) => ({ ...o, [r.tournamentId]: '' })))}>
                        <option value="">Choose a design</option>
                        {designs.map((d) => <option key={d.key} value={d.key}>{d.name}</option>)}
                      </select>
                      {chosen && online && !busy ? <PrimaryButton label={`Deliver ${chosen.name} to ${r.tournamentName}`} onClick={() => setAsking({ r, d: chosen })} />
                        : <PrimaryButton label={chosen ? `Deliver ${chosen.name} to ${r.tournamentName}` : `Deliver a design to ${r.tournamentName}`} disabled
                          disabledReason={!online ? 'Delivering needs a signal.' : busy ? 'Delivering now.' : 'Choose a design first.'} />}
                    </>
                  )}
                  {outcome[r.tournamentId] && <p role="status" className="body">{outcome[r.tournamentId]}</p>}
                </li>
              )
            })}
          </ul>
        )}
      <ConfirmSheet open={asking !== null} title={asking ? `Deliver ${asking.d.name} to ${asking.r.tournamentName}` : ''}
        before={asking ? (asking.r.templateKey ? `Delivered ${asking.r.templateKey}` : 'Waiting for a design') : ''} after={asking ? asking.d.name : ''}
        note={asking ? `${asking.r.tournamentName} will see ${asking.d.name} as its sixth Template. This is logged.` : undefined}
        actionLabel={asking ? `Deliver ${asking.d.name}` : ''} onConfirm={() => { if (asking && !busy) { const a = asking; setAsking(null); void deliver(a.r, a.d) } }} onClose={() => setAsking(null)} />
    </section>
  )
}

/** Every stored design when the signed-in user is a platform admin; 'unavailable' for anyone else or when it couldn't be read; null while loading. */
export function useDesigns(): StoredDesign[] | 'unavailable' | null {
  const [state, setState] = useState<StoredDesign[] | 'unavailable' | null>(null)
  useEffect(() => {
    let live = true
    void (async () => {
      const admin = await amPlatformAdmin()
      if (!live) return
      if (admin !== true) return setState('unavailable')
      const all = await storedDesigns()
      if (live) setState(all === 'offline' ? 'unavailable' : all)
    })()
    return () => {
      live = false
    }
  }, [])
  return state
}

/** /admin/templates: the founder's list of Template designs. Not linked from any screen; anyone who isn't a platform admin sees Unavailable. */
export function TemplateDesigns() {
  const navigate = useNavigate()
  const designs = useDesigns()
  const notice = (useLocation().state as { notice?: string } | null)?.notice
  const [name, setName] = useState('')
  const [key, setKey] = useState('')
  const [tried, setTried] = useState(false)
  const nameId = useId()
  const keyId = useId()
  if (designs === null) return <main className="screen"><p role="status" className="body">Loading the designs.</p></main>
  if (designs === 'unavailable') return <Unavailable />

  const nameProblem = name.trim() === '' ? 'Give the design a name.' : name.trim().length > 60 ? 'Use 60 characters or fewer.' : null
  const keyProblem = !validKey(key) ? KEY_RULE : designs.some((d) => d.key === key) ? 'That key is already used. Choose another key.' : null
  function create() {
    setTried(true)
    if (nameProblem || keyProblem) return
    navigate(`/admin/templates/${key}`, { state: { name: name.trim() } })
  }

  return (
    <main className="home">
      <header className="home-bar">
        <IconButton label="Back to My tournaments" onClick={() => navigate('/')}>{backIcon}</IconButton>
        <h1 className="title home-title">Template designs</h1>
      </header>
      {notice && <p role="status" className="body">{notice}</p>}
      <Requests designs={designs} />
      <section className="card" aria-label="Designs">
        <h2 className="body-strong">Designs</h2>
        {designs.length === 0 ? <p className="body">No designs yet.</p> : (
          <ul className="td-list">
            {designs.map((d) => (
              <li key={d.key} className="td-row">
                <span className="body-strong">{d.name} <span className="meta">{d.key}</span>
                  {d.unreadable && <span className="meta"> This design can't be read. Open it to start again from the default layout.</span>}</span>
                <SecondaryButton label={`Edit ${d.name}`} onClick={() => navigate(`/admin/templates/${d.key}`)} />
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="card" aria-label="Create a design">
        <h2 className="body-strong">New design</h2>
        <div className="ui-field">
          <label htmlFor={nameId} className="body-strong">Design name</label>
          <input id={nameId} className="ui-input" value={name} autoComplete="off" aria-required="true" aria-invalid={tried && nameProblem ? true : undefined}
            onChange={(e) => setName(e.target.value)} />
          {tried && nameProblem && <p role="alert" className="meta ui-error">{nameProblem}</p>}
        </div>
        <div className="ui-field">
          <label htmlFor={keyId} className="body-strong">Design key</label>
          <input id={keyId} className="ui-input" value={key} autoComplete="off" autoCapitalize="none" spellCheck={false} aria-required="true"
            aria-invalid={tried && keyProblem ? true : undefined} onChange={(e) => setKey(e.target.value)} />
          {tried && keyProblem && <p role="alert" className="meta ui-error">{keyProblem}</p>}
        </div>
        <p className="meta">The key is what a Tournament's delivered Template is named. It can't change later.</p>
        <PrimaryButton label="Create new design" onClick={create} />
      </section>
    </main>
  )
}
