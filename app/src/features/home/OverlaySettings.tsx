import { useCallback, useEffect, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { overlayUrl } from '../../domain/appUrl'
import { messages } from '../../domain/messages'
import { overlayLink } from '../../domain/overlay'
import { backIcon, IconButton, PrimaryButton, SecondaryButton } from '../../ui/Button'
import { Problem } from '../auth/Screen'
import { LockedPanel } from '../plans/LockedPanel'
import { SaveStatusBar } from '../save-status/SaveStatusBar'
import { Unavailable, UUID } from '../setup/Setup'

/** /t/:tournamentId/settings/overlay: the Overlay link for OBS or PRISM, for a Paid Season only. */
export function OverlaySettings() {
  const { tournamentId = '' } = useParams()
  if (!UUID.test(tournamentId)) return <><SaveStatusBar /><Unavailable /></>
  return <Link key={tournamentId} tournamentId={tournamentId} />
}

function Link({ tournamentId }: { tournamentId: string }) {
  const navigate = useNavigate()
  const [link, setLink] = useState<Awaited<ReturnType<typeof overlayLink>> | null>(null)
  const [notice, setNotice] = useState('')
  const [just, setJust] = useState('')
  const [q] = useSearchParams()
  const paymentId = q.get('payment')
  const onPaid = useCallback((l: Awaited<ReturnType<typeof overlayLink>>, n: number | null) => {
    setJust(`${n ? `Season ${n}` : 'This Season'} is on the Paid tier.`)
    setLink(l)
  }, [])
  useEffect(() => {
    let live = true
    void overlayLink(tournamentId).then((r) => live && setLink(r))
    return () => {
      live = false
    }
  }, [tournamentId])
  if (link === 'missing') return <><SaveStatusBar /><Unavailable /></>

  async function copy(key: string) {
    const url = overlayUrl(key)
    try {
      await navigator.clipboard.writeText(url)
      setNotice("Copied. Paste it into OBS or PRISM's web widget.")
    } catch {
      setNotice(`Copy this link into OBS or PRISM's web widget: ${url}`)
    }
  }

  return (
    <main className="home">
      <header className="home-bar">
        <IconButton label="Back to Settings" onClick={() => navigate(`/t/${tournamentId}/settings`)}>{backIcon}</IconButton>
        <h1 className="title home-title">Overlay</h1>
        <SaveStatusBar />
      </header>
      <section className="card">
        {link === null ? <p role="status" className="body">Loading the Overlay link.</p>
          : link === 'offline' ? <Problem text={`${messages.offline} The Overlay link needs a signal.`} />
          : link.paid ? <>
            {just && <p role="status" className="body-strong">{just}</p>}
            <PrimaryButton label="Copy Overlay link" onClick={() => void copy(link.key)} />
            <p role="status" className="body">{notice}</p>
            <SecondaryButton label="Edit layout" onClick={() => navigate(`/t/${tournamentId}/settings/overlay/layout`)} />
          </> : <LockedPanel tournamentId={tournamentId} paymentId={paymentId && UUID.test(paymentId) ? paymentId : null}
            onPaid={onPaid} />}
      </section>
    </main>
  )
}
