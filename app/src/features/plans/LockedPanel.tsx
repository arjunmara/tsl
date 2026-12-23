import { useEffect, useRef, useState } from 'react'
import { formatPrice } from '../../domain/format'
import { messages } from '../../domain/messages'
import { overlayLink } from '../../domain/overlay'
import { latestSeason, paymentStatus, configuredProviders, prices, startPayment, type Provider } from '../../domain/plans'
import { PrimaryButton, SecondaryButton } from '../../ui/Button'
import { useOnline } from '../app/online'

const POLL_MS = 3000
const POLLS = 40 // 2 minutes
const NAMES: Record<Provider, string> = { esewa: 'eSewa', khalti: 'Khalti' }
type Link = { key: string; paid: boolean }
type Phase = 'idle' | 'pending' | 'slow' | 'failed'

/**
 * The Locked panel: Settings → Overlay on a Free Season, and nowhere else. "Unlock for this Season" runs the payment; back with a payment id
 * (?payment=) it waits for the server to confirm, reading the Overlay link and the payment every 3 s for up to 2 minutes.
 */
export function LockedPanel({ tournamentId, paymentId, onPaid }: { tournamentId: string; paymentId: string | null; onPaid: (link: Link, seasonNumber: number | null) => void }) {
  const online = useOnline()
  const [price, setPrice] = useState('') // empty until read
  const [phase, setPhase] = useState<Phase>(paymentId ? 'pending' : 'idle')
  const [round, setRound] = useState(0)
  const [choosing, setChoosing] = useState(false)
  const [providers, setProviders] = useState<Provider[] | 'unreachable' | null>(null) // null until asked
  const [asked, setAsked] = useState(0)
  const busy = useRef(false)
  const [problem, setProblem] = useState('')

  useEffect(() => {
    let live = true
    void prices().then((p) => {
      const row = p === 'offline' ? undefined : p.paid_season
      if (live && row) setPrice(formatPrice(row.paisa, row.currency))
    }).catch(() => undefined)
    return () => {
      live = false
    }
  }, [online])

  useEffect(() => {
    if (!online) return
    let live = true
    void configuredProviders().then((p) => live && setProviders(p)).catch(() => live && setProviders('unreachable'))
    return () => {
      live = false
    }
  }, [online, asked])

  // Back from the provider through the browser's back-forward cache: the page is the same one, so the guard must be let go.
  useEffect(() => {
    const back = (e: PageTransitionEvent) => { if (e.persisted) busy.current = false }
    window.addEventListener('pageshow', back)
    return () => window.removeEventListener('pageshow', back)
  }, [])

  useEffect(() => {
    if (!paymentId) return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async (n: number) => {
      try {
        const [status, link] = await Promise.all([paymentStatus(paymentId), overlayLink(tournamentId)])
        if (!live) return
        if (typeof link === 'object' && link.paid) {
          const s = await latestSeason(tournamentId)
          if (live) onPaid(link, s?.number ?? null)
          return
        }
        // Failed, reversed, or a payment this Organiser can't read after the first look (unknown, or another Tournament's).
        if (status === 'failed' || status === 'reversed' || (status === null && n > 1)) return setPhase('failed')
      } catch {
        if (!live) return // a rejected read: ask again
      }
      if (n >= POLLS) setPhase('slow')
      else timer = setTimeout(() => void poll(n + 1), POLL_MS)
    }
    void poll(1)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [paymentId, tournamentId, round, onPaid])

  async function pay(provider: Provider) {
    if (busy.current) return // a second tap never starts a second payment
    busy.current = true
    setProblem('')
    const generic = "Couldn't start the payment. Nothing was charged to this Season."
    let left = false
    try {
      const s = await latestSeason(tournamentId)
      if (!s) return setProblem("Couldn't start the payment. Try the payment again.")
      const r = await startPayment(s.id, 'paid_season', provider)
      if (r.ok) {
        left = true // the browser is leaving for the provider; if the post was blocked, let go after a while (pageshow covers coming back)
        setTimeout(() => { busy.current = false }, 10000)
      } else setProblem(r.code === 'offline' ? messages.offline : r.code === 'khalti_open' ? 'A payment is already open in Khalti. Finish it there, or wait a few minutes and try again.' : generic)
    } catch {
      setProblem(generic)
    } finally {
      if (!left) busy.current = false
    }
  }

  const list = Array.isArray(providers) ? providers : null
  const wait = !price ? 'Loading the price.' : !list ? 'Checking the payment options.' : ''
  const unlock = phase === 'failed' ? 'Try the payment again' : 'Unlock for this Season'
  return (
    <>
      <svg aria-hidden="true" focusable="false" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
      <h2 className="body-strong">The Overlay is part of the Paid tier</h2>
      <ul className="body">
        <li>Overlay for OBS and PRISM</li>
        <li>No "Made with" mark on this Season's Graphics</li>
      </ul>
      {price && <p className="body-strong">{price}</p>}
      {phase === 'pending' && <p role="status" className="body">Waiting for the payment to confirm.</p>}
      {phase === 'slow' && <>
        <p role="status" className="body">Still waiting. You can leave this page; it updates when the payment confirms.</p>
        <SecondaryButton label="Check the payment again" onClick={() => { setPhase('pending'); setRound((r) => r + 1) }} />
      </>}
      {phase === 'failed' && <p role="alert" className="body-strong ui-error">Payment didn't go through. Nothing was charged to this Season.</p>}
      {problem && <p role="alert" className="body-strong ui-error">{problem}</p>}
      {phase !== 'pending' && online && providers?.length === 0 && <p className="body">Payments aren't set up yet.</p>}
      {phase !== 'pending' && online && providers === 'unreachable' && <>
        <p role="alert" className="body-strong ui-error">Couldn't check the payment options.</p>
        <SecondaryButton label="Check the payment options again" onClick={() => { setProviders(null); setAsked((n) => n + 1) }} />
      </>}
      {phase !== 'pending' && !(online && (providers === 'unreachable' || providers?.length === 0)) && (choosing
        ? (list ?? []).map((p) => <PayButton key={p} online={online} wait={wait} label={`Pay with ${NAMES[p]}`} onClick={() => void pay(p)} />)
        : <PayButton online={online} wait={wait} label={unlock} onClick={() => (list && list.length > 1 ? setChoosing(true) : list?.[0] && void pay(list[0]))} />)}
    </>
  )
}

/** A Primary that is disabled, with its reason beneath, while the phone has no signal (paying can't queue) or the price isn't shown yet. */
export function PayButton({ online, wait, label, onClick }: { online: boolean; wait: string; label: string; onClick: () => void }) {
  if (!online) return <PrimaryButton label={label} disabled disabledReason="Connect to the internet to pay." />
  if (wait) return <PrimaryButton label={label} disabled disabledReason={wait} />
  return <PrimaryButton label={label} onClick={onClick} />
}
