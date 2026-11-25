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
