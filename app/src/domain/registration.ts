import { t } from '../lang'
import { noteVersion } from '../outbox'
import { serverNow } from './clock'
import { runCommand, type CommandResult, type OutboxEntry } from './commands'
import { inZone } from './format'
import { supabase } from './supabase'
import { newLink } from './teamCode'
import { formStatus, type SquadState, type TeamStatus } from './teams'
import type { SeasonStatus } from './tournaments'
import type { ExistingTeam } from './teamCsv'

// The Registration link form (Story 2.2): the Team a redeemed link's grant is for, and the Season facts its banner needs.
export type RegistrationTeam = {
  id: string; tournamentId: string; name: string; code: string; kitColour: string | null; status: TeamStatus; version: number
  /** The Organiser's note while the Team is returned (Story 2.8); absent in a copy kept before it. */
  returnNote?: string | null
  /** The link is open through this day for this reason, even after the deadline (Story 2.9). */
  reopenedUntil?: string | null; reopenReason?: string | null
  /** The logo in the public team-logos bucket and the Team's contacts (FT-17); absent in a copy kept before them. logoBlob: picked here, still to send. */
  logoPath?: string | null; logoBlob?: Blob | null; phone?: string | null; email?: string | null
}
/** Eligibility documents a Player can prove eligibility with, and their words. */
export const DOCUMENT_TYPES = [
  ['emis', 'EMIS number'], ['birth_certificate', 'Birth certificate'], ['citizenship', 'Citizenship'], ['passport', 'Passport'],
] as const
export type DocumentType = (typeof DOCUMENT_TYPES)[number][0]
export const documentLabel = (type: string | null) => t(DOCUMENT_TYPES.find(([k]) => k === type)?.[1] ?? '')
/** The private bucket for document scans: the Team manager may add a scan but never read one (Story 2.4). */
export const scanBucket = 'eligibility-scans'
/**
 * A Player's Eligibility proof for the Season as the Team manager sees it: the scan only by its file name, never the
 * scan itself. version: the record's (edit_eligibility, verify_eligibility). scanPath / uploadedAt: only in an Organiser's
 * read (Story 2.7), for the scan viewer.
 */
export type Eligibility = {
  id: string; documentType: DocumentType | null; documentNumber: string; scanName: string | null; verified: boolean; version: number
  scanPath?: string | null; uploadedAt?: string | null
}
/** The private bucket for Player and Staff photos, fenced by Tournament (Story 2.5). */
export const photoBucket = 'player-photos'
/** A stored photo: cutout false = kept with its background. url: signed for an hour (null offline or still queued). */
export type Photo = { path: string; cutout: boolean; url: string | null }
/** A Player in this Team's Squad with their Photo consent and Eligibility proof for its Season. version: the Player card's (edit_player). */
/** A Player's positions (FT-11), in the order they are shown; a Player may have several. */
export const POSITIONS = [['GK', 'Goalkeeper'], ['DF', 'Defender'], ['MF', 'Midfielder'], ['FW', 'Forward']] as const
export type Position = (typeof POSITIONS)[number][0]

export type SquadPlayer = {
  id: string; name: string; shirtNumber: number | null; dateOfBirth: string; consent: boolean; givenBy: string | null; namePublic: boolean; version: number
  eligibility: Eligibility | null; photo: Photo | null
  /** The positions the Player plays for this Team (FT-11), in POSITIONS order; [] when none are set. */
  positions: Position[]
  /** A pending "same person as an earlier Player" suggestion (the earlier Player's id); the Organiser answers it at review (Story 6.3). */
  sameAs?: string | null
}
export type StaffMember = { id: string; name: string; role: string; version: number; photo: Photo | null }
/** The Season's photo-consent statement and Line-up rules (null: not set). */
export type SquadRules = { consentStatement: string; starters: number | null; maxBench: number | null; staffRoles: string[]; terms: string }
/** The private bucket for signature PNGs: the Team manager may add one and read their own Team's; Organisers read all (FT-10). */
export const signatureBucket = 'registration-signatures'
/** The Team's latest signed agreement to the Season's rules: who, when, the rules they signed and the signature PNG's path. */
export type Acceptance = { signerName: string; signedAt: string; terms: string; signaturePath: string }
export type RegistrationForm = {
  team: RegistrationTeam; tournamentName: string; seasonNumber: number; seasonStatus: SeasonStatus; deadline: string | null
  rules: SquadRules; players: SquadPlayer[]; staff: StaffMember[]
  /** null: never signed (a paper Team, or not yet). */
  acceptance?: Acceptance | null
  /** Read by an Organiser of the Tournament (teamForm): the scan viewer and "Mark verified" show. */
  organiser?: boolean
}

