// pay-esewa (Story 8.3): the eSewa ePay v2 adapter. Deployed with --no-verify-jwt (see app/README.md):
// - GET /configured: {configured} is whether the secrets are set; the app lists only configured providers.
// - POST /start {payment_id}: needs the caller's JWT. Reads the payment through the caller's own client (RLS: members only), which must be
//   pending, and returns {url, fields}, the signed form the app posts to eSewa. The merchant secret never leaves this function.
// - POST /confirm {payment_id, data?}: no JWT. Asks eSewa's status API about that payment's stored amount; the answer alone decides:
//   COMPLETE -> app.payment_confirmed, NOT_FOUND / CANCELED -> app.payment_failed, PENDING -> nothing. A network error is a 502 and changes nothing.
//   `data` (from eSewa's success URL) is only checked, never trusted over the status API.
// Secrets come only from the environment: ESEWA_PRODUCT_CODE, ESEWA_SECRET_KEY, ESEWA_ENV (test|live), APP_URL.
import { createClient } from 'jsr:@supabase/supabase-js@2'
import { dataValid, decide, fetchStatus, redirectForm } from './esewa.ts'

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type, apikey', 'access-control-allow-methods': 'GET, POST, OPTIONS' }
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS })
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  const route = new URL(req.url).pathname.split('/').pop()
  if (route === 'configured') return json({ configured: !!Deno.env.get('ESEWA_PRODUCT_CODE') && !!Deno.env.get('ESEWA_SECRET_KEY') && !!Deno.env.get('APP_URL') })
  if (req.method !== 'POST') return json({ ok: false, code: 'method' }, 405)
  const body = await req.json().catch(() => ({})) as { payment_id?: string; data?: unknown }
  const id = String(body.payment_id ?? '')
  if (!UUID.test(id)) return json({ ok: false, code: 'bad_request' }, 400)
  const cfg = {
    productCode: Deno.env.get('ESEWA_PRODUCT_CODE') ?? '', secret: Deno.env.get('ESEWA_SECRET_KEY') ?? '',
    env: Deno.env.get('ESEWA_ENV') ?? 'test', appUrl: Deno.env.get('APP_URL') ?? '',
  }
  if (!cfg.productCode || !cfg.secret || !cfg.appUrl) return json({ ok: false, code: 'not_configured' }, 500)

  if (route === 'start') {
    const user = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('authorization') ?? '' } }, auth: { persistSession: false },
    })
    const { data: pay } = await user.schema('app').from('payment').select('id, amount_paisa, provider, status').eq('id', id).maybeSingle()
    if (!pay || pay.provider !== 'esewa') return json({ ok: false, code: 'not_found' }, 404)
    if (pay.status !== 'pending') return json({ ok: false, code: 'not_pending' }, 409)
    return json({ ok: true, ...(await redirectForm(pay, cfg)) })
  }

  if (route === 'confirm') {
    if (typeof body.data === 'string' && body.data && !(await dataValid(body.data, id, cfg.secret))) return json({ ok: false, code: 'bad_data' }, 400)
    const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
    const db = sb.schema('app')
    const { data: pay } = await db.from('payment').select('id, amount_paisa, currency, provider, status').eq('id', id).maybeSingle()
    if (!pay || pay.provider !== 'esewa') return json({ ok: false, code: 'not_found' }, 404)
    if (pay.status !== 'pending') return json({ ok: true, status: pay.status })
    let d
    try {
      d = decide(await fetchStatus(pay, cfg), pay, cfg)
    } catch (e) {
      console.error('pay-esewa: eSewa not reachable', (e as Error).message)
      return json({ ok: false, code: 'provider_unreachable' }, 502)
    }
    if (d.action === 'wait') return json({ ok: true, status: 'pending' })
    const { data, error } = d.action === 'confirm'
      ? await db.rpc('payment_confirmed', { p_payment_id: id, p_provider: 'esewa', p_provider_ref: d.ref, p_amount_paisa: d.amountPaisa, p_currency: pay.currency })
      : await db.rpc('payment_failed', { p_payment_id: id, p_reason: d.reason })
    if (error) {
      console.error('pay-esewa: database refused', error.message)
      return json({ ok: false, code: 'database' }, 500)
    }
    return json({ ok: true, status: data?.status ?? 'pending' })
  }
  return json({ ok: false, code: 'not_found' }, 404)
})
