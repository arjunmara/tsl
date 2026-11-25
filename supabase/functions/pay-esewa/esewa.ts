// eSewa ePay v2: the only provider-specific code of Story 8.3. Pure helpers (no env, no database); index.ts wires them to the secrets and the
// payment-confirmed path. Amounts are integer paisa; rupees are only ever text.

const enc = new TextEncoder()

/** Base64 HMAC-SHA256 of the signed fields, as eSewa signs them: "name=value,name=value" in signed_field_names order. */
export async function sign(fields: Record<string, string>, signedFieldNames: string, secret: string): Promise<string> {
  const message = signedFieldNames.split(',').map((k) => `${k}=${fields[k]}`).join(',')
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)))
  return btoa(String.fromCharCode(...mac))
}

/** Paisa as rupees text: 500000 -> "5000", 123456 -> "1234.56". */
export function rupees(paisa: number): string {
  const whole = Math.floor(paisa / 100)
  const rest = paisa % 100
  return rest === 0 ? String(whole) : `${whole}.${String(rest).padStart(2, '0')}`
}

/** eSewa's rupee text ("5000", "5,000.0", "1234.56") as paisa, or null when it is not an amount. */
export function toPaisa(text: unknown): number | null {
  const m = /^(\d+)(?:\.(\d{1,2})0*)?$/.exec(String(text ?? '').replace(/,/g, '').trim())
  return m ? Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || 0) : null
}

export interface EsewaConfig { productCode: string; secret: string; env: string; appUrl: string }

const FORM = { test: 'https://rc-epay.esewa.com.np/api/epay/main/v2/form', live: 'https://epay.esewa.com.np/api/epay/main/v2/form' }
const STATUS = { test: 'https://rc.esewa.com.np/api/epay/transaction/status/', live: 'https://epay.esewa.com.np/api/epay/transaction/status/' }
const mode = (env: string) => (env === 'live' ? 'live' : 'test')

/** The ePay v2 form: the URL to post to and the signed fields. */
export async function redirectForm(pay: { id: string; amount_paisa: number }, c: EsewaConfig) {
  const back = `${c.appUrl.replace(/\/$/, '')}/pay/return/esewa/${pay.id}`
  const total = rupees(pay.amount_paisa)
  const signed = 'total_amount,transaction_uuid,product_code'
  const fields: Record<string, string> = {
    amount: total, tax_amount: '0', total_amount: total, transaction_uuid: pay.id, product_code: c.productCode,
    product_service_charge: '0', product_delivery_charge: '0', success_url: back, failure_url: back, signed_field_names: signed,
  }
  fields.signature = await sign(fields, signed, c.secret)
  return { url: FORM[mode(c.env)], fields }
}

/** Checks the `data` eSewa adds to the success URL (base64 JSON). It proves nothing about payment: the status API decides. */
export async function dataValid(data: string, paymentId: string, secret: string): Promise<boolean> {
  try {
    const d = JSON.parse(atob(data)) as Record<string, string>
    return d.transaction_uuid === paymentId && d.signature === await sign(d, d.signed_field_names, secret)
  } catch {
    return false
  }
}

export interface EsewaStatus { status?: string; ref_id?: string | null; total_amount?: unknown; transaction_uuid?: string; product_code?: string }

/** Asks eSewa's status API. Throws on a network error, a non-200 answer or an answer that is not JSON: the caller changes nothing then. */
export async function fetchStatus(pay: { id: string; amount_paisa: number }, c: EsewaConfig): Promise<EsewaStatus> {
  const q = new URLSearchParams({ product_code: c.productCode, total_amount: rupees(pay.amount_paisa), transaction_uuid: pay.id })
  const res = await fetch(`${STATUS[mode(c.env)]}?${q}`)
  if (!res.ok) throw new Error(`eSewa status ${res.status}`)
  return await res.json() as EsewaStatus
}

export type Decision =
  | { action: 'confirm'; ref: string; amountPaisa: number }
  | { action: 'fail'; reason: string }
  | { action: 'reverse'; reason: string }
  | { action: 'wait' }

/** What the status answer means for a payment. COMPLETE confirms (the database still compares the amount); a refund reverses; PENDING and AMBIGUOUS wait. */
export function decide(s: EsewaStatus, pay: { id: string }, c: Pick<EsewaConfig, 'productCode'>): Decision {
  switch (s.status) {
    case 'COMPLETE': {
      const amountPaisa = toPaisa(s.total_amount)
      if (s.transaction_uuid !== pay.id || s.product_code !== c.productCode) return { action: 'fail', reason: 'eSewa answer did not match the payment' }
      if (!s.ref_id || amountPaisa === null) return { action: 'wait' } // incomplete answer: ask again later
      return { action: 'confirm', ref: String(s.ref_id), amountPaisa }
    }
    case 'PENDING':
    case 'AMBIGUOUS':
      return { action: 'wait' }
    case 'NOT_FOUND':
    case 'CANCELED':
      return { action: 'fail', reason: `eSewa status ${s.status}` }
    case 'FULL_REFUND':
    case 'PARTIAL_REFUND': // a refund fails a payment that never confirmed and reverses one that did: the caller picks by the stored status
      return { action: 'reverse', reason: `eSewa ${s.status}` }
    default:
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
