import { useEffect, useState, type ReactNode } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { logoUrl } from '../../domain/tournaments'
import { backIcon, IconButton, SecondaryButton } from '../../ui/Button'
import { SaveStatusBar } from '../save-status/SaveStatusBar'
import { STEPS } from '../setup/Frame'
import { SECTIONS, Unavailable, UUID } from '../setup/Setup'
import { readHead, type Head } from './Home'
import { PublicPageCard } from './PublicPageCard'
import { ResetCard } from './ResetCard'

/** /t/:tournamentId/settings: every setup answer, each opening its wizard step as a Settings section. */
export function Settings() {
  const { tournamentId = '' } = useParams()
  if (!UUID.test(tournamentId)) return <><SaveStatusBar /><Unavailable /></>
  return <SettingsList key={tournamentId} tournamentId={tournamentId} />
}

function SettingsList({ tournamentId }: { tournamentId: string }) {
  const navigate = useNavigate()
  // ?season=: a past Season's settings, read-only.
  const season = useSearchParams()[0].get('season')
  const q = season ? `?season=${season}` : ''
  // Only a Tournament not on the server (or not the caller's) is refused; offline the list still opens.
  const [missing, setMissing] = useState(false)
  const [head, setHead] = useState<Head | null>(null)
  useEffect(() => {
    let live = true
    void readHead(tournamentId).then((h) => {
      if (!live) return
      setMissing(h === 'missing')
      if (typeof h === 'object') setHead(h)
    })
    return () => {
      live = false
    }
  }, [tournamentId])
  if (missing) return <><SaveStatusBar /><Unavailable /></>
  const go = (path: string, label: string, state?: { fromList: boolean }) => (
    <SecondaryButton label={label} onClick={() => navigate(`/t/${tournamentId}/settings/${path}${q}`, state && { state })} />
  )
  const card = (title: string, path: string, label: string, state?: { fromList: boolean }) => (
    <li key={path} className="card">
      <h3 className="body-strong">{title}</h3>
      {go(path, label, state)}
    </li>
  )
  const setup = SECTIONS.map(([k, step, label]) => card(STEPS[step - 1]!, k, label, { fromList: true }))
  const group = (title: string, items: ReactNode) => (
    <section aria-labelledby={`g-${title.replace(/\W/g, '')}`} className="settings-group">
      <h2 id={`g-${title.replace(/\W/g, '')}`} className="body-strong">{title}</h2>
      <ul className="cards home-list">{items}</ul>
    </section>
  )
  const logo = head?.logoPath ? logoUrl(head.logoPath) : null
  return (
    <main className="home">
      <header className="home-bar">
        <IconButton label="Back to tournament home" onClick={() => navigate(`/t/${tournamentId}`)}>{backIcon}</IconButton>
        <div className="home-title">
          {head && (logo ? <img className="home-logo" src={logo} alt="" />
            : <span className="home-logo home-initial" aria-hidden="true">{[...head.name][0]?.toUpperCase()}</span>)}
          <div>
            {head && <p className="meta">{head.name}</p>}
            <h1 className="title">Settings</h1>
          </div>
        </div>
        <SaveStatusBar />
      </header>
      {group('Season setup', setup)}
      {!season && group('Match day and stream', <>
        {card('Scorers', 'scorers', 'Manage Scorers')}
        {card('Overlay', 'overlay', 'Open the Overlay link')}
        <PublicPageCard key="public-page" tournamentId={tournamentId} name={head?.name ?? ''} />
        {card('Graphics', 'graphics', 'Choose a graphics template')}
      </>)}
      {!season && group('People and plan', <>
        {card('Co-organisers', 'co-organisers', 'Manage co-organisers')}
        {card('Seasons', 'seasons', 'Open Seasons')}
        {card('Plan', 'plan', 'Open the plan')}
        {card('Activity log', 'activity', 'Open the Activity log')}
      </>)}
      {!season && head && head.season.status !== 'finished' && group('Start over',
        <ResetCard tournamentId={tournamentId} seasonId={head.season.id} number={head.season.number} name={head.name}
          onReset={() => navigate(`/t/${tournamentId}`, { state: { tab: 'teams' } })} />)}
    </main>
  )
}
