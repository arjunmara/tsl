// deno test supabase/functions/pay-khalti. Khalti is never called: fetch is mocked.
import { decide, effect, envValid, initiate, KhaltiError, lookup, returnUrl } from './khalti.ts'

const eq = (a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} !== ${JSON.stringify(b)}`) }
const C = { secret: 'test-secret', env: 'test', appUrl: 'https://app.example.test/' }
const ID = '11111111-1111-4111-8111-111111111111'
const PAY = { id: ID, amount_paisa: 500000 }

Deno.test('initiate: paisa amount, order id, return route, Key auth, test host; live host for live', async () => {
  const real = globalThis.fetch
  try {
    const calls: { url: string; init: RequestInit }[] = []
    globalThis.fetch = (u: string | URL | Request, init?: RequestInit) => { calls.push({ url: String(u), init: init ?? {} }); return Promise.resolve(Response.json({ pidx: 'P1', payment_url: 'https://test-pay.khalti.com/?pidx=P1' })) }
    eq(await initiate(PAY, C), { pidx: 'P1', url: 'https://test-pay.khalti.com/?pidx=P1' })
    eq(calls[0].url, 'https://dev.khalti.com/api/v2/epayment/initiate/')
    eq((calls[0].init.headers as Record<string, string>).authorization, 'Key test-secret')
    const b = JSON.parse(String(calls[0].init.body))
    eq([b.amount, b.purchase_order_id, b.return_url], [500000, ID, `https://app.example.test/pay/return/khalti/${ID}`])
    eq(returnUrl(PAY, C), b.return_url)
    await initiate(PAY, { ...C, env: 'live' })
    eq(calls[1].url, 'https://khalti.com/api/v2/epayment/initiate/')
    globalThis.fetch = () => Promise.resolve(Response.json({ pidx: 'P1' }))
    let threw = false
    await initiate(PAY, C).catch(() => { threw = true })
    eq(threw, true) // no payment_url
  } finally {
    globalThis.fetch = real
  }
})

Deno.test('lookup: posts the pidx; network and HTTP errors throw', async () => {
  const real = globalThis.fetch
  try {
    let asked = ''
    let sent = ''
    globalThis.fetch = (u: string | URL | Request, init?: RequestInit) => { asked = String(u); sent = String(init?.body); return Promise.resolve(Response.json({ pidx: 'P1', status: 'Pending' })) }
    eq((await lookup('P1', C)).status, 'Pending')
    eq([asked, sent], ['https://dev.khalti.com/api/v2/epayment/lookup/', '{"pidx":"P1"}'])
    for (const f of [() => Promise.reject(new TypeError('network')), () => Promise.resolve(new Response('no', { status: 503 }))]) {
      globalThis.fetch = f
      let threw = false
      await lookup('P1', C).catch(() => { threw = true })
      eq(threw, true)
    }
  } finally {
    globalThis.fetch = real
  }
})

Deno.test('every status maps as the matrix says', () => {
  const ok = { pidx: 'P1', status: 'Completed', total_amount: 500000 }
  eq(decide(ok, PAY, 'P1'), { action: 'confirm', ref: 'P1', amountPaisa: 500000 })
  eq(decide({ ...ok, total_amount: 400000 }, PAY, 'P1').action, 'fail') // wrong amount
  eq(decide({ ...ok, pidx: 'other' }, PAY, 'P1').action, 'fail')
  eq(decide({ ...ok, total_amount: '500000' }, PAY, 'P1'), { action: 'confirm', ref: 'P1', amountPaisa: 500000 }) // numeric string
  eq(decide({ ...ok, total_amount: '400000' }, PAY, 'P1').action, 'fail')
  eq(decide({ ...ok, total_amount: 'abc' }, PAY, 'P1').action, 'wait')
  eq(decide({ ...ok, total_amount: '' }, PAY, 'P1').action, 'wait')
  eq(decide({ ...ok, total_amount: undefined }, PAY, 'P1').action, 'wait')
  for (const status of ['User canceled', 'Expired']) eq(decide({ status, pidx: 'P1' }, PAY, 'P1').action, 'fail')
  for (const status of ['Refunded', 'Partially Refunded']) eq(decide({ status, pidx: 'P1' }, PAY, 'P1').action, 'reverse')
  for (const status of ['Pending', 'Initiated', 'SOMETHING_NEW', undefined]) eq(decide({ status, pidx: 'P1' }, PAY, 'P1').action, 'wait')
})

Deno.test('KHALTI_ENV must be exactly test or live', () => {
  eq(['test', 'live', 'Live', 'prod', ''].map(envValid), [true, true, false, false, false])
})

Deno.test('a Khalti 4xx throws a KhaltiError with its status (the caller fails the payment); 5xx too (the caller says unreachable)', async () => {
  const real = globalThis.fetch
  try {
    for (const status of [404, 400, 503]) {
      globalThis.fetch = () => Promise.resolve(new Response('no', { status }))
      let got = 0
      await lookup('P1', C).catch((e) => { if (e instanceof KhaltiError) got = e.status })
      eq(got, status)
    }
  } finally {
    globalThis.fetch = real
  }
})

Deno.test('a refund reverses a confirmed payment and never revokes it', () => {
  const refund = decide({ status: 'Refunded', pidx: 'P1' }, PAY, 'P1')
  eq(effect(refund, 'confirmed'), 'reverse')
  eq(effect(refund, 'pending'), 'fail')
  eq(effect(refund, 'reversed'), 'none')
  for (const status of ['Completed', 'Pending', 'User canceled', 'Expired']) eq(effect(decide({ status, pidx: 'P1', total_amount: 500000 }, PAY, 'P1'), 'confirmed'), 'none')
})
