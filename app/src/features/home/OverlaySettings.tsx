import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { forgetRefused, send } from '../../domain/commands'
import { messageFor, messages } from '../../domain/messages'
import { overlayLink } from '../../domain/overlay'
import { backIcon, IconButton, PrimaryButton, SecondaryButton } from '../../ui/Button'
import { Sheet } from '../../ui/Sheet'
import { Problem } from '../auth/Screen'
import { useOnline } from '../app/online'
import { copyOverlayLink } from '../overlay-link'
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
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [fresh, setFresh] = useState('')
  const sending = useRef(false)
  const online = useOnline()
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

  // The link is read again after the command, so every copy afterwards carries the new key.
  async function rotate() {
    if (sending.current) return
    sending.current = true
    setBusy(true)
    setFresh('')
    try {
      const res = await send('rotate_overlay_key', { tournament_id: tournamentId }, { scope: tournamentId })
      if (!res.ok && res.commandId) void forgetRefused(res.commandId)
      if (res.ok) {
        const next = await overlayLink(tournamentId)
        setNotice('')
        if (typeof next === 'object') {
          setLink(next)
          setFresh('New Overlay link made. Copy it into PRISM.')
        } else setFresh('New Overlay link made. Reload this page before you copy it.')
      } else setFresh(res.code === 'queued' ? "Waiting for a signal: the new link is made when it returns. Don't copy the link until then." : messageFor(res.code))
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  const copy = async (key: string) => setNotice(await copyOverlayLink(key))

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
            <SecondaryButton label="Edit design and layout" onClick={() => navigate(`/t/${tournamentId}/settings/overlay/layout`)} />
            {online && !busy ? <SecondaryButton label="Make a new Overlay link" onClick={() => setAsking(true)} /> : <>
              <button type="button" className="ui-button ui-secondary" disabled aria-describedby="rotate-why">Make a new Overlay link</button>
              <p id="rotate-why" className="meta">{busy ? 'Making the new link.' : 'Making a new link needs a signal.'}</p>
            </>}
            <p role="status" className="body-strong">{fresh}</p>
            <Sheet open={asking} title="Make a new Overlay link?" onClose={() => setAsking(false)}>
              {({ close }) => (
                <>
                  <p className="body">The old link stops working at once. Paste the new link into PRISM (or OBS) before you go live.</p>
                  <div className="ui-sheet-actions">
                    <button type="button" className="ui-button ui-primary" onClick={() => { close(); void rotate() }}>Make a new link</button>
                    <button type="button" className="ui-button ui-secondary" data-autofocus onClick={close}>Keep this link</button>
                  </div>
                </>
              )}
            </Sheet>
          </> : <LockedPanel tournamentId={tournamentId} paymentId={paymentId && UUID.test(paymentId) ? paymentId : null}
            onPaid={onPaid} />}
      </section>
    </main>
  )
}
