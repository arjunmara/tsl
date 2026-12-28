import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { forgetRefused, send, type Upload } from '../../domain/commands'
import { formatDay, inZone } from '../../domain/format'
import { removeBackground } from '../../domain/cutout'
import { downloadAsPng, encodeImage, resizeImage, toCanvas } from '../../domain/image'
import { messageFor, messages } from '../../domain/messages'
import { t } from '../../lang'
import {
  DOCUMENT_TYPES, POSITIONS, type Position, candidateLine, documentLabel, isMinor, noteNew, sameCandidates, type Candidate, photoBucket, scanBucket, signatureBucket, signScan, type Eligibility, type Photo, type RegistrationForm, type SquadPlayer, type StaffMember,
} from '../../domain/registration'
import { serverNow } from '../../domain/clock'
import { STAFF_ROLES } from '../../domain/tournaments'
import { DestructiveButton, PrimaryButton, SecondaryButton } from '../../ui/Button'
import { ConfirmSheet } from '../../ui/ConfirmSheet'
import { Sheet } from '../../ui/Sheet'
import { Field } from '../../ui/Field'
import { StatusPill } from '../../ui/StatusPill'
import { blocked, useForm } from '../auth/form'
import { Problem } from '../auth/Screen'
import { useDesk } from '../../ui/useDesk'
import { DocumentCheck } from './DocumentCheck'
import { PlayerHistory } from './PlayerHistory'
import { hasDocument, scanOptional, squadProgress } from '../../domain/squadProgress'

/** Sends one Squad command for the Team (after its file, if any); returns the refusal in words (dropped from the queue), else null. */
type Run = (name: string, args: Record<string, unknown>, versionOf?: string, upload?: Upload, change?: Ask | 'given') => Promise<string | null>
/**
 * What a change says on the Confirm sheet once the Season has started (FR-16): the question, before → after and the button.
 * 'given' = nothing to ask: the caller's own sheet confirmed it (a removal), or it only fills a blank (a first photo or document).
 * Without one, a command is sent as it is.
 */
type Ask = { title: string; before: string; after: string; actionLabel: string }
/** What run answers when the Confirm sheet was cancelled: nothing was sent, and it is not a problem to show. */
const CANCELLED = ''
/** Where an Organiser's Team page wants the progress and Players on a laptop (FT-11, design 4); null: in place. */
export const SquadSlot = createContext<HTMLElement | null>(null)
/** Counts the cancelled changes: a field remounts and shows its saved value again. */
const Revert = createContext(0)
/** True once the Season has started: the Organiser's changes are confirmed first and logged. */
const Confirming = createContext(false)
type Part = [label: string, was: string, now: string]
const changeAsk = (who: string, parts: Part[]): Ask => parts.length === 1
  ? { title: t("Change {who}'s {part} from {was} to {now}?", { who, part: parts[0]![0], was: parts[0]![1], now: parts[0]![2] }), before: parts[0]![1], after: parts[0]![2],
    actionLabel: t("Change {who}'s {part}", { who, part: parts[0]![0] }) }
  : { title: t("Change {who}'s details?", { who }), before: parts.map(([l, was]) => `${l} ${was}`).join(', '), after: parts.map(([l, , now]) => `${l} ${now}`).join(', '),
    actionLabel: t("Save {who}'s changes", { who }) }
const playerAsk = (p: SquadPlayer, args: Record<string, unknown>) => changeAsk(p.name, [
  ...('name' in args ? [[t('name'), p.name, String(args.name)] as Part] : []),
  ...('shirt_number' in args ? [[t('shirt number'), p.shirtNumber === null ? t('none') : String(p.shirtNumber), String(args.shirt_number)] as Part] : []),
  ...('date_of_birth' in args ? [[t('date of birth'), p.dateOfBirth ? formatDay(p.dateOfBirth) : t('none'), formatDay(String(args.date_of_birth))] as Part] : []),
  ...('consent' in args ? [[t('photo consent'), p.consent ? t('given') : t('not given'), args.consent ? t('given') : t('not given')] as Part]
    : 'given_by' in args ? [[t('consent name'), p.givenBy ?? t('none'), String(args.given_by)] as Part] : []),
])
const roleLabel = (k: string) => t(STAFF_ROLES.find(([r]) => r === k)?.[1] ?? k)
const today = () => inZone(serverNow()).date
const SHIRT = /^\d{1,2}$/
const checkName = (v: string) => (v.length > 80 ? t(messages.name_long) : null)
const checkDob = (v: string) => (v < '1940-01-01' || v > today() ? t(messages.dob_invalid) : null)
const consentLine = (p: SquadPlayer) => (p.consent ? t('photo consent: {name}', { name: p.givenBy ?? '' }) : t('no photo consent'))
/** Anything a family can ask the Organiser to delete (Story 2.10). */
const hasPersonal = ({ dateOfBirth, photo, givenBy, eligibility: e }: SquadPlayer) =>
  !!(dateOfBirth || photo || givenBy || e?.documentNumber || e?.scanName)
/** "EMIS number added" once the document is complete (hasDocument); else what is still needed. */
const documentLine = (p: SquadPlayer) =>
  (hasDocument(p) ? t('{document} added', { document: documentLabel(p.eligibility!.documentType) }) : t('document still needed'))
/** "Goalkeeper, Defender": the Player's positions in words, '' when none. */
const positionLine = (ps: readonly Position[]) => ps.map((k) => t(POSITIONS.find(([c]) => c === k)![1])).join(', ')
const GROUPS: Record<Position, string> = { GK: 'Goalkeepers', DF: 'Defenders', MF: 'Midfielders', FW: 'Forwards' }
/** The Squad as the cards show it: Players with no position first (beside the add tile), then by first position; each by shirt number. */
const byPosition = (players: SquadPlayer[]): [string, SquadPlayer[]][] => {
  const sorted = [...players].sort((a, b) => (a.shirtNumber ?? 100) - (b.shirtNumber ?? 100))
  return [['No position yet', sorted.filter((p) => !p.positions.length)],
    ...POSITIONS.map(([k]) => [GROUPS[k], sorted.filter((p) => p.positions[0] === k)] as [string, SquadPlayer[]])]
}
/** The person's photo, else their initials in a circle. */
function Avatar({ name, photo }: { name: string; photo: Photo | null }) {
  return photo?.url ? <img className="squad-avatar" src={photo.url} alt="" />
    : <span className="squad-avatar label" aria-hidden="true">{name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => Array.from(w)[0]).join('').toUpperCase()}</span>
}

/** Tick boxes for the positions a Player plays (FT-11); a Player may have several. Shows a tick at once; remount it to show `value` again. */
function PositionsBox({ value: saved, onChange }: { value: readonly Position[]; onChange: (v: Position[]) => void }) {
  const [value, setValue] = useState(saved)
  return (
    <fieldset className="choices positions">
      <legend className="body-strong">{t('Positions')}</legend>
      {POSITIONS.map(([k, label]) => (
        <label key={k} className="choice body">
          <input type="checkbox" checked={value.includes(k)}
            onChange={(e) => {
              const next = POSITIONS.map(([c]) => c).filter((c) => (c === k ? e.target.checked : value.includes(c)))
              setValue(next)
              onChange(next)
            }} />
          {t(label)}
        </label>
      ))}
    </fieldset>
  )
}

// Control characters a file name may carry are dropped; the server takes at most 120 characters.
// eslint-disable-next-line no-control-regex
const fileName = (f: File) => Array.from(f.name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim()).slice(0, 120).join('') || 'document'

/**
 * Players, Staff and "Send this Team for review" on the open Registration link form (Story 2.3). Each change is a
 * command through the outbox (scope: the Team); the server checks the Line-up rules and says why in words.
 */
