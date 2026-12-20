// invite-team (FT-11): emails a Team manager their Registration link through Brevo. Deployed with --no-verify-jwt (see app/README.md).
// - GET /configured: {configured} is whether the secrets are set.
// - POST /send {token, email}: needs the caller's JWT. The token must hash to a live Registration link the caller can read (RLS: that
//   Tournament's Organisers only), so only an Organiser can send, and only a real link of theirs. The text is fixed here; the token is
//   never stored. ponytail: no per-Organiser rate limit, Brevo's 300/day caps it; add one if anyone abuses it.
// Secrets: BREVO_API_KEY, BREVO_SENDER (a sender address verified in Brevo), APP_URL.
import { createClient } from 'jsr:@supabase/supabase-js@2'
import { EMAIL, linkBase, message, sendBrevo, sha256Hex, TOKEN } from './invite.ts'

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type, apikey', 'access-control-allow-methods': 'GET, POST, OPTIONS' }
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS })

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  const route = new URL(req.url).pathname.split('/').pop()
  const key = Deno.env.get('BREVO_API_KEY') ?? '', sender = Deno.env.get('BREVO_SENDER') ?? '', appUrl = Deno.env.get('APP_URL') ?? ''
  if (route === 'configured') return json({ configured: !!key && !!sender && !!appUrl })
  if (route !== 'send') return json({ ok: false, code: 'not_found' }, 404)
  if (req.method !== 'POST') return json({ ok: false, code: 'method' }, 405)
  if (!key || !sender || !appUrl) return json({ ok: false, code: 'not_configured' }, 500)
  const body = await req.json().catch(() => ({})) as { token?: unknown; email?: unknown }
  const token = String(body.token ?? ''), email = String(body.email ?? '').trim().toLowerCase()
  if (!TOKEN.test(token) || !EMAIL.test(email) || email.length > 254) return json({ ok: false, code: 'bad_request' }, 400)

  const user = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: req.headers.get('authorization') ?? '' } }, auth: { persistSession: false },
  })
  const { data: link } = await user.schema('app').from('registration_link')
    .select('id, team:team_id(season:season_id(number, tournament:tournament_id(name)))')
    .eq('token_hash', await sha256Hex(token)).is('revoked_at', null).maybeSingle()
  const season = (link?.team as { season?: { number: number; tournament: { name: string } } } | null)?.season
  if (!season) return json({ ok: false, code: 'not_found' }, 404)

  const m = message(season.tournament.name, season.number, `${linkBase(req.headers.get('origin'), appUrl)}/register#${token}`)
  try {
    return (await sendBrevo(key, sender, email, m)) ? json({ ok: true }) : json({ ok: false, code: 'provider_refused' }, 502)
  } catch (e) {
    console.error('invite-team: Brevo not reachable', (e as Error).message)
    return json({ ok: false, code: 'provider_unreachable' }, 502)
  }
})
