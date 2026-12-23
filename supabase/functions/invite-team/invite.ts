// Pure helpers for invite-team, with no Supabase import so `deno test` runs them alone.

export const TOKEN = /^[A-Za-z0-9_-]{43}$/
export const EMAIL = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]+$/

/** SHA-256 of the token as 64 lower-case hex, as the app's sha256Hex and the stored token_hash. */
export async function sha256Hex(text: string): Promise<string> {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('')
}

/**
 * Where the link points: the calling page's origin when it is APP_URL's host or a subdomain of it (Cloudflare branch previews,
 * <branch>.<project>.pages.dev), else APP_URL. Never any other site, so the email can't carry someone else's link.
 */
export function linkBase(origin: string | null, appUrl: string): string {
  const app = new URL(appUrl)
  try {
    const o = new URL(origin ?? '')
    if (o.protocol === 'https:' && (o.host === app.host || o.host.endsWith('.' + app.host))) return o.origin
  } catch { /* no or bad origin */ }
  return app.origin
}

/** The invite email: plain text only, so names from the database need no escaping. */
export function message(tournament: string, season: number, link: string) {
  return {
    from: tournament,
    subject: `Register your team for ${tournament}`,
    textContent: `You're invited to register your team for ${tournament} Season ${season}.\n\n` +
      `Open this link, set your team's name, add your Players and Staff, then send it:\n${link}\n\n` +
      `If you weren't expecting this, ignore this email.`,
  }
}

/**
 * Sends one email through the Organiser's Google Apps Script web app (apps-script.gs), which sends it from their own Gmail.
 * The manager sees the Tournament as the sender, and a reply goes to the Organiser who sent it (replyTo).
 * True when the script answered {ok: true}. The script runs on the POST; fetch follows Google's redirect to read its answer.
 */
export async function sendMail(url: string, secret: string, to: string, m: { from: string; subject: string; textContent: string }, replyTo?: string): Promise<boolean> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' }, // Apps Script reads e.postData.contents whatever the type
    body: JSON.stringify({ secret, to, subject: m.subject, body: m.textContent, from: m.from, replyTo }),
    signal: AbortSignal.timeout(15000),
  })
  const out = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null
  if (out?.ok !== true) console.error('invite-team: mail script answered', res.status, out?.error ?? '')
  return out?.ok === true
}