export function Squad({ form, reload }: { form: RegistrationForm; reload: () => Promise<void> }) {
  const teamId = form.team.id
  const confirming = form.seasonStatus === 'started'
  const [asking, setAsking] = useState<(Ask & { answer: (ok: boolean) => void }) | null>(null)
  const [reverted, setReverted] = useState(0)
  const [saved, setSaved] = useState('')
  const run: Run = async (name, args, versionOf, upload, change) => {
    setSaved('')
    // A change to a started Season is asked first; Cancel sends nothing and the field shows its saved value again.
    const confirmed = confirming && !!change
    if (confirmed && change !== 'given' && !await new Promise<boolean>((answer) => setAsking({ ...change!, answer }))) {
      setReverted((n) => n + 1)
      return CANCELLED
    }
    const r = await send(name, { team_id: teamId, ...args },
      { scope: teamId, ...(confirmed ? { confirmed: true as const } : {}), ...(versionOf ? { versionOf } : {}), ...(upload ? { upload } : {}) })
    void reload()
    if (confirmed && (r.ok || r.code === 'queued')) setSaved(t(messages.saved_logged))
    // A conflict waits in the hand-back sheet (Keep theirs / Send mine); any other refusal is said here and dropped.
    if (r.ok || r.code === 'queued' || r.code === 'version_conflict') return null
    if (r.commandId) void forgetRefused(r.commandId)
    if (r.uploadFailed) return t(upload?.bucket === photoBucket ? messages.photo_upload_failed : upload?.bucket === signatureBucket ? messages.signature_upload_failed : messages.scan_upload_failed)
    return r.code === 'lineup_violation' && r.message ? r.message : messageFor(r.code)
  }
  const { starters, maxBench } = form.rules
  const desk = useDesk()
  const docked = !!form.organiser && desk && !confirming
  // The slot TeamPage keeps at its top; only used when docked.
  const slot = useContext(SquadSlot)
  const top = docked ? slot : null
  const players = (
    <>
          {!confirming && <Progress form={form} />}
          {form.organiser && desk && <DocumentCheck form={form} reload={reload} />}
          <section className="card squad" id="step-players">
            <h2 className="body-strong">{t('Players')} · {form.players.length}</h2>
            {starters !== null && maxBench !== null && (
              <p className="meta">{t('From {from} to {to} Players: {starters} starters and up to {bench} on the bench.', { from: starters, to: starters + maxBench, starters, bench: maxBench })}</p>
            )}
            <div className={docked ? 'squad-desk' : undefined}>
            {/* One grid with the headings in it: a card that changes group keeps its state (and its open pop-up). */}
            <div className="squad-grid">
              {byPosition(form.players).flatMap(([label, players], i) => [
                ...(players.length ? [<h3 key={label} className="label squad-group-title">{t(label)}</h3>] : []),
                ...(i === 0 && !confirming && !docked ? [<AddPlayer key="add" form={form} run={run} />] : []),
                ...players.map((p) => <PlayerCard key={p.id} player={p} form={form} run={run} />),
              ])}
              {docked && !form.players.length && <p className="body">{t('No Players yet. Add the first one with the form.')}</p>}
            </div>
            {docked && <AddPlayer form={form} run={run} docked />}
            </div>
            {confirming && <AddPlayer form={form} run={run} />}
            {!confirming && <QuickAdd form={form} run={run} />}
          </section>
    </>
  )
  return (
    <Confirming.Provider value={confirming}>
    <Revert.Provider value={reverted}>
      {confirming && <p role="status" className="body">{saved}</p>}
      <ConfirmSheet open={!!asking} title={asking?.title ?? ''} before={asking?.before ?? ''} after={asking?.after ?? ''}
        actionLabel={asking?.actionLabel ?? t('Confirm this change')} note={t(messages.logged_note)}
        onConfirm={() => asking?.answer(true)} onClose={() => (asking?.answer(false), setAsking(null))} />
      {/* An Organiser on a laptop gets the progress and the Players at the top of the Team page (design 4): moved there in the
          page's own order, so the keyboard follows what is seen. */}
      {top ? createPortal(<>{players}</>, top) : players}
      <section className="card squad" id="step-staff">
        <h2 className="body-strong">{t('Staff')} · {form.staff.length}</h2>
        <div className="squad-grid">{form.staff.map((s) => <StaffCard key={s.id} staff={s} form={form} run={run} />)}</div>
        <AddStaff form={form} run={run} />
      </section>
      {!confirming && <Submit form={form} run={run} />}
    </Revert.Provider>
    </Confirming.Provider>
  )
}

/** The photo-consent statement and its tick box. */
function ConsentBox({ form, checked, onChange }: { form: RegistrationForm; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <fieldset className="choices">
      <legend className="body-strong">{t('Photo consent')}</legend>
      {form.rules.consentStatement && <p className="body">{form.rules.consentStatement}</p>}
      <label className="choice body">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        {t('Photo consent given')}
      </label>
    </fieldset>
  )
}

/** A minor's public-name consent (FT-6): without it the public tournament page shows the Player as a shirt number. */
function NameConsentBox({ name, checked, onChange }: { name: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <fieldset className="choices">
      <legend className="body-strong">{t('Name on the public page')}</legend>
      <p className="body">{t('Without a parent or guardian agreeing, a Player under 18 shows on the public tournament page as a shirt number.')}</p>
      <label className="choice body">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        {t("Show {name}'s name on the public tournament page", { name })}
      </label>
    </fieldset>
  )
}

/** Who gives consent: a parent or guardian for a minor (under 18 today), else the person giving it. */
const givenByField = (minor: boolean) => minor
  ? { label: t("Parent or guardian's name"), requiredMessage: t(messages.guardian_required) }
  : { label: t('Name of the person giving consent'), requiredMessage: t(messages.consent_name_required) }

/** Who agrees to the public name: its own answer, asked even when the photo consent names someone already. */
const nameWho = () => ({ label: t('Parent or guardian who agrees to the name'), requiredMessage: t(messages.guardian_required) })

const shirtCheck = (players: SquadPlayer[], self?: string) => (v: string) => {
  if (!SHIRT.test(v) || Number(v) < 1) return t(messages.shirt_invalid)
  const other = players.find((p) => p.id !== self && p.shirtNumber === Number(v))
  return other ? t('Shirt number {v} is already used by {name}. Choose another number.', { v, name: other.name }) : null
}

/**
 * Adding a Player (FT-11): "Add a player" opens one sheet with everything about them, the document included: its type,
 * number and scan are required (an Organiser entering a paper sheet needs no scan). After each Player the sheet stays open,
 * emptied for the next one, until "Finish adding players". Once the Season has started the form stays in the page, since
 * each change there opens its own Confirm sheet and sheets never stack.
 */
/**
 * docked: the Organiser's desktop form, always open beside the Squad. Enter adds and goes back to the name; the document
 * is folded away and optional (the Team still can't be sent without one); "Just added" can undo each add.
 */
