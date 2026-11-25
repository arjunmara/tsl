import { send } from './commands'
import { supabaseUrl, supabasePublishableKey } from './env'
import type { Money } from './format'
import { supabase } from './supabase'

export type Product = 'paid_season' | 'custom_template'

/** What each product costs, read from app.price (supabase/migrations/0052), or 'offline'. Show it only through formatPrice. */
export async function prices(): Promise<Record<Product, Money> | 'offline'> {
  try {
    const { data, error } = await supabase.schema('app').from('price').select('product, amount_paisa, currency')
    if (error || !data) return 'offline'
    const out = {} as Record<Product, Money>
    for (const r of data) out[r.product as Product] = { paisa: Number(r.amount_paisa), currency: r.currency }
    return out.paid_season && out.custom_template ? out : 'offline'
  } catch {
    return 'offline'
  }
}

export type Provider = 'esewa'
const fnUrl = (provider: Provider, route: 'start' | 'confirm') => `${supabaseUrl}/functions/v1/pay-${provider}/${route}`

/**
 * Starts a payment: the `start_payment` command (the server takes the amount from the price table), then the provider function for the signed
 * form, which is posted from a hidden form so the browser leaves for the provider. Returns a refusal code instead of leaving; never throws.
 */
export async function startPayment(seasonId: string, product: Product, provider: Provider): Promise<{ ok: true } | { ok: false; code: string }> {
  const paymentId = crypto.randomUUID()
  const r = await send('start_payment', { season_id: seasonId, product, provider, payment_id: paymentId }, { scope: seasonId })
  if (!r.ok) return { ok: false, code: r.code === 'queued' ? 'offline' : r.code ?? 'failed' } // paying never waits in the outbox
  try {
    const id = String((r as { payment_id?: string }).payment_id ?? paymentId)
    const { data: { session } } = await supabase.auth.getSession()
    const res = await fetch(fnUrl(provider, 'start'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${session?.access_token ?? ''}`, apikey: supabasePublishableKey },
      body: JSON.stringify({ payment_id: id }),
      signal: AbortSignal.timeout(15000),
    })
    const form = await res.json().catch(() => ({})) as { ok?: boolean; url?: string; fields?: Record<string, string> }
    if (!res.ok || !form.url || !form.fields) return { ok: false, code: 'provider_unavailable' }
    const f = document.createElement('form')
    f.method = 'POST'
    f.action = form.url
    for (const [k, v] of Object.entries(form.fields)) {
      const i = document.createElement('input')
      i.type = 'hidden'
      i.name = k
      i.value = v
      f.append(i)
    }
    document.body.append(f)
    f.submit()
    return { ok: true }
  } catch {
    return { ok: false, code: 'offline' }
  }
}

export type PaymentOutcome = 'confirmed' | 'failed' | 'pending' | 'unreachable'

/** Asks the provider function to check one payment with the provider. 'unreachable' means nothing changed: ask again later. */
export async function confirmPayment(provider: Provider, paymentId: string, data?: string): Promise<PaymentOutcome> {
  try {
    const res = await fetch(fnUrl(provider, 'confirm'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: supabasePublishableKey },
      body: JSON.stringify({ payment_id: paymentId, ...(data ? { data } : {}) }),
      signal: AbortSignal.timeout(15000),
    })
    const b = await res.json().catch(() => ({})) as { ok?: boolean; status?: string }
    if (!res.ok || !b.ok) return 'unreachable'
    // Only 'failed' says nothing was charged; anything unknown is asked again.
    return b.status === 'confirmed' ? 'confirmed' : b.status === 'failed' ? 'failed' : b.status === 'pending' ? 'pending' : 'unreachable'
  } catch {
    return 'unreachable'
  }
}

/** The Tournament a payment belongs to, for the way back to Settings. Null when signed out or not a member. */
export async function paymentTournament(paymentId: string): Promise<string | null> {
  try {
    const { data } = await supabase.schema('app').from('payment').select('tournament_id').eq('id', paymentId).maybeSingle()
    return data?.tournament_id ?? null
  } catch {
    return null
  }
}

/** The providers the Organiser may pay with (8.5 adds Khalti). One means no choice screen. */
export const PROVIDERS: Provider[] = ['esewa']

/** The Tournament's latest Season (id and number), or null when unreadable. */
export async function latestSeason(tournamentId: string): Promise<{ id: string; number: number } | null> {
  try {
    const { data } = await supabase.schema('app').from('season').select('id, number').eq('tournament_id', tournamentId).order('number', { ascending: false }).limit(1)
    return data?.[0] ? { id: data[0].id, number: Number(data[0].number) } : null
  } catch {
    return null
  }
}

/** A payment's status through RLS (members only); null when unreadable, which counts as still pending. */
export async function paymentStatus(paymentId: string): Promise<'pending' | 'confirmed' | 'failed' | 'reversed' | null> {
  try {
    const { data } = await supabase.schema('app').from('payment').select('status').eq('id', paymentId).maybeSingle()
    return (data?.status as 'pending' | 'confirmed' | 'failed' | 'reversed' | undefined) ?? null
  } catch {
    return null
  }
}
