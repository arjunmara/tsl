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

export type Provider = 'esewa' | 'khalti'
const fnUrl = (provider: Provider, route: 'start' | 'confirm' | 'configured') => `${supabaseUrl}/functions/v1/pay-${provider}/${route}`

/**
 * Starts a payment: the `start_payment` command (the server takes the amount from the price table), then the provider function for the signed
 * form, which is posted from a hidden form so the browser leaves for the provider. Returns a refusal code instead of leaving; never throws.
 */
export async function startPayment(seasonId: string, product: Product, provider: Provider, brief?: string): Promise<{ ok: true } | { ok: false; code: string }> {
  const paymentId = crypto.randomUUID()
  const r = await send('start_payment', { season_id: seasonId, product, provider, payment_id: paymentId, ...(brief ? { brief } : {}) }, { scope: seasonId })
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
    const form = await res.json().catch(() => ({})) as { ok?: boolean; code?: string; url?: string; fields?: Record<string, string> }
    if (form.code === 'khalti_open') return { ok: false, code: 'khalti_open' }
    if (!res.ok || !form.url) return { ok: false, code: 'provider_unavailable' }
    if (provider === 'khalti') { // a plain page to go to, never anything but https
      if (!/^https:\/\//i.test(form.url)) return { ok: false, code: 'provider_unavailable' }
      location.assign(form.url)
      return { ok: true }
    }
    if (!form.fields) return { ok: false, code: 'provider_unavailable' }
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

/** The Tournament and product of a payment, for the way back to Settings. Null when signed out or not a member. */
export async function paymentTournament(paymentId: string): Promise<{ tournamentId: string; product: Product } | null> {
  try {
    const { data } = await supabase.schema('app').from('payment').select('tournament_id, product').eq('id', paymentId).maybeSingle()
    return data?.tournament_id ? { tournamentId: data.tournament_id, product: data.product === 'custom_template' ? 'custom_template' : 'paid_season' } : null
  } catch {
    return null
  }
}

const PROVIDERS: Provider[] = ['esewa', 'khalti']

/**
 * The providers whose function says its secrets are set (GET /configured), in PROVIDERS order. One means no choice screen; an empty list means
 * none is set up (a 404, the function not deployed, counts as that). 'unreachable' means none was found and at least one could not be asked.
 */
export async function configuredProviders(): Promise<Provider[] | 'unreachable'> {
  let unsure = false
  const asked = await Promise.all(PROVIDERS.map(async (p) => {
    try {
      const res = await fetch(fnUrl(p, 'configured'), { headers: { apikey: supabasePublishableKey }, signal: AbortSignal.timeout(8000) })
      if (res.status === 404) return false
      if (!res.ok) throw new Error(String(res.status))
      return ((await res.json()) as { configured?: unknown }).configured === true
    } catch {
      unsure = true
      return false
    }
  }))
  const found = PROVIDERS.filter((_, i) => asked[i])
  return found.length === 0 && unsure ? 'unreachable' : found
}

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

/** The Tournament's custom Template request (app.custom_template, members only): its status, or 'none'. 'unknown' when it could not be read. */
export async function customTemplateStatus(tournamentId: string): Promise<'none' | 'in_progress' | 'delivered' | 'unknown'> {
  try {
    const { data, error } = await supabase.schema('app').from('custom_template').select('status').eq('tournament_id', tournamentId).maybeSingle()
    if (error) return 'unknown'
    return data?.status === 'in_progress' || data?.status === 'delivered' ? data.status : 'none'
  } catch {
    return 'unknown'
  }
}