function AddPlayer({ form, run, docked = false }: { form: RegistrationForm; run: Run; docked?: boolean }) {
  const confirming = useContext(Confirming)
  const { ref, showErrors, values, clearErrors } = useForm()
  const [open, setOpen] = useState(false)
  const [key, setKey] = useState(0)
  const [dob, setDob] = useState('')
  const [consent, setConsent] = useState(false)
  const [nameConsent, setNameConsent] = useState(false)
  const [photoBy, setPhotoBy] = useState('')
  const [positions, setPositions] = useState<Position[]>([])
  const [docType, setDocType] = useState('')
  const [scan, setScan] = useState<{ blob: Blob; name: string } | null>(null)
  const [reading, setReading] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const typeId = useId()
  const fileId = useId()
  const needScan = !form.organiser && !scanOptional(docType)
  const [added, setAdded] = useState<{ id: string; name: string; shirt: string }[]>([])
  const who = givenByField(isMinor(dob))
  const publicName = nameConsent && isMinor(dob)
  // The id is made before the name lookup and reused by add_player, so a "Yes" names the Player that is added (Story 6.3).
  const [id, setId] = useState(() => crypto.randomUUID())
  const [looked, setLooked] = useState<{ name: string; found: Candidate[] }>({ name: '', found: [] })
  const [picked, setPicked] = useState<string | null>(null)
  const [declined, setDeclined] = useState<string[]>([])
  // Only the newest lookup counts: an older reply that arrives late is dropped.
  const lookups = useRef(0)
  const look = (name: string) => {
    const n = ++lookups.current
    void sameCandidates(form.team.id, name).then((found) => n === lookups.current && (setLooked({ name, found }), setPicked(null), setDeclined([])))
  }

  async function pick(file: File | undefined) {
    if (!file || reading) return
    setProblem(null)
    setReading(true)
    try {
      setScan({ blob: await resizeImage(file, 1600), name: fileName(file) })
    } catch (err) {
      setProblem(t(err instanceof RangeError ? messages.image_too_large : messages.scan_unreadable))
    } finally {
      setReading(false)
    }
  }

  function reset() {
    lookups.current++
    setId(crypto.randomUUID())
    setLooked({ name: '', found: [] })
    setPicked(null)
    setDeclined([])
    setDob('')
    setConsent(false)
    setNameConsent(false)
    setPhotoBy('')
    setPositions([])
    setDocType('')
    setScan(null)
    setProblem(null)
    clearErrors()
    setKey((n) => n + 1)
  }

  async function add() {
    if (busy || reading) return
    const v = values()
    // The document's own gaps show with the field errors, all at once.
    const docGap = docked && !docType && !v?.['document-number'] ? null
      : !docType ? t(messages.document_type_required) : needScan && !scan ? t(messages.document_scan_required) : null
    setProblem(docGap)
    if (!v || docGap) return
    setBusy(true)
    await noteNew(id)
    const name = v['player-name']!
    const n = form.players.length
    const code = form.team.code
    const p = await run('add_player', { player_id: id, name, shirt_number: Number(v['shirt-number']), date_of_birth: v['date-of-birth'],
      consent, ...(consent ? { given_by: v['given-by'] } : {}) }, undefined, undefined,
    { title: t('Add {name} to {code}?', { name, code }), before: t('{code} has {n} Players', { code, n }), after: t('{code} has {n} Players, with {name} #{shirt}', { code, n: n + 1, name, shirt: v['shirt-number']! }),
      actionLabel: t('Add {name}', { name }) })
    if (p === CANCELLED || p) {
      setBusy(false)
      return p && setProblem(p)
    }
    if (publicName) await run('set_name_public', { player_id: id, name_public: true, given_by: v['name-given-by'] }, undefined, undefined, 'given')
    if (positions.length) await run('set_positions', { player_id: id, positions }, undefined, undefined, 'given')
    const same = looked.name.trim().toLowerCase() === name.trim().toLowerCase() ? picked : null
    if (same) await run('suggest_same_person', { player_id: id, candidate_id: same }, undefined, undefined, 'given')
    // The document goes with the Player: its record, and the scan uploaded before its command (none yet: docked, left for later).
    const recordId = crypto.randomUUID()
    await noteNew(recordId)
    const path = `${form.team.tournamentId}/${form.team.id}/${id}/${crypto.randomUUID()}.webp`
    const docRefused = docked && !docType ? null : await run('add_eligibility', { player_id: id, record_id: recordId, document_type: docType, document_number: v['document-number'],
      ...(scan ? { scan_path: path, scan_name: scan.name } : {}) }, undefined,
    scan ? { bucket: scanBucket, path, blob: scan.blob, contentType: scan.blob.type || 'image/webp', upsert: false } : undefined, 'given')
    setBusy(false)
    setNotice(docRefused ? t("{name} added, but the document wasn't saved: {why} Open {name} below to add it.", { name, why: docRefused }) : t('{name} added.', { name }))
    if (docked) setAdded((a) => [{ id, name, shirt: v['shirt-number']! }, ...a].slice(0, 8))
    reset()
    // Ready for the next Player: back to the top of the sheet, on the name.
    requestAnimationFrame(() => document.querySelector<HTMLInputElement>('form.squad-add input[name="player-name"]')?.focus())
  }

  const documentFields = () => (
      <fieldset className="choices squad-document">
        <legend className="body-strong">{t('Document')}</legend>
        <div className="ui-field">
          <label htmlFor={typeId} className="body-strong">{t('Document type')}</label>
          <select id={typeId} className="ui-input" value={docType} onChange={(ev) => (setDocType(ev.target.value), setProblem(null))}>
            <option value="">{t('Choose a document type')}</option>
            {DOCUMENT_TYPES.map(([k, label]) => <option key={k} value={k}>{t(label)}</option>)}
          </select>
        </div>
        <Field label={t('Document number')} name="document-number" value="" onSave={() => {}} required={!docked || !!docType} requiredMessage={t(messages.document_number_required)}
          validate={(v) => (v.length > 40 ? t(messages.number_long) : null)} showErrors={showErrors} autoComplete="off" />
        <div className="ui-field">
          <span className="body-strong">{needScan ? t('Document scan') : scanOptional(docType) ? t('Document scan (optional for an EMIS number)') : t('Document scan (optional for a paper sheet)')}</span>
          {scan && <p className="body eligibility-file"><span>{scan.name}</span><span className="meta"> · {t('only the organiser sees it')}</span></p>}
          <input id={fileId} className="ui-visually-hidden file-input" type="file" accept="image/*" disabled={reading}
            onChange={(ev) => (void pick(ev.target.files?.[0]), (ev.target.value = ''))} />
          <label htmlFor={fileId} className="ui-button ui-secondary file-button" aria-disabled={reading || undefined}>
            {reading ? t('Reading the document scan…') : scan ? t('Replace the document scan') : t('Add a photo of the document')}
          </label>
        </div>
      </fieldset>
  )

  const fields = () => (
    <form key={key} ref={ref} noValidate className="squad-add" onSubmit={(e) => (e.preventDefault(), void add())}
      // Docked on a laptop: Enter in any box adds the Player (the buttons aren't submit buttons).
      onKeyDown={docked ? (e) => { if (e.key === 'Enter' && e.target instanceof HTMLInputElement && e.target.type !== 'checkbox') { e.preventDefault(); void add() } } : undefined}>
      <p role="status" className="body squad-toast">{notice}</p>
      <Field label={t("Player's name")} name="player-name" value="" onSave={look} required requiredMessage={t(messages.player_name_required)}
        validate={checkName} showErrors={showErrors} autoComplete="off" />
      {looked.found.map((c) => (
        <div key={c.id} role="group" aria-label={candidateLine(c)} className="squad-same">
          <p className="body">{candidateLine(c)}</p>
          <SecondaryButton label={t('Yes, same person')} onClick={() => (setPicked(c.id), setDeclined((d) => d.filter((x) => x !== c.id)))} />
          <SecondaryButton label={t('No, a different person')} onClick={() => (setPicked((x) => (x === c.id ? null : x)), setDeclined((d) => [...d, c.id]))} />
          <p role="status" className="meta">{picked === c.id ? t('Marked as the same person.') : declined.includes(c.id) ? t('Marked as a different person.') : ''}</p>
        </div>
      ))}
      <div className="squad-pair">
        <Field label={t('Shirt number')} name="shirt-number" value="" onSave={() => {}} required requiredMessage={t(messages.shirt_required)}
          validate={shirtCheck(form.players)} showErrors={showErrors} inputMode="numeric" autoComplete="off" />
        <Field label={t('Date of birth')} name="date-of-birth" type="date" value={dob} onSave={setDob} required requiredMessage={t(messages.dob_required)}
          validate={checkDob} showErrors={showErrors} min="1940-01-01" max={today()} hint={formatDay} />
      </div>
      <PositionsBox value={positions} onChange={setPositions} />
      {docked ? <details className="squad-doc-fold"><summary className="body-strong">{t('Document (optional now)')}</summary>{documentFields()}</details> : documentFields()}
      <ConsentBox form={form} checked={consent} onChange={setConsent} />

      {isMinor(dob) && <NameConsentBox name={looked.name.trim() || t('this Player')} checked={nameConsent} onChange={setNameConsent} />}
      {consent && <Field label={who.label} name="given-by" value="" onSave={setPhotoBy} required requiredMessage={who.requiredMessage}
        validate={checkName} showErrors={showErrors} autoComplete="off" />}
      {publicName && <Field key={photoBy} label={nameWho().label} name="name-given-by" value={photoBy} onSave={() => {}} required requiredMessage={nameWho().requiredMessage}
        validate={checkName} showErrors={showErrors} autoComplete="off" />}
      <Problem text={problem} />
      <PrimaryButton label={t('Add this Player')} onClick={() => void add()} {...blocked(busy ? t('Adding the Player…') : reading && t('Reading the document scan…'))} />
    </form>
  )

  if (docked) {
    return (
      <aside className="squad-dock card" aria-labelledby={`${typeId}-dock`}>
        <h3 id={`${typeId}-dock`} className="title">{t('Add a player')}</h3>
        {fields()}
        {added.length > 0 && (
          <div className="squad-recent">
            <h4 className="label">{t('Just added')}</h4>
            {added.map((a) => (
              <p key={a.id} className="body">
                <span>#{a.shirt} {a.name}</span>
                <SecondaryButton label={t('Undo adding {name}', { name: a.name })}
                  onClick={() => void run('remove_player', { player_id: a.id }, a.id, undefined, 'given').then((why) => (why ? setProblem(why) : setAdded((x) => x.filter((y) => y.id !== a.id))))} />
              </p>
            ))}
          </div>
        )}
      </aside>
    )
  }
  if (confirming) {
    return (
      <div className="squad-add-inline">
        <h3 className="body-strong">{t('Add player')}</h3>
        {fields()}
      </div>
    )
  }
  return (
    <>
      <button type="button" className="squad-tile squad-add-tile body-strong" onClick={() => (setNotice(''), setOpen(true))}>
        {t('Add a player')}
      </button>
      <Sheet open={open} title={t('Add a player')} onClose={() => (setOpen(false), setProblem(null))}>
        {({ close }) => (
          <>
            {fields()}
            <SecondaryButton label={t('Finish adding players')} onClick={close} />
          </>
        )}
      </Sheet>
    </>
  )
}

