import { scanOptional } from './squadProgress'
import { supabase } from './supabase'
import type { TeamStatus } from './teams'

/** One Team's row on the Teams chart (FT-19): what it has added so far. No document numbers or dates of birth are read. */
export type TeamProgress = {
  logo: boolean; phone: string | null; email: string | null; opened: boolean; note: string | null
  players: { id: string; name: string; shirt: number; document: boolean; toCheck: boolean }[]
  staff: number
  /** null: the Season has no rules to sign. */
  signed: boolean | null
  /** The last time a Player, Staff member, document or signature was added, or the link was opened. */
  lastAt: string | null
}
export type SeasonProgress = { min: number | null; max: number | null; teams: Record<string, TeamProgress> }

type Row = {
  id: string; status: TeamStatus; logo_path: string | null; contact_phone: string | null; contact_email: string | null; applied_contact: string | null; return_note: string | null
  season: { rules: string | null; starters: number | null; max_bench: number | null } | null
  registration_grant: { created_at: string }[] | null
  staff: { created_at: string }[] | null
  terms_acceptance: { terms: string; signed_at: string }[] | null
  squad_entry: { shirt_number: number; created_at: string; player: { id: string; name: string
    eligibility_record: { document_type: string; scan_name: string | null; scan_uploaded_at: string | null; verified_at: string | null; created_at: string }[] | null } | null }[] | null
}

/**
 * Every Team's progress in one read, by an Organiser's own membership; null when it can't be read. A document record counts only with its
 * type and number, which the filters check on the server so the numbers never travel.
 */
export async function seasonProgress(seasonId: string): Promise<SeasonProgress | null> {
  const record = 'squad_entry.player.eligibility_record'
  try {
    const { data, error } = await supabase.schema('app').from('team')
      .select('id, status, logo_path, contact_phone, contact_email, applied_contact, return_note, season(rules, starters, max_bench), registration_grant(created_at), staff(created_at), '
        + 'terms_acceptance(terms, signed_at), squad_entry(shirt_number, created_at, player(id, name, eligibility_record(document_type, scan_name, scan_uploaded_at, verified_at, created_at)))')
      .eq('season_id', seasonId).eq(`${record}.season_id`, seasonId).not(`${record}.document_type`, 'is', null).not(`${record}.document_number`, 'is', null)
      .order('signed_at', { referencedTable: 'terms_acceptance', ascending: false }).limit(1, { referencedTable: 'terms_acceptance' })
    if (error || !Array.isArray(data)) return null
    const rows = data as unknown as Row[]
    const s = rows[0]?.season
    const min = s?.starters ?? null
    return { min, max: min !== null && s?.max_bench != null ? min + s.max_bench : null, teams: Object.fromEntries(rows.map((r) => [r.id, progressOf(r)])) }
  } catch {
    return null
  }
}

function progressOf(r: Row): TeamProgress {
  const rules = r.season?.rules?.trim() ? r.season.rules : null
  const entries = [...(r.squad_entry ?? [])].sort((a, b) => a.shirt_number - b.shirt_number)
  // As submit_team: a scan is needed too, unless the document is an EMIS number, is verified or an Organiser sent the Team from its paper sheet.
  const paper = r.status === 'submitted' || r.status === 'approved'
  const at = [
    ...(r.registration_grant ?? []).map((x) => x.created_at), ...(r.staff ?? []).map((x) => x.created_at), ...(r.terms_acceptance ?? []).map((x) => x.signed_at),
    ...entries.flatMap((e) => [e.created_at, ...(e.player?.eligibility_record ?? []).flatMap((d) => [d.created_at, d.scan_uploaded_at])]),
  ].filter((x): x is string => !!x)
  return {
    logo: !!r.logo_path, phone: r.contact_phone ?? (r.applied_contact && !r.applied_contact.includes('@') ? r.applied_contact : null),
    email: r.contact_email ?? (r.applied_contact?.includes('@') ? r.applied_contact : null),
    opened: !!r.registration_grant?.length || !!r.applied_contact || !!entries.length, note: r.return_note,
    players: entries.flatMap((e) => {
      const d = e.player?.eligibility_record?.[0]
      return e.player ? [{ id: e.player.id, name: e.player.name, shirt: e.shirt_number, document: !!d && (scanOptional(d.document_type) || !!d.scan_name || !!d.verified_at || paper), toCheck: !!d && !d.verified_at }] : []
    }),
    staff: r.staff?.length ?? 0,
    signed: rules === null ? null : r.terms_acceptance?.[0]?.terms === rules,
    lastAt: at.reduce<string | null>((a, b) => (a && Date.parse(a) >= Date.parse(b) ? a : b), null),
  }
}

