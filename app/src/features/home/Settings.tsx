import { useEffect, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { backIcon, IconButton, SecondaryButton } from '../../ui/Button'
import { SaveStatusBar } from '../save-status/SaveStatusBar'
import { STEPS } from '../setup/Frame'
import { SECTIONS, Unavailable, UUID } from '../setup/Setup'
import { readHead } from './Home'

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
  useEffect(() => {
    let live = true
    void readHead(tournamentId).then((h) => live && setMissing(h === 'missing'))
    return () => {
      live = false
    }
  }, [tournamentId])
  if (missing) return <><SaveStatusBar /><Unavailable /></>
  return (
    <main className="home">
      <header className="home-bar">
        <IconButton label="Back to tournament home" onClick={() => navigate(`/t/${tournamentId}`)}>{backIcon}</IconButton>
        <h1 className="title home-title">Settings</h1>
        <SaveStatusBar />
      </header>
      <ul className="cards home-list">
        {SECTIONS.map(([k, step, label]) => (
          <li key={k} className="card">
            <h2 className="body-strong">{STEPS[step - 1]}</h2>
            <SecondaryButton label={label} onClick={() => navigate(`/t/${tournamentId}/settings/${k}${q}`, { state: { fromList: true } })} />
          </li>
        ))}
        {!season && (
          <li className="card">
            <h2 className="body-strong">Seasons</h2>
            <SecondaryButton label="Open Seasons" onClick={() => navigate(`/t/${tournamentId}/settings/seasons`)} />
          </li>
        )}
        {!season && <>
        <li className="card">
          <h2 className="body-strong">Co-organisers</h2>
          <SecondaryButton label="Manage co-organisers" onClick={() => navigate(`/t/${tournamentId}/settings/co-organisers`)} />
        </li>
        <li className="card">
          <h2 className="body-strong">Scorers</h2>
          <SecondaryButton label="Manage Scorers" onClick={() => navigate(`/t/${tournamentId}/settings/scorers`)} />
        </li>
        <li className="card">
          <h2 className="body-strong">Graphics</h2>
          <SecondaryButton label="Choose a graphics template" onClick={() => navigate(`/t/${tournamentId}/settings/graphics`)} />
        </li>
        <li className="card">
          <h2 className="body-strong">Overlay</h2>
          <SecondaryButton label="Open the Overlay link" onClick={() => navigate(`/t/${tournamentId}/settings/overlay`)} />
        </li>
        <li className="card">
          <h2 className="body-strong">Plan</h2>
          <SecondaryButton label="Open the plan" onClick={() => navigate(`/t/${tournamentId}/settings/plan`)} />
        </li>
        <li className="card">
          <h2 className="body-strong">Activity log</h2>
          <SecondaryButton label="Open the Activity log" onClick={() => navigate(`/t/${tournamentId}/settings/activity`)} />
        </li>
        </>}
      </ul>
    </main>
  )
}
