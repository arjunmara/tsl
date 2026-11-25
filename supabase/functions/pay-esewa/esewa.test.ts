// deno test supabase/functions/pay-esewa. The signing vector and the sandbox merchant are eSewa's published ePay v2 test values.
import { dataValid, decide, effect, fetchStatus, redirectForm, rupees, sign, toPaisa } from './esewa.ts'

const eq = (a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} !== ${JSON.stringify(b)}`) }
const C = { productCode: 'EPAYTEST', secret: '8gBm/:&EnhH.1/q', env: 'test', appUrl: 'https://app.example.test/' }
const ID = '11111111-1111-4111-8111-111111111111'

Deno.test('signature matches eSewa sandbox test vector (checked against openssl)', async () => {
  const f = { total_amount: '100', transaction_uuid: '11-201-13', product_code: 'EPAYTEST' }
  eq(await sign(f, 'total_amount,transaction_uuid,product_code', C.secret), '5DZywcrTKD0gia/rsSMcrRHmJl+4Tbol6S+lWgdJ94E=')
})

Deno.test('paisa and rupees', () => {
  eq([rupees(500000), rupees(123456), rupees(5), rupees(1050)], ['5000', '1234.56', '0.05', '10.50'])
  eq([toPaisa('5000'), toPaisa('5,000.0'), toPaisa('1234.56'), toPaisa('0.05'), toPaisa('12.5'), toPaisa('x'), toPaisa(undefined)], [500000, 500000, 123456, 5, 1250, null, null])
})

Deno.test('redirect form is signed and points back to the app', async () => {
  const { url, fields } = await redirectForm({ id: ID, amount_paisa: 500000 }, C)
  eq(url, 'https://rc-epay.esewa.com.np/api/epay/main/v2/form')
  eq([fields.total_amount, fields.transaction_uuid, fields.product_code, fields.signed_field_names], ['5000', ID, 'EPAYTEST', 'total_amount,transaction_uuid,product_code'])
  eq(fields.success_url, `https://app.example.test/pay/return/esewa/${ID}`)
  eq(fields.failure_url, fields.success_url)
  eq(fields.signature, await sign(fields, fields.signed_field_names, C.secret))
  eq((await redirectForm({ id: ID, amount_paisa: 1 }, { ...C, env: 'live' })).url, 'https://epay.esewa.com.np/api/epay/main/v2/form')
})

Deno.test('data from the success URL is checked, never trusted', async () => {
  const d: Record<string, string> = { transaction_uuid: ID, total_amount: '5000', product_code: 'EPAYTEST', signed_field_names: 'total_amount,transaction_uuid,product_code' }
  d.signature = await sign(d, d.signed_field_names, C.secret)
  eq(await dataValid(btoa(JSON.stringify(d)), ID, C.secret), true)
  eq(await dataValid(btoa(JSON.stringify({ ...d, total_amount: '1' })), ID, C.secret), false)
  eq(await dataValid(btoa(JSON.stringify(d)), '22222222-2222-4222-8222-222222222222', C.secret), false)
  eq(await dataValid('not base64 json', ID, C.secret), false)
})

Deno.test('every status maps as the matrix says', () => {
  const ok = { status: 'COMPLETE', ref_id: '0001ABC', total_amount: '5000.0', transaction_uuid: ID, product_code: 'EPAYTEST' }
  eq(decide(ok, { id: ID }, C), { action: 'confirm', ref: '0001ABC', amountPaisa: 500000 })
  eq(decide({ ...ok, total_amount: '4000.0' }, { id: ID }, C), { action: 'confirm', ref: '0001ABC', amountPaisa: 400000 }) // the database rejects it
  eq(decide({ ...ok, ref_id: null }, { id: ID }, C).action, 'wait')
  eq(decide({ ...ok, total_amount: 'x' }, { id: ID }, C).action, 'wait')
  eq(decide({ ...ok, product_code: 'OTHER' }, { id: ID }, C).action, 'fail')
  eq(decide({ ...ok, transaction_uuid: 'other' }, { id: ID }, C).action, 'fail')
  for (const status of ['NOT_FOUND', 'CANCELED']) eq(decide({ status }, { id: ID }, C).action, 'fail')
  for (const status of ['FULL_REFUND', 'PARTIAL_REFUND']) eq(decide({ status }, { id: ID }, C).action, 'reverse')
  for (const status of ['PENDING', 'AMBIGUOUS', 'SOMETHING_NEW', undefined]) eq(decide({ status }, { id: ID }, C).action, 'wait')
})

Deno.test('status API: queried with the stored amount; network and HTTP errors throw', async () => {
  const real = globalThis.fetch
  try {
    let asked = ''
    globalThis.fetch = (u: string | URL | Request) => { asked = String(u); return Promise.resolve(Response.json({ status: 'PENDING' })) }
    eq((await fetchStatus({ id: ID, amount_paisa: 500000 }, C)).status, 'PENDING')
    eq(asked, `https://rc.esewa.com.np/api/epay/transaction/status/?product_code=EPAYTEST&total_amount=5000&transaction_uuid=${ID}`)
    globalThis.fetch = () => Promise.reject(new TypeError('network'))
    let threw = false
    await fetchStatus({ id: ID, amount_paisa: 500000 }, C).catch(() => { threw = true })
    eq(threw, true)
    globalThis.fetch = () => Promise.resolve(new Response('no', { status: 503 }))
    threw = false
    await fetchStatus({ id: ID, amount_paisa: 500000 }, C).catch(() => { threw = true })
    eq(threw, true)
  } finally {
    globalThis.fetch = real
  }
})

Deno.test('a refund reverses a confirmed payment and never revokes it', () => {
  const refund = decide({ status: 'FULL_REFUND' }, { id: ID }, C)
  eq(effect(refund, 'confirmed'), 'reverse')
  eq(effect(refund, 'pending'), 'fail')
  eq(effect(refund, 'reversed'), 'none')
  for (const status of ['COMPLETE', 'PENDING', 'CANCELED', 'NOT_FOUND']) eq(effect(decide({ status, ref_id: 'R', total_amount: '5000', transaction_uuid: ID, product_code: C.productCode }, { id: ID }, C), 'confirmed'), 'none')
})