/** One Player: a summary line that opens the card; each field saves on leaving it. */
function PlayerCard({ player: p, form, run }: { player: SquadPlayer; form: RegistrationForm; run: Run }) {
  const confirming = useContext(Confirming)
  const [open, setOpen] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  // Bumped when a position change is refused or cancelled: the boxes show the saved positions again.
  const [posUndo, setPosUndo] = useState(0)
  const [consent, setConsent] = useState(p.consent)
  const [prop, setProp] = useState(p.consent)
  const [missing, setMissing] = useState(false)
  const [nameMissing, setNameMissing] = useState(false)
  // A new date of birth that makes a consenting adult a minor waits for the guardian's name; both go in one change.
  const [heldDob, setHeldDob] = useState<string | null>(null)
  // A cancelled change puts the tick and the held date back to what is saved.
  const rev = useContext(Revert)
  const [seen, setSeen] = useState(rev)
  if (seen !== rev) {
    setSeen(rev)
    setConsent(p.consent)
    setMissing(false)
    setNameMissing(false)
    setHeldDob(null)
  }
  // A new read replaces the tick, unless the person ticked it and still owes the name.
  if (p.consent !== prop) {
    setProp(p.consent)
    if (!missing) setConsent(p.consent)
  }
  const who = givenByField(isMinor(heldDob ?? p.dateOfBirth))

  function saveDob(date_of_birth: string) {
    if (p.consent && isMinor(date_of_birth) && !isMinor(p.dateOfBirth)) return (setHeldDob(date_of_birth), setMissing(true))
    setHeldDob(null)
    void save({ date_of_birth })
  }
  const save = async (args: Record<string, unknown>) => setProblem(await run('edit_player', { player_id: p.id, ...args }, p.id, undefined, playerAsk(p, args)))
  const saveName = async (name_public: boolean, given_by?: string) => setProblem(await run('set_name_public', { player_id: p.id, name_public, ...(given_by ? { given_by } : {}) },
    undefined, undefined, changeAsk(p.name, [[t('public name'), p.namePublic ? t('shown') : t('hidden'), name_public ? t('shown') : t('hidden')]])))
  function tickName(v: boolean) {
    setProblem(null)
    if (!v) return (setNameMissing(false), p.namePublic && void saveName(false))
    setNameMissing(true) // the name field asks for the guardian
  }

  function tick(v: boolean) {
    setConsent(v)
    setProblem(null)
    if (!v) return (setMissing(false), setHeldDob(null), p.consent && void save({ consent: false, ...(heldDob ? { date_of_birth: heldDob } : {}) }))
    if (p.givenBy) return void save({ consent: true, given_by: p.givenBy })
    setMissing(true) // the name field asks for it; leaving it filled in saves both
  }

  return (
    <div className="squad-card" id={`player-${p.id}`}>
      <button type="button" className="squad-open" onClick={() => setOpen(true)}>
        <span className="squad-face">
          <Avatar name={p.name} photo={p.photo} />
          <span className="squad-number" aria-hidden="true">
            {p.shirtNumber !== null && <span className="display-md">{p.shirtNumber}</span>}
            <span className="label">{p.positions.join(' ')}</span>
          </span>
        </span>
        <span className="body-strong squad-name"><span className="ui-visually-hidden">{t('Open')} {p.shirtNumber !== null && `#${p.shirtNumber} `}</span>{p.name}</span>
        {p.positions.length > 0 && <span className="ui-visually-hidden"> · {positionLine(p.positions)}</span>}
        <span className={`meta squad-flags${hasDocument(p, form.organiser) ? '' : ' squad-needs'}`}>{documentLine(p)}</span>
        <span className="ui-visually-hidden"> · {consentLine(p)}</span>
        {p.sameAs && <span className="meta"> · {t('Suggested: same as {name}', { name: p.name })}</span>}
      </button>
      <Sheet open={open} stackable title={p.shirtNumber !== null ? `#${p.shirtNumber} ${p.name}` : p.name} closeLabel={t("Close {name}'s card", { name: p.name })}
        onClose={() => setOpen(false)}>
      {({ close }) => <div className="squad-card-body">
        <Field key={`name${rev}`} label={t("Player's name")} value={p.name} onSave={(name) => void save({ name })} required requiredMessage={t(messages.player_name_required)}
          validate={checkName} autoComplete="off" />
        <Field key={`shirt${rev}`} label={t('Shirt number')} value={p.shirtNumber === null ? '' : String(p.shirtNumber)} onSave={(v) => void save({ shirt_number: Number(v) })} required
          requiredMessage={t(messages.shirt_required)} validate={shirtCheck(form.players, p.id)} inputMode="numeric" autoComplete="off" />
        <Field key={`dob${rev}`} label={t('Date of birth')} type="date" value={p.dateOfBirth} onSave={saveDob} required
          requiredMessage={t(messages.dob_required)} validate={checkDob} min="1940-01-01" max={today()} hint={formatDay} />
        <PositionsBox key={`pos${rev}${posUndo}${p.positions.join()}`} value={p.positions} onChange={(positions) => void run('set_positions', { player_id: p.id, positions }, undefined, undefined,
          changeAsk(p.name, [[t('positions'), positionLine(p.positions) || t('none'), positionLine(positions) || t('none')]])).then((why) => (setProblem(why), why !== null && setPosUndo((n) => n + 1)))} />
        <ConsentBox form={form} checked={consent} onChange={tick} />
        {consent && <Field key={`${heldDob ? 'guardian' : 'giver'}${rev}`} label={who.label} value={p.consent && !heldDob ? p.givenBy ?? '' : ''} required
          requiredMessage={who.requiredMessage} validate={checkName} showErrors={missing} autoComplete="off"
          onSave={(given_by) => (setMissing(false), setHeldDob(null),
            void save({ consent: true, given_by, ...(heldDob ? { date_of_birth: heldDob } : {}) }))} />}
        {isMinor(p.dateOfBirth) && <NameConsentBox name={p.name} checked={p.namePublic || nameMissing} onChange={tickName} />}
        {isMinor(p.dateOfBirth) && nameMissing && <Field key={`name-guardian${rev}`} label={nameWho().label} value="" required requiredMessage={nameWho().requiredMessage} validate={checkName} showErrors
          autoComplete="off" onSave={(given_by) => (setNameMissing(false), void saveName(true, given_by))} />}
        <Problem text={problem} />
        <PlayerHistory playerId={p.id} name={p.name} />
        <PhotoSection id={p.id} name={p.name} photo={p.photo} form={form} run={run} />
        <EligibilityProof player={p} form={form} run={run} />
        <DestructiveButton label={t('Remove from the Squad')} accessibleLabel={t('Remove {name} from the Squad', { name: p.name })} sheetTitle={t('Remove {name}?', { name: p.name })}
          before={t('{name} in the Squad', { name: p.name })} after={t('Removed, with their details')} actionLabel={t('Remove {name}', { name: p.name })}
          note={confirming ? t(messages.logged_note) : undefined}
          onConfirm={() => void run('remove_player', { player_id: p.id }, p.id, undefined, 'given').then(setProblem)} />
        {form.organiser && hasPersonal(p) && (
          <DestructiveButton label={t('Delete personal details')} accessibleLabel={t('Delete personal details of {name}', { name: p.name })}
            sheetTitle={t("Delete {name}'s personal details?", { name: p.name })}
            before={t("{name}'s photo, date of birth, guardian's name and document", { name: p.name })}
            after={t('Deleted; name, Team and matches kept. Backups keep it for up to 30 days.')} actionLabel={t('Delete personal details')}
            onConfirm={() => void run('erase_player_personal_data', { player_id: p.id }, p.id).then(setProblem)} />
        )}
        <SecondaryButton label={t("Close {name}'s card", { name: p.name })} onClick={close} />
      </div>}
      </Sheet>
    </div>
  )
}