/** Redeems the link's token for this page's anonymous session (the server hashes it). link_dead: revoked, replaced or unknown. */
export const redeem = (token: string): Promise<CommandResult> => runCommand('redeem_registration_link', { token })

/** What the Season's open sign-up link shows before a Team registers itself (FT-12). */
export type ApplyInfo = { tournament: string; season: number; deadline: string | null; open: boolean }
/** Reads the sign-up link; info is null for a wrong key or a link the Organiser turned off. Needs no session. */
export async function applyInfo(key: string): Promise<{ info: ApplyInfo | null } | { code: 'offline' }> {
  try {
    const { data, error } = await supabase.schema('app').rpc('apply_info', { p_key: key })
    return error ? { code: 'offline' } : { info: (data as ApplyInfo | null) ?? null }
  } catch {
    return { code: 'offline' }
  }
}

/** One try at registering a Team: its ids and its new Registration link, made once so a resend after a lost answer is the same command. */
export type Application = { commandId: string; teamId: string; linkId: string; token: string; hash: string; name: string; contact: string; email?: string }
export const newApplication = async (name: string, contact: string, email: string): Promise<Application> =>
  ({ commandId: crypto.randomUUID(), teamId: crypto.randomUUID(), linkId: crypto.randomUUID(), name, contact, email, ...(await newLink()) })
/** Registers the Team through the sign-up link (this page's anonymous session); only the link's hash is sent. */
export const applyTeam = (key: string, a: Application): Promise<CommandResult> =>
  runCommand('apply_team', { key, team_id: a.teamId, name: a.name, contact: a.contact || null, email: a.email || null, link_id: a.linkId, token_hash: a.hash }, a.commandId)

// The Teams this phone registered through a sign-up link, with their tokens: the only copy of each Team's link until its manager saves it.
export type Applied = { name: string; token: string }
const appliedKey = (key: string) => `tsl-applied:${key}`
export function appliedHere(key: string): Applied[] {
  try {
    const kept = JSON.parse(localStorage.getItem(appliedKey(key)) ?? '[]') as Applied[]
    return Array.isArray(kept) ? kept : []
  } catch {
    return []
  }
}
/** The try this phone was sending when the page last closed, if it never got a final answer. */
export function keptDraft(key: string): Application | null {
  try {
    const d = JSON.parse(localStorage.getItem(`tsl-apply-draft:${key}`) ?? 'null') as Application | null
    return d && typeof d.token === 'string' && typeof d.commandId === 'string' ? d : null
  } catch {
    return null
  }
}
/** Keeps (or with null, forgets) the try in hand. */
export function keepDraft(key: string, d: Application | null) {
  try {
    if (d) localStorage.setItem(`tsl-apply-draft:${key}`, JSON.stringify(d))
    else localStorage.removeItem(`tsl-apply-draft:${key}`)
  } catch {
    // Blocked storage: the try then lasts until the page closes.
  }
}
export function keepApplied(key: string, a: Applied) {
  try {
    localStorage.setItem(appliedKey(key), JSON.stringify([...appliedHere(key), a]))
  } catch {
    // Blocked storage: the "Save my Team's link" step is then the only copy.
  }
}

// The last form read, kept on the device with the hash of the link it was read through: offline, that link shows it.
const formKey = 'tsl-register-form'
type Kept = { hash: string; form: RegistrationForm }

/**
 * The form for this session's grant. No row (the grant's link was revoked or replaced) is link_dead. Offline, the last
 * read through this same link; else { code }. The Team's version becomes its edits' base.
 */
