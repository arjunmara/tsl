// deno test supabase/functions/invite-team. Brevo is never called: fetch is mocked.
import { linkBase, message, sendBrevo, sha256Hex } from './invite.ts'

const eq = (a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} !== ${JSON.stringify(b)}`) }
const APP = 'https://tsl-eby.pages.dev/'

Deno.test('linkBase: the app and its previews keep their origin; anything else gets APP_URL', () => {
  eq(linkBase('https://tsl-eby.pages.dev', APP), 'https://tsl-eby.pages.dev')
  eq(linkBase('https://story-ft-11.tsl-eby.pages.dev', APP), 'https://story-ft-11.tsl-eby.pages.dev')
  eq(linkBase('https://evil.example', APP), 'https://tsl-eby.pages.dev')
  eq(linkBase('https://eviltsl-eby.pages.dev', APP), 'https://tsl-eby.pages.dev')
  eq(linkBase('http://story.tsl-eby.pages.dev', APP), 'https://tsl-eby.pages.dev')
  eq(linkBase(null, APP), 'https://tsl-eby.pages.dev')
  eq(linkBase('not a url', APP), 'https://tsl-eby.pages.dev')
})

Deno.test('sha256Hex matches the stored hash form', async () => {
  eq(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})

Deno.test('sendBrevo: api-key header, sender, recipient and text; false when Brevo refuses', async () => {
  const real = globalThis.fetch
  const err = console.error
  try {
    const calls: { url: string; init: RequestInit }[] = []
    let status = 201
    globalThis.fetch = (u: string | URL | Request, init?: RequestInit) => { calls.push({ url: String(u), init: init ?? {} }); return Promise.resolve(new Response('{}', { status })) }
    const m = message('Gulmi Cup', 1, 'https://tsl-eby.pages.dev/register#T')
    eq(await sendBrevo('K', 'club@gmail.com', 'ram@example.com', m), true)
    eq(calls[0].url, 'https://api.brevo.com/v3/smtp/email')
    eq((calls[0].init.headers as Record<string, string>)['api-key'], 'K')
    const b = JSON.parse(String(calls[0].init.body))
    eq(b.sender.email, 'club@gmail.com')
    eq(b.to, [{ email: 'ram@example.com' }])
    eq(b.subject, 'Register your team for Gulmi Cup')
    if (!b.textContent.includes('Season 1') || !b.textContent.includes('https://tsl-eby.pages.dev/register#T')) throw new Error('text')
    status = 401
    console.error = () => {}
    eq(await sendBrevo('K', 'club@gmail.com', 'ram@example.com', m), false)
  } finally {
    globalThis.fetch = real
    console.error = err
  }
})