/**
 * The Player's Eligibility proof (Story 2.4): document type, number and a scan from the camera or gallery. Each saves on
 * its own through the outbox; the scan is resized on the phone and uploaded before its command. Once uploaded only its
 * file name shows: the Team manager can't open it again (only the organiser can).
 */
function EligibilityProof({ player: p, form, run }: { player: SquadPlayer; form: RegistrationForm; run: Run }) {
  const e = p.eligibility
  // The record this card created, so changes made before the next read edit it instead of adding a second one.
  const created = useRef<string | null>(null)
  // Saves run one after another, so a change made while the first add is still being stored never overtakes it.
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const [problem, setProblem] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const fileId = useId()
  const typeId = useId()

  function save(fields: Record<string, unknown>, upload?: Upload) {
    const next = queue.current.then(() => store(fields, upload))
    queue.current = next.catch(() => {})
    return next
  }
  async function store(fields: Record<string, unknown>, upload?: Upload) {
    setProblem(null)
    const id = e?.id ?? created.current
    const was = { document_type: e?.documentType, document_number: e?.documentNumber, scan_name: e?.scanName }
    const ask = Object.keys(was).every((k) => !(k in fields) || !was[k as keyof typeof was]) ? 'given' : changeAsk(p.name, [
      ...('document_type' in fields ? [[t('document type'), documentLabel(e?.documentType ?? null) || t('none'), documentLabel(String(fields.document_type)) || t('none')] as Part] : []),
      ...('document_number' in fields ? [[t('document number'), e?.documentNumber || t('none'), String(fields.document_number) || t('none')] as Part] : []),
      ...('scan_name' in fields ? [[t('document scan'), e?.scanName ?? t('none'), String(fields.scan_name)] as Part] : []),
    ])
    if (id) return setProblem(await run('edit_eligibility', { player_id: p.id, ...fields }, id, upload, ask))
    const recordId = crypto.randomUUID()
    created.current = recordId
    await noteNew(recordId)
    const refused = await run('add_eligibility', { player_id: p.id, record_id: recordId, ...fields }, undefined, upload, ask)
    if (refused !== null) created.current = null
    setProblem(refused)
  }

  async function pick(file: File | undefined) {
    if (!file || uploading) return
    setProblem(null)
    setUploading(true)
    try {
      let blob: Blob
      try {
        blob = await resizeImage(file, 1600)
      } catch (err) {
        return setProblem(t(err instanceof RangeError ? messages.image_too_large : messages.scan_unreadable))
      }
      const path = `${form.team.tournamentId}/${form.team.id}/${p.id}/${crypto.randomUUID()}.webp`
      await save({ scan_path: path, scan_name: fileName(file) },
        { bucket: scanBucket, path, blob, contentType: blob.type || 'image/webp', upsert: false })
    } finally {
      setUploading(false)
    }
  }

  if (e?.verified && form.organiser) {
    return (
      <section className="eligibility" aria-label={t('Eligibility for {name}', { name: p.name })}>
        <h3 className="body-strong">{t('Eligibility')} <StatusPill state="done" label={t('Verified')} /></h3>
        <p className="body eligibility-verified">{t('Verified. Any scan is deleted; {number} kept.', { number: numberWord(e.documentType) })}</p>
        <p className="body">{[documentLabel(e.documentType), e.documentNumber].filter(Boolean).join(' · ')}</p>
      </section>
    )
  }
  if (e?.verified) {
    return (
      <section className="eligibility">
        <h3 className="body-strong">{t('Eligibility')}</h3>
        <p className="body">{[documentLabel(e.documentType), e.documentNumber].filter(Boolean).join(' · ')}</p>
        <p className="meta">{t('Verified by the organiser.')}</p>
      </section>
    )
  }
  return (
    <section className="eligibility" aria-label={t('Eligibility for {name}', { name: p.name })}>
      <h3 className="body-strong">{t('Eligibility')}</h3>
      <div className="ui-field">
        <label htmlFor={typeId} className="body-strong">{t('Document type')}</label>
        <select id={typeId} className="ui-input" value={e?.documentType ?? ''}
          onChange={(ev) => ev.target.value && void save({ document_type: ev.target.value })}>
          {!e?.documentType && <option value="">{t('Choose a document type')}</option>}
          {DOCUMENT_TYPES.map(([k, label]) => <option key={k} value={k}>{t(label)}</option>)}
        </select>
      </div>
      <Field label={t('Document number')} value={e?.documentNumber ?? ''} onSave={(document_number) => void save({ document_number })}
        required requiredMessage={t(messages.document_number_required)} validate={(v) => (v.length > 40 ? t(messages.number_long) : null)}
        autoComplete="off" />
      <div className="ui-field">
        <span className="body-strong">{scanOptional(e?.documentType ?? null) ? t('Document scan (optional for an EMIS number)') : t('Document scan')}</span>
        {e?.scanName && (
          <p className="body eligibility-file"><span>{e.scanName}</span><span className="meta"> · {t('Uploaded · only the organiser sees it')}</span></p>
        )}
        {/* Camera or gallery; the visible label is the button, the input keeps the focus (outline via CSS). */}
        <input id={fileId} className="ui-visually-hidden file-input" type="file" accept="image/*" disabled={uploading}
          onChange={(ev) => (void pick(ev.target.files?.[0]), (ev.target.value = ''))} />
        <label htmlFor={fileId} className="ui-button ui-secondary file-button" aria-disabled={uploading || undefined}>
          {uploading ? t('Uploading the document scan…') : e?.scanName ? t('Replace the document scan') : t('Upload the document scan')}
        </label>
      </div>
      <Problem text={problem} />
      {form.organiser && e?.documentType && <ScanViewer player={p} record={e} run={run} />}
    </section>
  )
}

/** "EMIS number", "Birth certificate number": what verification keeps. */
const numberWord = (type: string | null) => (type === 'emis' ? t('EMIS number') : t('{document} number', { document: documentLabel(type) || t('document') }))

/**
 * The Organiser's scan viewer inside the Player card (Story 2.7): "View document" signs a five-minute URL and shows the scan
 * at about 144px with its file name; tapping it shows full resolution in the card, scrollable and pinch-zoomable there.
 * "Mark verified" sends verify_eligibility (versioned); a paper-sheet record without a scan can be verified too.
 */
function ScanViewer({ player: p, record: e, run }: { player: SquadPlayer; record: Eligibility; run: Run }) {
  const [url, setUrl] = useState<string | null>(null)
  const [full, setFull] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const alt = e.uploadedAt ? t('{document} for {name}, uploaded {day}', { document: documentLabel(e.documentType), name: p.name, day: formatDay(inZone(e.uploadedAt).date) }) : t('{document} for {name}', { document: documentLabel(e.documentType), name: p.name })

  async function view() {
    if (!e.scanPath || busy) return
    setProblem(null)
    setBusy(true)
    const signed = await signScan(e.scanPath)
    setBusy(false)
    if (!signed) return setProblem(t(messages.scan_view_failed))
    setUrl(signed)
  }
  async function verify() {
    if (busy) return
    setProblem(null)
    setBusy(true)
    const refused = await run('verify_eligibility', { player_id: p.id }, e.id)
    setBusy(false)
    setProblem(refused)
  }

  return (
    <div className="scan-viewer">
      {e.scanPath && !url && <SecondaryButton label={t('View document')} onClick={() => void view()} />}
      {url && (
        <figure className="scan-figure">
          <ZoomBox full={full}>
            <button type="button" className="scan-image" aria-expanded={full} onClick={() => setFull((f) => !f)}
              aria-label={full ? t('Show the document smaller') : t('Show the document at full resolution')}>
              <img src={url} alt={alt} onError={() => (setUrl(null), setProblem(t(messages.scan_view_failed)))} />
            </button>
          </ZoomBox>
          <figcaption className="meta">{e.scanName}</figcaption>
        </figure>
      )}
      {(url || !e.scanPath) && e.documentNumber && (
        <>
          <p className="body">{t('Document number')}: <span className="body-strong">{e.documentNumber}</span></p>
          <PrimaryButton label={t('Mark verified')} onClick={() => void verify()} {...blocked(busy && t('Saving…'))} />
        </>
      )}
      <Problem text={problem} />
    </div>
  )
}