export async function registrationForm(hash: string): Promise<{ form: RegistrationForm } | { code: 'link_dead' | 'offline' | 'unknown' }> {
  const kept = () => {
    try {
      const k = JSON.parse(localStorage.getItem(formKey) ?? 'null') as Kept | null
      // A copy kept before Story 2.3 has no Squad, and before 2.4 no Eligibility: shown with none.
      if (k?.hash === hash && k.form?.team) return { form: { ...k.form, rules: k.form.rules ?? NO_RULES,
        players: (k.form.players ?? []).map((p) => ({ ...p, eligibility: p.eligibility ?? null, photo: p.photo ?? null })),
        staff: (k.form.staff ?? []).map((x) => ({ ...x, photo: x.photo ?? null })) } }
    } catch {
      // Blocked or bad storage: nothing kept.
    }
    return { code: 'offline' as const }
  }
  try {
    const app = supabase.schema('app')
    const [t, f, ru, tm, sq, st, el, ac] = await Promise.all([
      app.from('team').select('id, tournament_id, name, code, kit_colour, status, squad_state, return_note, reopened_until, reopen_reason, version, logo_path, contact_phone, contact_email').limit(2),
      app.rpc('registration_form'),
      app.rpc('registration_rules'),
      app.rpc('registration_terms'),
      app.from('squad_entry').select('team_id, shirt_number, positions, player(id, name, date_of_birth, version, photo_path, is_cutout, same_as, photo_consent(consent_given, given_by, name_public, name_given_by))')
        .order('shirt_number'),
      app.from('staff').select('team_id, id, name, role, version, photo_path, is_cutout').order('created_at').order('id'),
      app.rpc('registration_eligibility'),
      app.from('terms_acceptance').select(ACCEPTANCE_COLUMNS).order('signed_at', { ascending: false }).limit(1),
    ])
    const all = [t, f, ru, tm, sq, st, el, ac]
    if (all.some((x) => x.error)) return all.some((x) => x.error && x.status === 0) || !navigator.onLine ? kept() : { code: 'unknown' }
    const row = (t.data ?? [])[0] as {
      id: string; tournament_id: string; name: string; code: string; kit_colour: string | null; status: TeamStatus; squad_state?: SquadState; return_note: string | null; logo_path?: string | null; contact_phone?: string | null; contact_email?: string | null
      reopened_until: string | null; reopen_reason: string | null; version: number
    } | undefined
    const s = ((f.data ?? []) as { tournament_name: string; season_number: number; season_status: SeasonStatus; registration_deadline: string | null }[])[0]
    if (!row || !s || (t.data ?? []).length > 1) {
      forgetForm()
      return { code: 'link_dead' }
    }
    const form: RegistrationForm = {
      team: { id: row.id, tournamentId: row.tournament_id, name: row.name, code: row.code, kitColour: row.kit_colour, status: formStatus(row.status, row.squad_state, row.return_note), returnNote: row.return_note,
        reopenedUntil: row.reopened_until, reopenReason: row.reopen_reason, version: row.version, logoPath: row.logo_path ?? null, phone: row.contact_phone ?? null, email: row.contact_email ?? null },
      tournamentName: s.tournament_name, seasonNumber: s.season_number, seasonStatus: s.season_status, deadline: s.registration_deadline,
      // RLS already limits the grant to its Team; the filter keeps any other Team's rows out of this form regardless.
      rules: rulesFrom([{ ...((ru.data ?? []) as object[])[0], ...((tm.data ?? []) as object[])[0] }]), acceptance: acceptanceFrom(ac.data), players: withEligibility(((sq.data ?? []) as unknown as EntryRow[]).filter((e) => e.team_id === row.id)
        .flatMap(playerFrom), el.data),
      staff: ((st.data ?? []) as StaffRow[]).filter((x) => x.team_id === row.id)
        .map(({ id, name, role, version, photo_path, is_cutout }) => ({ id, name, role, version, photo: photoFrom(photo_path, is_cutout) })),
    }
    await signPhotos([...form.players, ...form.staff])
    const records = form.players.flatMap((p) => (p.eligibility ? [p.eligibility] : []))
    await Promise.all([row, ...form.players, ...form.staff, ...records].map((x) => noteVersion(x.id, x.version)))
    try {
      // Once closed the form never shows a contact, date of birth, document number or scan file name, so this phone stops keeping them.
      // Signed photo URLs expire within the hour, so none is kept.
      const unsigned = { ...form, players: form.players.map((p) => ({ ...p, photo: p.photo && { ...p.photo, url: null } })),
        staff: form.staff.map((x) => ({ ...x, photo: x.photo && { ...x.photo, url: null } })) }
      const keep = registrationClosed(form) ? { ...unsigned, team: { ...unsigned.team, phone: null, email: null }, players: unsigned.players.map((p) => ({ ...p, dateOfBirth: '',
        eligibility: p.eligibility && { ...p.eligibility, documentNumber: '', scanName: null } })) } : unsigned
      localStorage.setItem(formKey, JSON.stringify({ hash, form: keep } satisfies Kept))
    } catch {
      // Storage full or blocked: only the offline fallback is lost.
    }
    return { form }
  } catch {
    return kept()
  }
}

/**
 * The same form read by an Organiser of the Team's Tournament (Story 2.6), straight from the tables their membership
 * reads. Not kept on the device: offline it's { code: 'offline' }. missing: no such Team in this Season for this user.
 */
