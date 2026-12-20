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

/** The email Brevo sends: plain text only, so names from the database need no escaping. */
export function message(tournament: string, season: number, link: string) {
  return {
    subject: `Register your team for ${tournament}`,
    textContent: `You're invited to register your team for ${tournament} Season ${season}.\n\n` +
      `Open this link, set your team's name, add your Players and Staff, then send it:\n${link}\n\n` +
      `If you weren't expecting this, ignore this email.`,
  }
}

/** Sends one email through Brevo's transactional API; true when Brevo accepted it. */
export async function sendBrevo(key: string, sender: string, to: string, m: { subject: string; textContent: string }): Promise<boolean> {
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': key, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ sender: { email: sender, name: 'Tamghas Super League' }, to: [{ email: to }], ...m }),
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) console.error('invite-team: Brevo answered', res.status, await res.text().catch(() => ''))
  return res.ok
}