/** Full resolution scrolls inside the card; two fingers zoom it there (the page itself doesn't zoom). */
function ZoomBox({ full, children }: { full: boolean; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(1)
  useEffect(() => {
    const el = box.current
    if (!el || !full) return setScale(1)
    let start = 0
    let base = 1
    const gap = (t: TouchList) => Math.hypot(t[0]!.clientX - t[1]!.clientX, t[0]!.clientY - t[1]!.clientY)
    const down = (ev: TouchEvent) => {
      if (ev.touches.length !== 2) return
      start = gap(ev.touches)
      setScale((s) => (base = s))
    }
    const move = (ev: TouchEvent) => {
      if (ev.touches.length !== 2 || !start) return
      ev.preventDefault()
      setScale(Math.min(4, Math.max(1, base * (gap(ev.touches) / start))))
    }
    const up = () => { start = 0 }
    el.addEventListener('touchstart', down, { passive: true })
    el.addEventListener('touchmove', move, { passive: false })
    el.addEventListener('touchend', up)
    return () => (el.removeEventListener('touchstart', down), el.removeEventListener('touchmove', move), el.removeEventListener('touchend', up))
  }, [full])
  return (
    <div ref={box} className={full ? 'scan-zoom scan-full' : 'scan-zoom'} style={full ? { ['--scan-scale' as string]: scale } : undefined}>
      {children}
    </div>
  )
}

// Photos: at most 1024px on the longest side and 2 MiB (the bucket's limit; PNG where the browser can't encode WebP).
const PHOTO_MAX = 1024
const PHOTO_LIMIT = 2097152

/**
 * A Player's or Staff member's photo (Story 2.5): any image from the camera or gallery, shown at once with "Removing
 * background…" while MediaPipe cuts the person out on the phone; the transparent WebP is uploaded by the outbox before
 * set_photo. If removal fails: Try again, or keep the photo with its background (stored is_cutout = false).
 */
function PhotoSection({ id, name, photo, form, run }: { id: string; name: string; photo: Photo | null; form: RegistrationForm; run: Run }) {
  const [phase, setPhase] = useState<'idle' | 'removing' | 'failed'>('idle')
  const [preview, setPreview] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const picked = useRef<HTMLCanvasElement | null>(null)
  const inputId = useId()
  // A cancelled change shows the saved photo again.
  const rev = useContext(Revert)
  const [seen, setSeen] = useState(rev)
  if (seen !== rev) {
    setSeen(rev)
    setPreview((old) => (old && URL.revokeObjectURL(old), null))
    picked.current = null
  }
  const show = (blob: Blob | null) => setPreview((old) => {
    if (old) URL.revokeObjectURL(old)
    return blob && URL.createObjectURL(blob)
  })

  async function pick(file: File | undefined) {
    if (!file || phase === 'removing') return
    setProblem(null)
    try {
      picked.current = await toCanvas(file, PHOTO_MAX)
    } catch {
      return setProblem(t(messages.photo_unreadable))
    }
    picked.current.toBlob(show)
    await cut()
  }
  async function cut() {
    const canvas = picked.current
    if (!canvas) return
    setProblem(null)
    setPhase('removing')
    let blob: Blob
    try {
      blob = await removeBackground(canvas, PHOTO_LIMIT)
    } catch (err) {
      if (!(err instanceof RangeError)) return setPhase('failed')
      setPhase('idle')
      return setProblem(t(messages.image_too_large))
    }
    await store(blob, true)
  }
  async function keep() {
    const canvas = picked.current
    if (!canvas) return
    let blob: Blob
    try {
      blob = await encodeImage(canvas, PHOTO_LIMIT)
    } catch {
      return setProblem(t(messages.image_too_large))
    }
    await store(blob, false)
  }
  async function store(blob: Blob, cutout: boolean) {
    setPhase('idle')
    show(blob)
    const path = `${form.team.tournamentId}/${form.team.id}/${id}/${crypto.randomUUID()}.webp`
    const refused = await run('set_photo', { person_id: id, photo_path: path, is_cutout: cutout }, id,
      { bucket: photoBucket, path, blob, contentType: blob.type || 'image/webp', upsert: false },
      photo ? changeAsk(name, [[t('photo'), t('the current photo'), t('the new photo')]]) : 'given')
    // Refused (upload or command): the stored photo, if any, shows again.
    if (refused) show(null)
    picked.current = null
    setProblem(refused)
  }
  async function download() {
    setProblem(null)
    try {
      await downloadAsPng(photo!.url!, name)
    } catch {
      setProblem(t(messages.photo_download_failed))
    }
  }

  const src = preview ?? photo?.url
  return (
    <section className="photo" aria-label={t('Photo of {name}', { name })}>
      <h3 className="body-strong">{t('Photo')}</h3>
      {src && <img className="photo-image" src={src} alt={t('Photo of {name}', { name })} />}
      {phase === 'idle' && photo && <p className="meta">{photo.cutout ? t('Background removed') : t('Kept with its background')}</p>}
      <p role="status" className="body">{phase === 'removing' ? t('Removing background…') : ''}</p>
      {phase === 'failed' && (
        <div className="photo-failed">
          <p role="alert" className="body-strong">{t(messages.cutout_failed)}</p>
          <PrimaryButton label={t('Try removing the background again')} onClick={() => void cut()} />
          <SecondaryButton label={t('Keep the photo with its background')} onClick={() => void keep()} />
        </div>
      )}
      <input id={inputId} className="ui-visually-hidden file-input" type="file" accept="image/*" disabled={phase === 'removing'}
        onChange={(ev) => (void pick(ev.target.files?.[0]), (ev.target.value = ''))} />
      <label htmlFor={inputId} className="ui-button ui-secondary file-button" aria-disabled={phase === 'removing' || undefined}>
        {photo || preview ? t('Change photo') : t('Add photo')}
      </label>
      {photo?.url && phase === 'idle' && <SecondaryButton label={t('Download the photo as PNG')} onClick={() => void download()} />}
      <Problem text={problem} />
    </section>
  )
}

function RoleSelect({ roles, value, onChange }: { roles: string[]; value: string; onChange: (v: string) => void }) {
  const id = useId()
  return (
    <div className="ui-field">
      <label htmlFor={id} className="body-strong">{t('Role')}</label>
      <select id={id} name="staff-role" className="ui-input" value={value} onChange={(e) => onChange(e.target.value)}>
        {roles.map((r) => <option key={r} value={r}>{roleLabel(r)}</option>)}
      </select>
    </div>
  )
}

function AddStaff({ form, run }: { form: RegistrationForm; run: Run }) {
  const { ref, showErrors, values, clearErrors } = useForm()
  const roles = form.rules.staffRoles
  const [key, setKey] = useState(0)
  const [role, setRole] = useState(roles[0] ?? '')
  const [problem, setProblem] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  if (!roles.length) return <p className="body">{t('The Line-up rules allow no Staff for this Season.')}</p>
  const picked = roles.includes(role) ? role : roles[0]!

  async function add() {
    const v = values()
    if (!v || busy) return
    setBusy(true)
    setProblem(null)
    const id = crypto.randomUUID()
    await noteNew(id)
    const code = form.team.code
    const p = await run('add_staff', { staff_id: id, name: v['staff-name'], role: picked }, undefined, undefined,
      { title: t('Add {name} to {code}?', { name: v['staff-name']!, code }), before: t('{code} has {n} Staff', { code, n: form.staff.length }),
        after: t('{code} has {n} Staff, with {name} as {role}', { code, n: form.staff.length + 1, name: v['staff-name']!, role: roleLabel(picked) }), actionLabel: t('Add {name}', { name: v['staff-name']! }) })
    setBusy(false)
    if (p === CANCELLED) return
    if (p) return setProblem(p)
    setNotice(t('{name} added as {role}.', { name: v['staff-name']!, role: roleLabel(picked) }))
    clearErrors()
    setKey((n) => n + 1)
  }

  return (
    <form key={key} ref={ref} noValidate className="squad-add" onSubmit={(e) => (e.preventDefault(), void add())}>
      <h3 className="body-strong">{t('Add staff')}</h3>
      <p role="status" className="body squad-toast">{notice}</p>
      <Field label={t("Staff member's name")} name="staff-name" value="" onSave={() => {}} required requiredMessage={t(messages.staff_name_required)}
        validate={checkName} showErrors={showErrors} autoComplete="off" />
      <RoleSelect roles={roles} value={picked} onChange={setRole} />
      <Problem text={problem} />
      <PrimaryButton label={t('Add this Staff member')} onClick={() => void add()} {...blocked(busy && t('Adding the Staff member…'))} />
    </form>
  )
}

function StaffCard({ staff: s, form, run }: { staff: StaffMember; form: RegistrationForm; run: Run }) {
  const [open, setOpen] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const rev = useContext(Revert)
  const confirming = useContext(Confirming)
  const save = async (args: Record<string, unknown>) => setProblem(await run('edit_staff', { staff_id: s.id, ...args }, s.id, undefined, changeAsk(s.name, [
    ...('name' in args ? [[t('name'), s.name, String(args.name)] as Part] : []),
    ...('role' in args ? [[t('role'), roleLabel(s.role), roleLabel(String(args.role))] as Part] : []),
  ])))
  // A role the rules no longer allow still shows, so the person sees what to change.
  const roles = form.rules.staffRoles.includes(s.role) ? form.rules.staffRoles : [s.role, ...form.rules.staffRoles]
  return (
    <div className="squad-card">
      <button type="button" className="squad-open" onClick={() => setOpen(true)}>
        <span className="squad-face"><Avatar name={s.name} photo={s.photo} /></span>
        <span className="body-strong squad-name"><span className="ui-visually-hidden">{t('Open')} </span>{s.name}</span>
        <span className="meta"> {roleLabel(s.role)}</span>
      </button>
      <Sheet open={open} stackable title={s.name} closeLabel={t("Close {name}'s card", { name: s.name })} onClose={() => setOpen(false)}>
      {({ close }) => <div className="squad-card-body">
      <Field key={rev} label={t("Staff member's name")} value={s.name} onSave={(name) => void save({ name })} required
        requiredMessage={t(messages.staff_name_required)} validate={checkName} autoComplete="off" />
      <RoleSelect roles={roles} value={s.role} onChange={(role) => void save({ role })} />
      <Problem text={problem} />
      <PhotoSection id={s.id} name={s.name} photo={s.photo} form={form} run={run} />
      <DestructiveButton label={t('Remove from the Staff')} accessibleLabel={t('Remove {name} from the Staff', { name: s.name })} sheetTitle={t('Remove {name}?', { name: s.name })}
        before={`${s.name}, ${roleLabel(s.role)}`} after={t('Removed from the Staff')} actionLabel={t('Remove {name}', { name: s.name })}
        note={confirming ? t(messages.logged_note) : undefined}
        onConfirm={() => void run('remove_staff', { staff_id: s.id }, s.id, undefined, 'given').then(setProblem)} />
      <SecondaryButton label={t("Close {name}'s card", { name: s.name })} onClick={close} />
      </div>}
      </Sheet>
    </div>
  )
}

/** What the Squad still needs before it can be sent, counted from the form itself; each Player without a document opens their card. */
function Progress({ form }: { form: RegistrationForm }) {
  const { starters, maxBench } = form.rules
  const g = squadProgress(form.players, starters, starters !== null && maxBench !== null ? starters + maxBench : null, form.organiser)
  const show = (id: string) => {
    document.getElementById(`player-${id}`)?.querySelector<HTMLButtonElement>('.squad-open')?.click()
  }
  return (
    <section className="card squad-progress" id="step-documents">
      <h2 className="body-strong">{t('Registration progress')}</h2>
      <ul className="squad-steps">
        <li>
          <span className="body">{t('Players')} <span className="body-strong">{g.max !== null ? `${g.count} / ${g.max}` : g.count}</span></span>
          {g.short ? <StatusPill state="pending" label={t('{n} more needed', { n: g.short })} />
            : g.over ? <StatusPill state="pending" label={t('{n} over the limit', { n: g.over })} />
            : g.count > 0 && <StatusPill state="done" label={t('Enough Players')} />}
        </li>
        <li>
          <span className="body">{t('Documents')} <span className="body-strong">{g.documents} / {g.count}</span></span>
          {g.count > 0 && (g.noDocument.length ? <StatusPill state="pending" label={t('{n} missing', { n: g.noDocument.length })} />
            : <StatusPill state="done" label={t('All added')} />)}
        </li>
        <li>
          <span className="body">{t('Photos')} <span className="body-strong">{g.photos} / {g.count}</span></span>
          <span className="meta">{t('optional')}</span>
        </li>
      </ul>
      {g.noDocument.length > 0 && (
        <>
          <h3 className="body-strong">{t('Still needs a document')}</h3>
          <div className="squad-gaps">
            {g.noDocument.map((p) => <SecondaryButton key={p.id} label={t("Add {name}'s document", { name: p.name })} onClick={() => show(p.id)} />)}
          </div>
        </>
      )}
    </section>
  )
}

type Row = { id: string; name: string; shirt: string; dob: string; error: string | null }
const blankRows = (): Row[] => [0, 1, 2].map(() => ({ id: crypto.randomUUID(), name: '', shirt: '', dob: '', error: null }))

/**
 * Quick add: several Players at once with only name, shirt number and date of birth (what add_player needs); documents and
 * photos are added later in each Player's card. Rows with a problem stay with it in words; the others are sent. A row keeps
 * its Player id until it is sent, so a retry never adds the same Player twice.
 */
function QuickAdd({ form, run }: { form: RegistrationForm; run: Run }) {
  const [open, setOpen] = useState(false)
  const [rows, setRows] = useState(blankRows)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const set = (id: string, f: Partial<Row>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...f, error: null } : r)))

  async function save() {
    if (busy) return
    const filled = rows.filter((r) => r.name.trim() || r.shirt.trim() || r.dob)
    const check = (r: Row) => {
      const shirt = r.shirt.trim()
      if (!r.name.trim()) return t(messages.player_name_required)
      if (!shirt) return t(messages.shirt_required)
      if (filled.some((o) => o !== r && o.shirt.trim() !== '' && Number(o.shirt) === Number(shirt))) return t('Shirt number {v} is used twice in this list.', { v: shirt })
      if (!r.dob) return t(messages.dob_required)
      return checkName(r.name.trim()) ?? shirtCheck(form.players)(shirt) ?? checkDob(r.dob)
    }
    setBusy(true)
    setNotice('')
    let added = 0
    const kept: Row[] = []
    for (const r of filled) {
      const error = check(r)
      if (error) { kept.push({ ...r, error }); continue }
      await noteNew(r.id)
      const why = await run('add_player', { player_id: r.id, name: r.name.trim(), shirt_number: Number(r.shirt), date_of_birth: r.dob, consent: false })
      if (why) kept.push({ ...r, error: why })
      else added++
    }
    setBusy(false)
    setRows(kept.length ? kept : blankRows())
    setNotice(kept.length ? t('{added} added. Fix the rows below.', { added }) : t('{added} added.', { added }))
  }

  return (
    <>
      <SecondaryButton label={t('Add several players at once')} onClick={() => (setNotice(''), setOpen(true))} />
      <Sheet open={open} title={t('Add several players')} onClose={() => setOpen(false)}>
        {({ close }) => (
          <form noValidate className="squad-add" onSubmit={(e) => (e.preventDefault(), void save())}>
            <p className="meta">{t('Name, shirt number and date of birth now. Add documents and photos later from each Player.')}</p>
            <p role="status" className="body squad-toast">{notice}</p>
            {rows.map((r, i) => (
              <fieldset key={r.id} className="squad-document">
                <legend className="body-strong">{t('Player {n}', { n: i + 1 })}</legend>
                <div className="ui-field">
                  <label htmlFor={`${r.id}-name`} className="body-strong">{t("Player's name")}</label>
                  <input id={`${r.id}-name`} className="ui-input" value={r.name} autoComplete="off" aria-invalid={!!r.error || undefined}
                    onChange={(e) => set(r.id, { name: e.target.value })} />
                </div>
                <div className="squad-pair">
                  <div className="ui-field">
                    <label htmlFor={`${r.id}-shirt`} className="body-strong">{t('Shirt number')}</label>
                    <input id={`${r.id}-shirt`} className="ui-input" value={r.shirt} inputMode="numeric" autoComplete="off" aria-invalid={!!r.error || undefined}
                      onChange={(e) => set(r.id, { shirt: e.target.value })} />
                  </div>
                  <div className="ui-field">
                    <label htmlFor={`${r.id}-dob`} className="body-strong">{t('Date of birth')}</label>
                    <input id={`${r.id}-dob`} className="ui-input" type="date" value={r.dob} min="1940-01-01" max={today()} aria-invalid={!!r.error || undefined}
                      onChange={(e) => set(r.id, { dob: e.target.value })} />
                    {r.dob && <span className="meta">{formatDay(r.dob)}</span>}
                  </div>
                </div>
                <Problem text={r.error} />
                {rows.length > 1 && <SecondaryButton label={t('Remove player {n} from this list', { n: i + 1 })}
                  onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))} />}
              </fieldset>
            ))}
            <SecondaryButton label={t('Add another player row')} onClick={() => setRows((rs) => [...rs, ...blankRows().slice(0, 1)])} />
            <PrimaryButton label={t('Add these players')} onClick={() => void save()} {...blocked(busy ? t('Adding the Players…') : false)} />
            <SecondaryButton label={t('Finish adding players')} onClick={close} />
          </form>
        )}
      </Sheet>
    </>
  )
}