export async function teamForm(seasonId: string, teamId: string): Promise<{ form: RegistrationForm } | { code: 'missing' | 'offline' | 'unknown' }> {
  try {
    const app = supabase.schema('app')
    const [t, sq, st, el, ac] = await Promise.all([
      app.from('team').select('id, tournament_id, name, code, kit_colour, status, squad_state, return_note, reopened_until, reopen_reason, version, logo_path, contact_phone, contact_email, tournament(name), '
        + 'season(number, status, registration_deadline, photo_consent, rules, starters, max_bench, staff_roles)').eq('season_id', seasonId).eq('id', teamId),
      app.from('squad_entry').select('team_id, shirt_number, positions, player(id, name, date_of_birth, version, photo_path, is_cutout, same_as, photo_consent(season_id, consent_given, given_by, name_public, name_given_by))')
        .eq('team_id', teamId).order('shirt_number'),
      app.from('staff').select('team_id, id, name, role, version, photo_path, is_cutout').eq('team_id', teamId).order('created_at').order('id'),
      app.from('eligibility_record').select('id, player_id, document_type, document_number, scan_name, scan_path, scan_uploaded_at, verified_at, version').eq('season_id', seasonId),
      app.from('terms_acceptance').select(ACCEPTANCE_COLUMNS).eq('team_id', teamId).order('signed_at', { ascending: false }).limit(1),
    ])
    const all = [t, sq, st, el, ac]
    if (all.some((x) => x.error)) return { code: all.some((x) => x.error && x.status === 0) || !navigator.onLine ? 'offline' : 'unknown' }
    type TeamRow = {
      id: string; tournament_id: string; name: string; code: string; kit_colour: string | null; status: TeamStatus; squad_state?: SquadState; return_note: string | null; logo_path?: string | null; contact_phone?: string | null; contact_email?: string | null
      reopened_until: string | null; reopen_reason: string | null; version: number
      tournament: { name: string } | null
      season: { number: number; status: SeasonStatus; registration_deadline: string | null; photo_consent: string | null; rules: string | null; starters: number | null
        max_bench: number | null; staff_roles: string[] | null } | null
    }
    const row = (Array.isArray(t.data) ? t.data as unknown as TeamRow[] : []).find((x) => x.id === teamId)
    if (!row?.season) return { code: 'missing' }
    const s = row.season
    // Consent is per Season: only this Season's row counts.
    const entries = (Array.isArray(sq.data) ? sq.data as unknown as EntryRow[] : []).filter((e) => e.team_id === teamId)
      .map((e) => (e.player ? { ...e, player: { ...e.player, photo_consent: (e.player.photo_consent ?? [])
        .filter((c) => (c as { season_id?: string }).season_id === seasonId) } } : e))
    const records = (Array.isArray(el.data) ? el.data as { verified_at: string | null }[] : []).map((r) => ({ ...r, verified: !!r.verified_at }))
    const form: RegistrationForm = {
      team: { id: row.id, tournamentId: row.tournament_id, name: row.name, code: row.code, kitColour: row.kit_colour, status: formStatus(row.status, row.squad_state, row.return_note), returnNote: row.return_note,
        reopenedUntil: row.reopened_until, reopenReason: row.reopen_reason, version: row.version, logoPath: row.logo_path ?? null, phone: row.contact_phone ?? null, email: row.contact_email ?? null },
      tournamentName: row.tournament?.name ?? '', seasonNumber: s.number, seasonStatus: s.status, deadline: s.registration_deadline,
      rules: rulesFrom([{ consent_statement: s.photo_consent, starters: s.starters, max_bench: s.max_bench, staff_roles: s.staff_roles, rules: s.rules }]),
      acceptance: acceptanceFrom(ac.data),
      players: withEligibility(entries.flatMap(playerFrom), records),
      staff: (Array.isArray(st.data) ? st.data as StaffRow[] : []).filter((x) => x.team_id === teamId)
        .map(({ id, name, role, version, photo_path, is_cutout }) => ({ id, name, role, version, photo: photoFrom(photo_path, is_cutout) })),
      organiser: true,
    }
    await signPhotos([...form.players, ...form.staff])
    const eligibility = form.players.flatMap((p) => (p.eligibility ? [p.eligibility] : []))
    await Promise.all([form.team, ...form.players, ...form.staff, ...eligibility].map((x) => noteVersion(x.id, x.version)))
    return { form }
  } catch {
    return { code: navigator.onLine ? 'unknown' : 'offline' }
  }
}

/** Forgets the kept form (the link no longer works). */
export function forgetForm() {
  try {
    localStorage.removeItem(formKey)
  } catch {
    // Blocked storage: nothing kept anyway.
  }
}