/** A Team not read yet (just added, or added while offline): nothing in it. */
export const emptyProgress: TeamProgress = { logo: false, phone: null, email: null, opened: false, note: null, players: [], staff: 0, signed: null, lastAt: null }

const people = (n: number) => `${n} more ${n === 1 ? 'Player' : 'Players'}`
export const shortOf = (p: TeamProgress, min: number | null) => Math.max(0, Math.max(min ?? 1, 1) - p.players.length)
export const overBy = (p: TeamProgress, max: number | null) => (max === null ? 0 : Math.max(0, p.players.length - max))

/** What the Team must still do before it can be sent, shortest words: the same rules as submit_team (Staff is optional). */
export function needsOf(p: TeamProgress, min: number | null, max: number | null): string[] {
  const docs = p.players.filter((x) => !x.document).length
  return [
    !p.logo && 'Logo', !p.phone && !p.email && 'Contact', shortOf(p, min) > 0 && people(shortOf(p, min)), overBy(p, max) > 0 && `${overBy(p, max)} too many Players`,
    docs > 0 && `${docs} ${docs === 1 ? 'document' : 'documents'}`, p.signed === false && 'Sign the rules',
  ].filter((x): x is string => !!x)
}

const list = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`)

/** The message to a Team's manager, written from what is missing. closes: the closing day in words, null once it has passed; url: its link when this device has it. */
export function managerMessage(name: string, p: TeamProgress, min: number | null, max: number | null, closes: string | null, url: string | null): string {
  const missing = p.players.filter((x) => !x.document).map((x) => x.name)
  const short = shortOf(p, min)
  const over = overBy(p, max)
  const needs = [
    !p.logo && 'the Team logo', !p.phone && !p.email && 'a phone number or an email', short > 0 && people(short),
    missing.length > 0 && `${missing.length === 1 ? 'a document' : 'documents'} for ${list(missing.length > 4 ? [...missing.slice(0, 3), `${missing.length - 3} more Players`] : missing)}`,
    p.signed === false && 'your signature on the rules',
  ].filter((x): x is string => !!x)
  return [
    !p.opened ? `${name}'s Registration link hasn't been opened yet. Open it to add your Players.`
      : needs.length ? `${name} still needs ${list(needs)}.` : over ? '' : `${name} has everything it needs. Open your form and send it for review.`,
    over > 0 && `${name} has ${over} too many Players.`,
    p.note && `Organiser's note: ${p.note}`,
    closes && `Registration closes ${closes}.`,
    url ? `Your form: ${url}` : p.opened && 'Use your Registration link to open your form.',
  ].filter(Boolean).join(' ')
}

/** A phone number as wa.me needs it: with a country code. A Nepali mobile gets 977; any other number without + is not guessed at (null). */
export function waNumber(phone: string | null): string | null {
  if (!phone) return null
  const d = phone.replace(/\D/g, '')
  if (phone.trim().startsWith('+')) return d
  if (d.startsWith('00')) return d.slice(2)
  return /^9[678]\d{8}$/.test(d) ? `977${d}` : /^9779[678]\d{8}$/.test(d) ? d : null
}