function Submit({ form, run }: { form: RegistrationForm; run: Run }) {
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const status = form.team.status
  const { starters } = form.rules
  // A Registration link's Team agrees to the Season's rules and signs first; an Organiser entering a paper sheet is not asked.
  const signing = !form.organiser && form.rules.terms.trim() !== '' && form.acceptance?.terms !== form.rules.terms
  const [agreed, setAgreed] = useState(false)
  const [signer, setSigner] = useState('')
  // The signature box once something is drawn in it; null while it is empty.
  const [inked, setInked] = useState<HTMLCanvasElement | null>(null)
  const signerId = useId()
  async function submit() {
    // The one rule this phone can check offline; the server checks them all.
    if (starters !== null && form.players.length < starters) {
      return setProblem(starters === 1 ? t('Squad needs at least 1 Player. You have {n}.', { n: form.players.length }) : t('Squad needs at least {starters} Players. You have {n}.', { starters, n: form.players.length }))
    }
    setBusy(true)
    let refused: string | null = null
    if (signing) {
      const blob = await new Promise<Blob | null>((done) => (inked ? inked.toBlob(done, 'image/png') : done(null)))
      if (!blob) {
        setBusy(false)
        return setProblem(t(messages.signature_upload_failed))
      }
      const path = `${form.team.tournamentId}/${form.team.id}/${crypto.randomUUID()}.png`
      refused = await run('accept_terms', { signer_name: signer.trim(), signature_path: path, terms: form.rules.terms }, undefined,
        { bucket: signatureBucket, path, blob, contentType: 'image/png', upsert: false })
    }
    setProblem(refused ?? await run('submit_team', {}))
    setBusy(false)
  }
  const tm = form.team
  const noDocument = form.organiser ? form.players.filter((p) => !hasDocument(p, true)).length : 0
  const missing = !form.organiser && !tm.logoPath ? t(messages.logo_missing) : !form.organiser && !tm.phone && !tm.email ? t(messages.contact_missing) : !signing ? false : !agreed ? t('Tick that you agree to the rules first.') : signer.trim().length < 2 ? t('Type your full name first.')
    : !inked ? t('Draw your signature first.') : false
  return (
    <section className="card" id="step-send">
      <h2 className="body-strong">{t('Review')}</h2>
      {status === 'submitted' || status === 'approved' ? (
        <>
          <StatusPill state={status === 'approved' ? 'done' : 'pending'} label={status === 'approved' ? t('Approved') : t('Submitted')} />
          <p className="body">{status === 'approved' ? t('The organiser approved this Team.')
            : t('Sent for review. You can still change the Squad until the deadline.')}</p>
        </>
      ) : (
        <>
          {signing && (
            <>
              <h3 className="body-strong">{t('Tournament rules')}</h3>
              <div className="body terms-text" tabIndex={0} role="region" aria-label={t('Tournament rules')}>{form.rules.terms}</div>
              <label className="choice body">
                <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
                {t('I have read the rules and agree to them on behalf of {team}.', { team: form.team.name })}
              </label>
              <label className="meta" htmlFor={signerId}>{t('Your full name')}</label>
              <input id={signerId} className="ui-input" value={signer} autoComplete="name" onChange={(e) => setSigner(e.target.value)} />
              <SignaturePad onInk={setInked} name={signer.trim()} />
            </>
          )}
          {!form.organiser && form.acceptance && !signing && (
            <p className="meta">{t('Signed by {name} on {date}', { name: form.acceptance.signerName, date: formatDay(inZone(form.acceptance.signedAt).date) })}</p>
          )}
          <p className="body">{t('When the Squad and Staff are complete, send them to the organiser.')}</p>
          {noDocument > 0 && <p className="meta">{t('Players who still need a document: {n}. You can send the Team now and add the documents when it arrives.', { n: noDocument })}</p>}
          <PrimaryButton label={t('Send this Team for review')} onClick={() => void submit()} {...blocked(busy ? t('Sending the Team…') : missing)} />
        </>
      )}
      <Problem text={problem} />
    </section>
  )
}