/** The Team with this session's pending edit_team changes laid over, in order. */
export function overlayTeam(team: RegistrationTeam, queued: OutboxEntry[]): RegistrationTeam {
  const t = { ...team }
  for (const { name, args: a, upload } of queued) {
    if (name === 'set_team_profile' && a.team_id === t.id) {
      if (typeof a.logo_path === 'string') Object.assign(t, { logoPath: a.logo_path, logoBlob: upload?.path === a.logo_path ? upload.blob : null })
      if (typeof a.phone === 'string') t.phone = a.phone || null
      if (typeof a.email === 'string') t.email = a.email || null
    }
    if (name !== 'edit_team' || a.team_id !== t.id) continue
    if (typeof a.name === 'string') t.name = a.name
    if (typeof a.code === 'string') t.code = a.code
    if (typeof a.kit_colour === 'string') t.kitColour = a.kit_colour
  }
  return t
}

/** The link's last open day: the deadline, or the Team's reopen date if later (Story 2.9). null: no deadline. */
export const lastOpenDay = (f: RegistrationForm): string | null => {
  const r = f.team.reopenedUntil
  return f.deadline && r && r > f.deadline ? r : f.deadline
}
/** When the link closes: the end of its last open day in Asia/Kathmandu (+05:45, no daylight saving), in ms. */
export const closesAt = (f: RegistrationForm): number | null => {
  const day = lastOpenDay(f)
  return day ? Date.parse(`${day}T00:00:00+05:45`) + 86_400_000 : null
}
/** True while the Team's link is reopened past the deadline. */
export const reopened = (f: RegistrationForm) => !!f.team.reopenReason && lastOpenDay(f) !== f.deadline
/**
 * Read-only once the Season has started, or once the link closes by the server-corrected clock. The server decides
 * the same in app.season_allows, counting a queued change by when it was made, within its grace window.
 */
export const registrationClosed = (f: RegistrationForm, now = serverNow().getTime()) => {
  const end = closesAt(f)
  return !(f.seasonStatus === 'setup' || f.seasonStatus === 'registration') || (end !== null && now >= end)
}

type StaffRow = { team_id: string; id: string; name: string; role: string; version: number; photo_path: string | null; is_cutout: boolean | null }
const photoFrom = (path: string | null, cutout: boolean | null): Photo | null => (path ? { path, cutout: !!cutout, url: null } : null)
/** Signs each stored photo's URL in one call (an hour); on failure the photos show without a picture. */
async function signPhotos(people: { photo: Photo | null }[]) {
  const photos = people.flatMap((p) => (p.photo ? [p.photo] : []))
  if (!photos.length) return
  try {
    const { data } = await supabase.storage.from(photoBucket).createSignedUrls(photos.map((p) => p.path), 3600)
    for (const p of photos) p.url = data?.find((d) => d.path === p.path)?.signedUrl ?? null
  } catch {
    // Unreachable: no pictures this time.
  }
}
type EntryRow = { team_id: string; shirt_number: number | null; positions?: Position[] | null; player: { id: string; name: string; date_of_birth: string | null; version: number
  photo_path: string | null; is_cutout: boolean | null; same_as?: string | null
  photo_consent: { consent_given: boolean; given_by: string | null; name_public?: boolean; name_given_by?: string | null }[] } | null }
const playerFrom = (e: EntryRow): SquadPlayer[] => e.player ? [{
  id: e.player.id, name: e.player.name, shirtNumber: e.shirt_number, dateOfBirth: e.player.date_of_birth ?? '', version: e.player.version,
  consent: e.player.photo_consent[0]?.consent_given ?? false, givenBy: e.player.photo_consent[0]?.given_by ?? null,
  namePublic: !!e.player.photo_consent[0]?.name_public && !!e.player.photo_consent[0]?.name_given_by, eligibility: null,
  photo: photoFrom(e.player.photo_path, e.player.is_cutout), sameAs: e.player.same_as ?? null, positions: e.positions ?? [],
}] : []
type EligibilityRow = { id: string; player_id: string; document_type: DocumentType | null; document_number: string | null
  scan_name: string | null; verified: boolean; version: number; scan_path?: string | null; scan_uploaded_at?: string | null }
