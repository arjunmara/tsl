import { useEffect, useId, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { amPlatformAdmin, KEY_RULE, storedDesigns, validKey, type StoredDesign } from '../../domain/templateDesign'
import { backIcon, IconButton, PrimaryButton, SecondaryButton } from '../../ui/Button'
import { Unavailable } from '../setup/Setup'
import './templates.css'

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
