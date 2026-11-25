import { useEffect, useId, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { formatPrice } from '../../domain/format'
import { messages } from '../../domain/messages'
import { configuredProviders, customTemplateStatus, latestSeason, paymentStatus, prices, startPayment, type Provider } from '../../domain/plans'
import { SecondaryButton } from '../../ui/Button'
import { Sheet } from '../../ui/Sheet'
import { useOnline } from '../app/online'
import { PayButton } from './LockedPanel'

const NAMES: Record<Provider, string> = { esewa: 'eSewa', khalti: 'Khalti' }
const MAX = 1000
const POLL_MS = 3000
const POLLS = 40 // 2 minutes
type Status = 'loading' | 'none' | 'in_progress' | 'delivered' | 'unknown'

/**
 * Settings → Graphics: "Get a custom template" opens one sheet (what it is, the one-off price, the brief, the provider choice); once the payment is
 * confirmed the section says "Custom template: in progress". Back from the provider with ?payment=, it waits for the server to confirm.
 */
export function CustomTemplateSection({ tournamentId }: { tournamentId: string }) {
  const online = useOnline()
  const [status, setStatus] = useState<Status>('loading')
  const [open, setOpen] = useState(false)
  const [params] = useSearchParams()
  const paymentId = params.get('payment')
  const [paid, setPaid] = useState<'pending' | 'failed' | null>(paymentId ? 'pending' : null)
  const [again, setAgain] = useState(0)

  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const look = async (n: number) => {
      const s = await customTemplateStatus(tournamentId)
      if (!live) return
      setStatus(s)
      if (s !== 'none' || !paymentId) return setPaid(null)
      const p = await paymentStatus(paymentId)
      if (!live) return
      if (p === 'failed' || p === 'reversed') return setPaid('failed')
      if (n < POLLS) timer = setTimeout(() => void look(n + 1), POLL_MS)
      else setPaid(null)
    }
    void look(1)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [tournamentId, paymentId, again])

  if (status === 'loading') return null
  return (
    <section className="card" aria-label="Custom template">
      {status === 'in_progress' && <p role="status" className="body-strong">Custom template: in progress</p>}
      {status === 'delivered' && <p role="status" className="body-strong">Custom template: delivered</p>}
      {status === 'unknown' && <>
        <p role="alert" className="body-strong ui-error">Couldn't check the custom template.</p>
        <SecondaryButton label="Check the custom template again" onClick={() => { setStatus('loading'); setAgain((n) => n + 1) }} />
      </>}
      {status === 'none' && paid === 'pending' && <p role="status" className="body">Waiting for the payment to confirm.</p>}
      {status === 'none' && paid === 'failed' && <p role="alert" className="body-strong ui-error">Payment didn't go through. Nothing was charged to this Tournament.</p>}
      {status === 'none' && paid !== 'pending' && <SecondaryButton label="Get a custom template" aria-expanded={open} onClick={() => setOpen(true)} />}
      <Sheet open={open} title="Get a custom template" onClose={() => setOpen(false)}>
        {({ close }) => <Body tournamentId={tournamentId} online={online} close={close} onRequested={() => { setAgain((n) => n + 1); close() }} />}
      </Sheet>
    </section>
  )
}

function Body({ tournamentId, online, close, onRequested }: { tournamentId: string; online: boolean; close: () => void; onRequested: () => void }) {
  const [price, setPrice] = useState('')
  const [brief, setBrief] = useState('')
  const [providers, setProviders] = useState<Provider[] | 'unreachable' | null>(null)
  const [choosing, setChoosing] = useState(false)
  const [problem, setProblem] = useState('')
  const [asked, setAsked] = useState(0)
  const busy = useRef(false)
  const briefId = useId()

  useEffect(() => {
    let live = true
    void prices().then((p) => {
      const row = p === 'offline' ? undefined : p.custom_template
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
  useEffect(() => {
    const back = (e: PageTransitionEvent) => { if (e.persisted) busy.current = false } // back from the provider through the bfcache
    window.addEventListener('pageshow', back)
    return () => window.removeEventListener('pageshow', back)
  }, [])

  const text = brief.trim()
  async function pay(provider: Provider) {
    if (busy.current) return // a second tap never starts a second payment
    busy.current = true
    setProblem('')
    let left = false
    try {
      const s = await latestSeason(tournamentId)
      if (!s) return setProblem("Couldn't start the payment. Try the payment again.")
      const r = await startPayment(s.id, 'custom_template', provider, text)
      if (r.ok) {
        left = true // the browser is leaving for the provider; if the post was blocked, let go after a while
        setTimeout(() => { busy.current = false }, 10000)
      } else if (r.code === 'already_requested') onRequested() // the Tournament has one: re-read and close
      else setProblem(r.code === 'offline' ? messages.offline
        : r.code === 'khalti_open' ? 'A payment is already open in Khalti. Finish it there, or wait a few minutes and try again.' : "Couldn't start the payment. Nothing was charged to this Tournament.")
    } catch {
      setProblem("Couldn't start the payment. Nothing was charged to this Tournament.")
    } finally {
      if (!left) busy.current = false
    }
  }

  const list = Array.isArray(providers) ? providers : null
  const wait = !text ? 'Write a brief to pay.' : text.length > MAX ? `Keep the brief to ${MAX} characters.` : !price ? 'Loading the price.' : !list ? 'Checking the payment options.' : ''
  return (
    <>
      <p className="body">A template made for this Tournament, paid once. It is reused every Season and never carries the "Made with" mark.</p>
      {price && <p className="body-strong">{price}</p>}
      <div className="ui-field">
        <label htmlFor={briefId} className="body-strong">Brief</label>
        <textarea id={briefId} className="ui-input ui-textarea" rows={4} value={brief} maxLength={MAX} data-autofocus aria-required="true"
          onChange={(e) => setBrief(e.target.value)} />
        <p className="meta">The look you want: colours, mood, anything to include. Up to {MAX} characters.</p>
      </div>
      {problem && <p role="alert" className="body-strong ui-error">{problem}</p>}
      {online && providers?.length === 0 && <p className="body">Payments aren't set up yet.</p>}
      {online && providers === 'unreachable' && <>
        <p role="alert" className="body-strong ui-error">Couldn't check the payment options.</p>
        <SecondaryButton label="Check the payment options again" onClick={() => { setProviders(null); setAsked((n) => n + 1) }} />
      </>}
      {!(online && (providers === 'unreachable' || providers?.length === 0)) && (choosing
        ? (list ?? []).map((p) => <PayButton key={p} online={online} wait={wait} label={`Pay with ${NAMES[p]}`} onClick={() => void pay(p)} />)
        : <PayButton online={online} wait={wait} label="Pay for the custom template" onClick={() => (list && list.length > 1 ? setChoosing(true) : list?.[0] && void pay(list[0]))} />)}
      <button type="button" className="ui-button ui-secondary" onClick={close}>Cancel</button>
    </>
  )
}
