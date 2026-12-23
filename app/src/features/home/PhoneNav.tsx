import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router'

const TABS = [['matches', 'Matches'], ['teams', 'Teams'], ['graphics', 'Graphics']] as const

/**
 * The bar at the bottom of a phone on a Tournament's pages other than its home, whose own tabs sit there instead (FT-17). Not in the
 * scoring console or the Overlay layout editor, which need the whole screen; CSS shows it on phones only.
 */
export function PhoneNav() {
  const { tournamentId = '' } = useParams()
  const { pathname } = useLocation()
  const season = useSearchParams()[0].get('season')
  const navigate = useNavigate()
  const page = pathname.split('/')[3]
  if (!page || page === 'teams' || page === 'score' || pathname.includes('/overlay/layout')) return null
  const qs = season ? `?season=${season}` : ''
  return (
    <nav className="phone-dock phone-nav" aria-label="Tournament">
      {TABS.map(([k, label]) => (
        <button key={k} type="button" className="tab body-strong" aria-label={`Open ${label}`} aria-current={page === 'm' && k === 'matches' ? 'true' : undefined}
          onClick={() => navigate(`/t/${tournamentId}${qs}`, { state: { tab: k } })}>{label}</button>
      ))}
      <button type="button" className="tab body-strong" aria-label="Open settings" aria-current={page === 'settings' ? 'true' : undefined}
        onClick={() => navigate(`/t/${tournamentId}/settings${qs}`)}>Settings</button>
    </nav>
  )
}