function withEligibility(players: SquadPlayer[], data: unknown): SquadPlayer[] {
  const rows = Array.isArray(data) ? (data as EligibilityRow[]) : []
  return players.map((p) => {
    const r = rows.find((x) => x.player_id === p.id)
    return r ? { ...p, eligibility: { id: r.id, documentType: r.document_type, documentNumber: r.document_number ?? '', scanName: r.scan_name,
      verified: r.verified, version: r.version,
      ...('scan_path' in r ? { scanPath: r.scan_path ?? null, uploadedAt: r.scan_uploaded_at ?? null } : {}) } } : p
  })
}
const NO_RULES: SquadRules = { consentStatement: '', starters: null, maxBench: null, staffRoles: [], terms: '' }
function rulesFrom(data: unknown): SquadRules {
  const r = ((data ?? []) as { consent_statement: string | null; starters: number | null; max_bench: number | null; staff_roles: string[] | null; rules?: string | null }[])[0]
  return { consentStatement: r?.consent_statement ?? '', starters: r?.starters ?? null, maxBench: r?.max_bench ?? null, staffRoles: r?.staff_roles ?? [], terms: r?.rules ?? '' }
}
const ACCEPTANCE_COLUMNS = 'signer_name, signed_at, terms, signature_path'
function acceptanceFrom(data: unknown): Acceptance | null {
  const r = ((Array.isArray(data) ? data : []) as { signer_name: string; signed_at: string; terms: string; signature_path: string }[])[0]
  return r ? { signerName: r.signer_name, signedAt: r.signed_at, terms: r.terms, signaturePath: r.signature_path } : null
}

/** A short-lived URL (five minutes) for a signature PNG, or null when it can't be signed. */
export async function signSignature(path: string): Promise<string | null> {
  try {
    const { data } = await supabase.storage.from(signatureBucket).createSignedUrl(path, 300)
    return data?.signedUrl ?? null
  } catch {
    return null
  }
}

/**
 * A short-lived URL for one scan (Story 2.7): five minutes, Organisers only (Storage refuses anyone else, and any scan
 * no unverified record points to). null when it can't be signed (offline, verified meanwhile).
 */
export async function signScan(path: string): Promise<string | null> {
  try {
    const { data } = await supabase.storage.from(scanBucket).createSignedUrl(path, 300)
    return data?.signedUrl ?? null
  } catch {
    return null
  }
}

/** Under 18 on this day (YYYY-MM-DD; the server's Asia/Kathmandu day): consent then needs a parent or guardian's name. */
export function isMinor(dateOfBirth: string, today = inZone(serverNow()).date): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) return false
  // Compared as text, so a 29 Feb birthday turns 18 on 1 Mar of a common year, as the server's date_of_birth > today - 18 years.
  return `${Number(dateOfBirth.slice(0, 4)) + 18}${dateOfBirth.slice(4)}` > today
}

/** A Player or Staff member added on this device starts at version 1, so its edits replay before any read. */
export const noteNew = (id: string) => noteVersion(id, 1)

/** The form with this session's pending Squad, Staff, Eligibility, photo and submit commands laid over, in order. */
export function overlaySquad(form: RegistrationForm, queued: OutboxEntry[]): RegistrationForm {
  let players = form.players.map((p) => ({ ...p }))
  let staff = form.staff.map((x) => ({ ...x }))
  let team = form.team
  for (const { name, args: a } of queued) {
    if (a.team_id !== team.id) continue
    if (name === 'add_player' && !players.some((p) => p.id === a.player_id)) {
      players.push({ id: String(a.player_id), name: String(a.name), shirtNumber: Number(a.shirt_number), dateOfBirth: String(a.date_of_birth),
        consent: a.consent === true, givenBy: a.consent === true ? String(a.given_by ?? '') : null, namePublic: false, version: 1, eligibility: null, photo: null, positions: [] })
    } else if (name === 'set_positions') {
      const p = players.find((x) => x.id === a.player_id)
      if (p && Array.isArray(a.positions)) p.positions = POSITIONS.map(([k]) => k).filter((k) => (a.positions as string[]).includes(k))
    } else if (name === 'suggest_same_person') {
      const p = players.find((x) => x.id === a.player_id)
      if (p) p.sameAs = typeof a.candidate_id === 'string' ? a.candidate_id : null
    } else if (name === 'edit_player') {
      const p = players.find((x) => x.id === a.player_id)
      if (!p) continue
      if (typeof a.name === 'string') p.name = a.name
      if (typeof a.shirt_number === 'number') p.shirtNumber = a.shirt_number
      if (typeof a.date_of_birth === 'string') p.dateOfBirth = a.date_of_birth
      if (typeof a.consent === 'boolean') p.consent = a.consent
      if (typeof a.given_by === 'string') p.givenBy = a.given_by
      if (!p.consent) {
        p.givenBy = null
        p.namePublic = false
      }
    } else if (name === 'set_name_public') {
      const p = players.find((x) => x.id === a.player_id)
      if (!p) continue
      p.namePublic = a.name_public === true && typeof a.given_by === 'string'
    } else if (name === 'add_eligibility' || name === 'edit_eligibility') {
      const p = players.find((x) => x.id === a.player_id)
      if (!p || (name === 'add_eligibility' ? p.eligibility : !p.eligibility)) continue
      const e: Eligibility = p.eligibility ? { ...p.eligibility }
        : { id: String(a.record_id), documentType: null, documentNumber: '', scanName: null, verified: false, version: 1 }
      if (typeof a.document_type === 'string') e.documentType = a.document_type as DocumentType
      if (typeof a.document_number === 'string') e.documentNumber = a.document_number
      if (typeof a.scan_name === 'string') e.scanName = a.scan_name
      p.eligibility = e
    } else if (name === 'erase_player_personal_data') {
      const p = players.find((x) => x.id === a.player_id)
      if (!p) continue
      Object.assign(p, { dateOfBirth: '', photo: null, consent: false, givenBy: null, namePublic: false })
      if (p.eligibility) p.eligibility = { ...p.eligibility, documentNumber: '', scanName: null, scanPath: null, uploadedAt: null }
    } else if (name === 'verify_eligibility') {
      const p = players.find((x) => x.id === a.player_id)
      if (p?.eligibility) p.eligibility = { ...p.eligibility, verified: true }
    } else if (name === 'set_photo') {
      const x = players.find((y) => y.id === a.person_id) ?? staff.find((y) => y.id === a.person_id)
      if (x) x.photo = { path: String(a.photo_path), cutout: a.is_cutout === true, url: null }
    } else if (name === 'remove_player') players = players.filter((p) => p.id !== a.player_id)
    else if (name === 'add_staff' && !staff.some((x) => x.id === a.staff_id)) {
      staff.push({ id: String(a.staff_id), name: String(a.name), role: String(a.role), version: 1, photo: null })
    } else if (name === 'edit_staff') {
      const x = staff.find((y) => y.id === a.staff_id)
      if (x && typeof a.name === 'string') x.name = a.name
      if (x && typeof a.role === 'string') x.role = a.role
    } else if (name === 'remove_staff') staff = staff.filter((x) => x.id !== a.staff_id)
    else if (name === 'submit_team' && team.status !== 'approved') team = { ...team, status: 'submitted' }
  }
  return { ...form, team, players, staff }
}

