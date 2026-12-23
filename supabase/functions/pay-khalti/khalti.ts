// Khalti ePayment (KPG-2): the only Khalti-specific code of Story 8.5. Pure helpers (no env, no database); index.ts wires them to the secret and
// the payment-confirmed path. Amounts are integer paisa, which is what Khalti takes and returns.

export interface KhaltiConfig { secret: string; env: string; appUrl: string }

/** KHALTI_ENV must be exactly test or live: anything else (or nothing) is not configured, so live keys never go to the sandbox by a typo. */
export const envValid = (env: string) => env === 'test' || env === 'live'

/** A Khalti answer that was not 2xx; `status` 4xx means Khalti refused this pidx or request, 5xx that it is having trouble. */
export class KhaltiError extends Error {
  constructor(public status: number) { super(`Khalti ${status}`) }
}

const BASE = { test: 'https://dev.khalti.com/api/v2/epayment', live: 'https://khalti.com/api/v2/epayment' }
const base = (env: string) => BASE[env === 'live' ? 'live' : 'test']
const headers = (c: KhaltiConfig) => ({ authorization: `Key ${c.secret}`, 'content-type': 'application/json' })

async function post(url: string, c: KhaltiConfig, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(url, { method: 'POST', headers: headers(c), body: JSON.stringify(body) })
  if (!res.ok) throw new KhaltiError(res.status)
  return await res.json() as Record<string, unknown>
}

/** Where Khalti sends the payer back to (it adds ?pidx=&status= ...; the server ignores them and asks Khalti). */
export const returnUrl = (pay: { id: string }, c: Pick<KhaltiConfig, 'appUrl'>) => `${c.appUrl.replace(/\/$/, '')}/pay/return/khalti/${pay.id}`

/** Starts the payment at Khalti: its pidx and the page to send the payer to. Throws on a network error, a non-200 answer or a short answer. */
export async function initiate(pay: { id: string; amount_paisa: number }, c: KhaltiConfig): Promise<{ pidx: string; url: string }> {
  const r = await post(`${base(c.env)}/initiate/`, c, {
    return_url: returnUrl(pay, c), website_url: c.appUrl.replace(/\/$/, ''), amount: pay.amount_paisa,
    purchase_order_id: pay.id, purchase_order_name: 'Paid Season',
  })
  if (typeof r.pidx !== 'string' || !r.pidx || typeof r.payment_url !== 'string' || !r.payment_url) throw new Error('Khalti answer had no pidx or payment_url')
  return { pidx: r.pidx, url: r.payment_url }
}

export interface KhaltiLookup { pidx?: string; status?: string; total_amount?: unknown; transaction_id?: string | null }

/** Asks Khalti about a pidx. Throws on a network error, a non-200 answer or an answer that is not JSON: the caller changes nothing then. */
export async function lookup(pidx: string, c: KhaltiConfig): Promise<KhaltiLookup> {
  return await post(`${base(c.env)}/lookup/`, c, { pidx }) as KhaltiLookup
}

export type Decision =
  | { action: 'confirm'; ref: string; amountPaisa: number }
  | { action: 'fail'; reason: string }
  | { action: 'reverse'; reason: string }
  | { action: 'wait' }

/** What a lookup means for a payment. Completed with the stored amount confirms (the database compares it again); another amount fails; Pending and anything new wait. */
export function decide(s: KhaltiLookup, pay: { amount_paisa: number }, pidx: string): Decision {
  switch (s.status) {
    case 'Completed': {
      if (s.pidx !== pidx) return { action: 'fail', reason: 'Khalti answer did not match the payment' }
      const total = typeof s.total_amount === 'string' && /^\d+$/.test(s.total_amount) ? Number(s.total_amount) : s.total_amount
      if (typeof total !== 'number' || !Number.isInteger(total)) return { action: 'wait' } // incomplete answer: ask again later
      if (total !== pay.amount_paisa) return { action: 'fail', reason: 'Khalti amount did not match the payment' }
      return { action: 'confirm', ref: pidx, amountPaisa: total }
    }
    case 'User canceled':
    case 'Expired':
      return { action: 'fail', reason: `Khalti status ${s.status}` }
    case 'Refunded':
    case 'Partially Refunded': // a refund fails a payment that never confirmed and reverses one that did: the caller picks by the stored status
      return { action: 'reverse', reason: `Khalti ${s.status}` }
    default: // Pending, Initiated, or a status Khalti adds later
      return { action: 'wait' }
  }
}

/** What to do with a payment in this stored status: a pending one follows the answer (a refund of a payment that never confirmed fails it); a confirmed one
 *  only ever reacts to a refund (reversed, never revoked); anything else is left alone. */
export function effect(d: Decision, status: string): 'confirm' | 'fail' | 'reverse' | 'wait' | 'none' {
  if (status === 'confirmed') return d.action === 'reverse' ? 'reverse' : 'none'
  if (status !== 'pending') return 'none'
  return d.action === 'reverse' ? 'fail' : d.action
}
