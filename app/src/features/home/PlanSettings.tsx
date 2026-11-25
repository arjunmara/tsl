import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { messages } from '../../domain/messages'
import { overlayLink } from '../../domain/overlay'
import { backIcon, IconButton } from '../../ui/Button'
import { StatusPill } from '../../ui/StatusPill'
import { Problem } from '../auth/Screen'
import { SaveStatusBar } from '../save-status/SaveStatusBar'
import { Unavailable, UUID } from '../setup/Setup'

/** /t/:tournamentId/settings/plan: the current (latest) Season's tier and what each tier includes. */
export function PlanSettings() {
  const { tournamentId = '' } = useParams()
  if (!UUID.test(tournamentId)) return <><SaveStatusBar /><Unavailable /></>
  return <Plan key={tournamentId} tournamentId={tournamentId} />
}

function Plan({ tournamentId }: { tournamentId: string }) {
  const navigate = useNavigate()
  const [link, setLink] = useState<Awaited<ReturnType<typeof overlayLink>> | null>(null)
  useEffect(() => {
    let live = true
    void overlayLink(tournamentId).then((r) => live && setLink(r))
    return () => {
      live = false
    }
  }, [tournamentId])
  if (link === 'missing') return <><SaveStatusBar /><Unavailable /></>

  return (
    <main className="home">
      <header className="home-bar">
        <IconButton label="Back to Settings" onClick={() => navigate(`/t/${tournamentId}/settings`)}>{backIcon}</IconButton>
        <h1 className="title home-title">Plan</h1>
        <SaveStatusBar />
      </header>
      <section className="card">
        {link === null ? <p role="status" className="body">Loading the plan.</p>
          : link === 'offline' ? <Problem text={`${messages.offline} The plan needs a signal.`} />
          : <>
            <p className="body-strong">This Season is on <StatusPill state={link.paid ? 'done' : 'pending'} label={link.paid ? 'Paid' : 'Free tier'} /></p>
            <p className="body">{link.paid
              ? 'The Paid tier includes the Overlay for OBS and PRISM, and no "Made with" mark on this Season\'s Graphics.'
              : 'The Free tier includes everything except the Overlay. Graphics carry the "Made with" mark.'}</p>
            <p className="body">All 5 graphics templates are available on both tiers.</p>
          </>}
      </section>
    </main>
  )
}