/** The form with every pending change of this session laid over: Team details, then Squad and Staff. */
export const overlayForm = (form: RegistrationForm, queued: OutboxEntry[]): RegistrationForm =>
  overlaySquad({ ...form, team: overlayTeam(form.team, queued) }, queued)

/**
 * The Season's Teams with their Squads for the CSV import, this user's pending Team and Squad commands (scope: the
 * Tournament) laid over. Needs the signal: { code } when the read fails. Each row's version becomes its edits' base.
 */
export async function importBase(seasonId: string, queued: OutboxEntry[]): Promise<{ teams: ExistingTeam[] } | { code: 'offline' | 'unknown' }> {
  try {
    const app = supabase.schema('app')
    const t = await app.from('team').select('id, name, code, kit_colour, status, version').eq('season_id', seasonId).order('created_at').order('id')
    if (t.error) return { code: t.status === 0 || !navigator.onLine ? 'offline' : 'unknown' }
    const rows = (t.data ?? []) as { id: string; name: string; code: string; kit_colour: string | null; status: TeamStatus; version: number }[]
    const sq = rows.length ? await app.from('squad_entry').select('team_id, shirt_number, player(id, name, date_of_birth, version)').in('team_id', rows.map((r) => r.id)) : null
    if (sq?.error) return { code: sq.status === 0 || !navigator.onLine ? 'offline' : 'unknown' }
    const entries = ((sq?.data ?? []) as unknown as { team_id: string; shirt_number: number | null; player: { id: string; name: string; date_of_birth: string | null; version: number } | null }[])
    const teams: ExistingTeam[] = rows.map((r) => ({ id: r.id, name: r.name, code: r.code, kitColour: r.kit_colour, version: r.version, withdrawn: r.status === 'withdrawn',
      players: entries.filter((e) => e.team_id === r.id && e.player).map((e) => ({ id: e.player!.id, name: e.player!.name, shirtNumber: e.shirt_number,
        dateOfBirth: e.player!.date_of_birth ?? '', version: e.player!.version })) }))
    await Promise.all([...teams, ...teams.flatMap((x) => x.players)].map((x) => noteVersion(x.id, x.version)))
    for (const { name, args: a } of queued) {
      const x = teams.find((y) => y.id === a.team_id)
      if (name === 'add_team' && a.season_id === seasonId && !x) teams.push({ id: String(a.team_id), name: String(a.name), code: String(a.code), kitColour: null, version: 1, players: [] })
      else if (name === 'edit_team' && x) {
        if (typeof a.name === 'string') x.name = a.name
        if (typeof a.kit_colour === 'string') x.kitColour = a.kit_colour
      } else if (name === 'add_player' && x && !x.players.some((p) => p.id === a.player_id)) {
        x.players.push({ id: String(a.player_id), name: String(a.name), shirtNumber: Number(a.shirt_number), dateOfBirth: String(a.date_of_birth), version: 1 })
      } else if (name === 'edit_player' && x) {
        const p = x.players.find((y) => y.id === a.player_id)
        if (p && typeof a.shirt_number === 'number') p.shirtNumber = a.shirt_number
        if (p && typeof a.date_of_birth === 'string') p.dateOfBirth = a.date_of_birth
      }
    }
    return { teams }
  } catch {
    return { code: navigator.onLine ? 'unknown' : 'offline' }
  }
}

