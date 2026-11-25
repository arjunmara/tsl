// pay-khalti (Story 8.5): the Khalti ePayment adapter. Deployed with --no-verify-jwt (see supabase/migrations/README.md):
// - GET /configured: {configured} is whether the secret is set; the app lists only configured providers.
// - POST /start {payment_id}: needs the caller's JWT. Reads the payment through the caller's own client (RLS: members only), which must be
//   pending. If a pidx is already stored it is looked up first: Completed confirms and answers {url} of the return page, Pending/Initiated is refused
//   (409 khalti_open), anything else starts anew. Then it initiates at Khalti, stores the pidx as provider_ref (app.payment_set_ref, a compare-and-set
//   against the old one) and returns {url}, Khalti's payment page.
// - POST /confirm {payment_id}: no JWT. Looks up the stored pidx at Khalti; the answer alone decides:
//   Completed with the stored amount -> app.payment_confirmed, User canceled / Expired -> app.payment_failed, Pending -> nothing;
//   Refunded / Partially Refunded -> app.payment_reversed for a confirmed payment (the entitlement stays), payment_failed for a pending one.
//   A Khalti 4xx (unknown or expired pidx) fails the payment; a network error or 5xx is a 502 and changes nothing.
// Secrets come only from the environment: KHALTI_SECRET_KEY, KHALTI_ENV (test|live), APP_URL.
import { createClient } from 'jsr:@supabase/supabase-js@2'
import { decide, effect, envValid, initiate, KhaltiError, lookup, returnUrl } from './khalti.ts'

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type, apikey', 'access-control-allow-methods': 'GET, POST, OPTIONS' }
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS })
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  const cfg = { secret: Deno.env.get('KHALTI_SECRET_KEY') ?? '', env: Deno.env.get('KHALTI_ENV') ?? '', appUrl: Deno.env.get('APP_URL') ?? '' }
  const route = new URL(req.url).pathname.split('/').pop()
  const envOk = envValid(cfg.env)
  if (!envOk && cfg.secret) console.error('pay-khalti: KHALTI_ENV must be exactly "test" or "live"; not configured')
  if (route === 'configured') return json({ configured: !!cfg.secret && !!cfg.appUrl && envOk })
  if (req.method !== 'POST') return json({ ok: false, code: 'method' }, 405)
  const body = await req.json().catch(() => ({})) as { payment_id?: string }
  const id = String(body.payment_id ?? '')
  if (!UUID.test(id)) return json({ ok: false, code: 'bad_request' }, 400)
  if (!cfg.secret || !cfg.appUrl || !envOk) return json({ ok: false, code: 'not_configured' }, 500)

  if (route === 'start') {
    const user = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('authorization') ?? '' } }, auth: { persistSession: false },
    })
    const { data: pay } = await user.schema('app').from('payment').select('id, amount_paisa, provider, status').eq('id', id).maybeSingle()
    if (!pay || pay.provider !== 'khalti') return json({ ok: false, code: 'not_found' }, 404)
    if (pay.status !== 'pending') return json({ ok: false, code: 'not_pending' }, 409)
    const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
    const db = sb.schema('app')
    const { data: row } = await db.from('payment').select('provider_ref, currency').eq('id', id).maybeSingle()
    const old: string | null = row?.provider_ref ?? null
    if (old) {
      // A pidx is already stored: its payer may have paid, so look before starting another one.
      let d
      try {
        const s = await lookup(old, cfg)
        d = { d: decide(s, pay, old), pending: s.status === 'Pending' || s.status === 'Initiated' }
      } catch (e) {
        if (!(e instanceof KhaltiError && e.status < 500)) {
          console.error('pay-khalti: Khalti not reachable', (e as Error).message)
          return json({ ok: false, code: 'provider_unreachable' }, 502)
        }
        d = null // Khalti does not know this pidx: start anew
      }
      if (d?.d.action === 'confirm') {
        const { error } = await db.rpc('payment_confirmed', { p_payment_id: id, p_provider: 'khalti', p_provider_ref: d.d.ref, p_amount_paisa: d.d.amountPaisa, p_currency: row?.currency })
        if (error) return json({ ok: false, code: 'database' }, 500)
        return json({ ok: true, url: returnUrl(pay, cfg) }) // paid: the app goes to the return page
      }
      if (d?.pending) return json({ ok: false, code: 'khalti_open' }, 409)
      if (d?.d.action === 'fail' && d.d.reason.includes('amount')) return json({ ok: false, code: 'not_pending' }, 409)
    }
    let started
    try {
      started = await initiate(pay, cfg)
    } catch (e) {
      console.error('pay-khalti: Khalti not reachable', (e as Error).message)
      return json({ ok: false, code: 'provider_unreachable' }, 502)
    }
    const { data, error } = await db.rpc('payment_set_ref', { p_payment_id: id, p_expected_ref: old, p_provider_ref: started.pidx })
    if (error || !data?.ok) {
      console.error('pay-khalti: database refused', error?.message ?? data?.code)
      return json({ ok: false, code: data?.code === 'ref_changed' ? 'khalti_open' : 'database' }, data?.code === 'ref_changed' ? 409 : 500)
    }
    return json({ ok: true, url: started.url })
  }

  if (route === 'confirm') {
    const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
    const db = sb.schema('app')
    const { data: pay } = await db.from('payment').select('id, amount_paisa, currency, provider, status, provider_ref').eq('id', id).maybeSingle()
    if (!pay || pay.provider !== 'khalti') return json({ ok: false, code: 'not_found' }, 404)
    if (pay.status !== 'pending' && pay.status !== 'confirmed') return json({ ok: true, status: pay.status })
    if (!pay.provider_ref) return json({ ok: true, status: pay.status }) // never reached Khalti: nothing to ask
    let d: ReturnType<typeof decide>
    try {
      d = decide(await lookup(pay.provider_ref, cfg), pay, pay.provider_ref)
    } catch (e) {
      // A confirmed payment is only asked about to learn of a refund: any failure to ask changes nothing and is no error.
      if (pay.status === 'confirmed') return json({ ok: true, status: 'confirmed' })
      if (e instanceof KhaltiError && e.status < 500) d = { action: 'fail', reason: `Khalti refused the lookup (${e.status})` } // unknown or expired pidx
      else {
        console.error('pay-khalti: Khalti not reachable', (e as Error).message)
        return json({ ok: false, code: 'provider_unreachable' }, 502)
      }
    }
    const todo = effect(d, pay.status)
    if (todo === 'none') return json({ ok: true, status: pay.status })
    if (todo === 'wait') return json({ ok: true, status: 'pending' })
    const { data, error } = d.action === 'confirm' && todo === 'confirm'
      ? await db.rpc('payment_confirmed', { p_payment_id: id, p_provider: 'khalti', p_provider_ref: d.ref, p_amount_paisa: d.amountPaisa, p_currency: pay.currency })
      : todo === 'reverse'
        ? await db.rpc('payment_reversed', { p_payment_id: id, p_provider_ref: pay.provider_ref, p_reason: (d as { reason: string }).reason })
        : await db.rpc('payment_failed', { p_payment_id: id, p_reason: (d as { reason: string }).reason })
    if (error) {
      console.error('pay-khalti: database refused', error.message)
      return json({ ok: false, code: 'database' }, 500)
    }
    if (data && data.ok === false && (data.code === 'not_pending' || data.code === 'replay')) {
      // Already settled (a repeat call): answer with the payment's current status, re-read.
      const { data: now } = await db.from('payment').select('status').eq('id', id).maybeSingle()
      return json({ ok: true, status: now?.status ?? data.status ?? pay.status })
    }
    if (data && data.ok === false) {
      console.error('pay-khalti: database answered', data.code)
      return json({ ok: false, code: data.code, status: data.status }, 409)
    }
    return json({ ok: true, status: data?.status ?? 'pending' })
  }
  return json({ ok: false, code: 'not_found' }, 404)
})
