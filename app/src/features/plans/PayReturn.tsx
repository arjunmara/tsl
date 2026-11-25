import { useEffect, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { confirmPayment, paymentTournament, type PaymentOutcome, type Provider } from '../../domain/plans'
import { SecondaryButton } from '../../ui/Button'
import { Screen } from '../auth/Screen'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const RETRY_MS = 5000
const TRIES = 24

/** /pay/return/:provider/:paymentId: where eSewa or Khalti sends the payer back (eSewa adds ?data=; Khalti's own query is ignored). Needs no session; the server asks the provider, so nothing here is trusted. */
export function PayReturn() {
  const { provider, paymentId = '' } = useParams()
  const [q] = useSearchParams()
  const data = q.get('data') ?? undefined
  const valid = UUID.test(paymentId) && (provider === 'esewa' || provider === 'khalti')
  const [outcome, setOutcome] = useState<PaymentOutcome | null>(null)
  const [gaveUp, setGaveUp] = useState(false)
  const [round, setRound] = useState(0)
  const [back, setBack] = useState('/')
  const [custom, setCustom] = useState<boolean | null>(null) // null until the payment's product is known
  const navigate = useNavigate()

  useEffect(() => {
    if (!valid) return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const ask = async (n: number) => {
      const o = await confirmPayment(provider as Provider, paymentId, data)
      if (!live) return
      setOutcome(o)
      if (o === 'pending' || o === 'unreachable') {
        if (n < TRIES) timer = setTimeout(() => void ask(n + 1), RETRY_MS)
        else setGaveUp(true)
      }
    }
    void ask(1)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [paymentId, provider, data, valid, round])

  useEffect(() => {
    if (!valid) return
    let live = true
    void paymentTournament(paymentId).then((t) => {
      if (!live || !t) return
      setCustom(t.product === 'custom_template')
      setBack(`/t/${t.tournamentId}/settings/${t.product === 'custom_template' ? 'graphics' : 'overlay'}`)
    })
    return () => {
      live = false
    }
  }, [paymentId, valid])

  // A decided payment goes straight to Settings → Overlay (Graphics for a custom Template), which shows the result and the link.
  useEffect(() => {
    if (back !== '/' && (outcome === 'confirmed' || outcome === 'failed')) navigate(`${back}?payment=${paymentId}`, { replace: true })
  }, [back, outcome, paymentId, navigate])

  const text = !valid ? "This payment link isn't valid."
    : outcome === 'confirmed' ? (custom === null ? 'Payment received.' : custom ? 'Payment received. Your custom template is in progress.' : 'Payment received. This Season is on the Paid tier.')
    : outcome === 'failed' ? `Payment didn't go through. Nothing was charged${custom === null ? '' : custom ? ' to this Tournament' : ' to this Season'}.`
    : gaveUp ? 'Still waiting. You can leave this page; it updates when the payment confirms.'
    : outcome === 'unreachable' ? `Couldn't reach ${provider === 'khalti' ? 'Khalti' : 'eSewa'}. We'll check again in a few seconds.`
    : 'Waiting for the payment to confirm.'
  const failed = !valid || outcome === 'failed'
  return (
    <Screen title="Payment">
      <p role={failed ? 'alert' : 'status'} className="body-strong">{text}</p>
      {gaveUp && <SecondaryButton label="Check the payment again" onClick={() => { setGaveUp(false); setRound((r) => r + 1) }} />}
      <Link className="ui-button ui-primary" to={back === '/' ? back : `${back}?payment=${paymentId}`}>{back === '/' ? 'Open my tournaments' : custom ? 'Open the graphics settings' : custom === null ? 'Open my tournaments' : 'Open the Overlay settings'}</Link>
    </Screen>
  )
}