/** The Season's Squad size limit (starters + bench) for the CSV import; null when either is unset. */
export async function squadLimit(seasonId: string): Promise<{ limit: number | null } | { code: 'offline' | 'unknown' }> {
  try {
    const { data, error, status } = await supabase.schema('app').from('season').select('starters, max_bench').eq('id', seasonId)
    if (error) return { code: status === 0 || !navigator.onLine ? 'offline' : 'unknown' }
    const s = ((data ?? []) as { starters: number | null; max_bench: number | null }[])[0]
    return { limit: s && s.starters !== null && s.max_bench !== null ? s.starters + s.max_bench : null }
  } catch {
    return { code: navigator.onLine ? 'unknown' : 'offline' }
  }
}

/** An earlier Player of the Tournament with the same name, as the lookup gives them: no photo, birth date, guardian or contact data. */
export type Candidate = { id: string; name: string; teamCode: string; seasonNumber: number }
export const candidateLine = (c: Candidate) => t('Same person as {name} ({code}, Season {n})?', { name: c.name, code: c.teamCode, n: c.seasonNumber })

/** Earlier Players of this Tournament with exactly this name who played for another Team (at most 5). Offline or refused: none. */
export async function sameCandidates(teamId: string, name: string): Promise<Candidate[]> {
  try {
    const { data, error } = await supabase.schema('app').rpc('same_person_candidates', { p_team_id: teamId, p_name: name })
    if (error || !Array.isArray(data)) return []
    return (data as { player_id: string; name: string; team_code: string; season_number: number }[])
      .map((r) => ({ id: r.player_id, name: r.name, teamCode: r.team_code, seasonNumber: r.season_number }))
  } catch {
    return []
  }
}

/** A Player of the Team with a pending suggestion, for the Organiser's review; candidate: who it names (null when the lookup no longer shows them). */
export type SameQuestion = { playerId: string; name: string; version: number; candidate: Candidate | null }

/** The Team's pending same-person suggestions; null when they can't be read (the Organiser then sees none, and the server still decides). */
export async function sameQuestions(teamId: string): Promise<SameQuestion[] | null> {
  try {
    const { data, error } = await supabase.schema('app').from('squad_entry').select('player(id, name, version, same_as, merged_into)').eq('team_id', teamId)
    if (error || !Array.isArray(data)) return null
    const pending = (data as unknown as { player: { id: string; name: string; version: number; same_as: string | null; merged_into: string | null } | null }[])
      .flatMap((e) => (e.player?.same_as && !e.player.merged_into ? [e.player] : []))
    return await Promise.all(pending.map(async (p) => ({ playerId: p.id, name: p.name, version: p.version,
      candidate: (await sameCandidates(teamId, p.name)).find((c) => c.id === p.same_as) ?? null })))
  } catch {
    return null
  }
}

/** One Season of a Player's history (the whole person, aliases included). awards: keys such as 'player_of_tournament'. */
export type HistoryRow = { season: number; teamCode: string | null; teamName: string | null; goals: number; assists: number; yellow: number; red: number; mom: number; fair: number; awards: string[] }

/** The Player's history, newest Season first; null when it can't be read (offline, refused, or a failure). */
export async function playerHistory(playerId: string): Promise<HistoryRow[] | null> {
  if (!navigator.onLine) return null
  try {
    const { data, error } = await supabase.schema('app').rpc('player_history', { p_player_id: playerId })
    if (error || !Array.isArray(data)) return null
    return (data as Record<string, unknown>[]).map((r) => ({ season: r.season_number as number, teamCode: r.team_code as string | null, teamName: r.team_name as string | null,
      goals: r.goals as number, assists: r.assists as number, yellow: r.yellow_cards as number, red: r.red_cards as number, mom: r.mom as number, fair: r.fair_player as number,
      awards: (r.awards as string[] | null) ?? [] }))
  } catch {
    return null
  }
}
