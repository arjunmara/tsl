// deno test supabase/functions/invite-team. The mail script is never called: fetch is mocked.
import { linkBase, message, sendMail, sha256Hex } from './invite.ts'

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

Deno.test('sendMail: posts secret, recipient, subject and text to the script; false unless it answers ok', async () => {
  const real = globalThis.fetch
  const err = console.error
  try {
    const calls: { url: string; init: RequestInit }[] = []
    let answer: unknown = { ok: true }
    globalThis.fetch = (u: string | URL | Request, init?: RequestInit) => { calls.push({ url: String(u), init: init ?? {} }); return Promise.resolve(Response.json(answer)) }
    const m = message('Gulmi Cup', 1, 'https://tsl-eby.pages.dev/register#T')
    eq(await sendMail('https://script.google.com/macros/s/X/exec', 'S', 'ram@example.com', m, 'sita@example.com'), true)
    eq(calls[0].url, 'https://script.google.com/macros/s/X/exec')
    eq(calls[0].init.method, 'POST')
    const b = JSON.parse(String(calls[0].init.body))
    eq([b.secret, b.to, b.subject], ['S', 'ram@example.com', 'Register your team for Gulmi Cup'])
    eq([b.from, b.replyTo], ['Gulmi Cup', 'sita@example.com'])
    if (!b.body.includes('Season 1') || !b.body.includes('https://tsl-eby.pages.dev/register#T')) throw new Error('text')
    console.error = () => {}
    answer = { ok: false, error: 'bad secret' }
    eq(await sendMail('https://script.google.com/macros/s/X/exec', 'S', 'ram@example.com', m), false)
    globalThis.fetch = () => Promise.resolve(new Response('<html>Sign in</html>', { status: 200 }))
    eq(await sendMail('https://script.google.com/macros/s/X/exec', 'S', 'ram@example.com', m), false)
  } finally {
    globalThis.fetch = real
    console.error = err
  }
})