/** A small box to sign in with a finger or mouse: plain canvas and pointer events, exported as a PNG on white. */
function SignaturePad({ onInk, name }: { onInk: (inked: HTMLCanvasElement | null) => void; name: string }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const drawing = useRef(false)
  const W = 300
  const H = 120
  const paint = () => {
    const c = canvas.current
    const g = c?.getContext('2d')
    if (!c || !g) return
    const ratio = window.devicePixelRatio || 1
    c.width = W * ratio
    c.height = H * ratio
    g.scale(ratio, ratio)
    g.fillStyle = 'white'
    g.fillRect(0, 0, W, H)
    g.strokeStyle = 'black'
    g.lineWidth = 2
    g.lineCap = 'round'
    g.lineJoin = 'round'
  }
  useEffect(paint, [])
  const at = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const b = e.currentTarget.getBoundingClientRect()
    return [e.clientX - b.left, e.clientY - b.top] as const
  }
  return (
    <>
      <canvas ref={canvas} className="sign-pad" style={{ width: W, height: H }} aria-label={t('Signature box: draw your signature with a finger')}
        onPointerDown={(e) => {
          const g = e.currentTarget.getContext('2d')
          if (!g) return
          e.currentTarget.setPointerCapture(e.pointerId)
          drawing.current = true
          const [x, y] = at(e)
          g.beginPath()
          g.moveTo(x, y)
          g.lineTo(x + 0.1, y)
          g.stroke()
          onInk(e.currentTarget)
        }}
        onPointerMove={(e) => {
          if (!drawing.current) return
          const g = e.currentTarget.getContext('2d')
          const [x, y] = at(e)
          g?.lineTo(x, y)
          g?.stroke()
        }}
        onPointerUp={() => { drawing.current = false }}
        onPointerCancel={() => { drawing.current = false }} />
      <SecondaryButton label={t('Clear the signature')} onClick={() => (paint(), onInk(null))} />
      {/* For anyone who can't draw (keyboard, screen reader): the typed name, written into the box. */}
      {name.length >= 2 && <SecondaryButton label={t('Use my typed name as the signature')} onClick={() => {
        const c = canvas.current
        const g = c?.getContext('2d')
        if (!c || !g) return
        paint()
        g.fillStyle = 'black'
        g.font = 'italic 28px serif'
        g.fillText(name, 12, 72, W - 24)
        onInk(c)
      }} />}
    </>
  )
}

/** The Squad as text, once the form is closed: no date of birth or document number; the consent's name only. */
export function ClosedSquad({ form }: { form: RegistrationForm }) {
  return (
    <>
      <section className="card">
        <h2 className="body-strong">{t('Players')} · {form.players.length}</h2>
        <ul className="squad-list">
          {form.players.map((p) => <li key={p.id} className="body">
            <span>{p.name}{p.shirtNumber !== null && ` · #${p.shirtNumber}`}{p.positions.length > 0 && ` · ${positionLine(p.positions)}`} · {documentLabel(p.eligibility?.documentType ?? null) || t('no document')} · {consentLine(p)}</span>
            <PlayerHistory playerId={p.id} name={p.name} />
          </li>)}
        </ul>
      </section>
      <section className="card">
        <h2 className="body-strong">{t('Staff')} · {form.staff.length}</h2>
        <ul className="squad-list">
          {form.staff.map((s) => <li key={s.id} className="body">{s.name} · {roleLabel(s.role)}</li>)}
        </ul>
      </section>
    </>
  )
}
