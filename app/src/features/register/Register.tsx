import { useEffect, useId, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { hasSession, signInAnonymously, signOut } from '../../domain/auth'
import { serverNow } from '../../domain/clock'
import { forgetRefused, queuedFor, send, useOutbox, type Upload } from '../../domain/commands'
import { formatDay } from '../../domain/format'
import { resizeImage } from '../../domain/image'
import { messageFor, messages } from '../../domain/messages'
import { t } from '../../lang'
import {
  closesAt, forgetForm, lastOpenDay, overlayForm, redeem, reopened, registrationClosed, registrationForm, type RegistrationForm,
} from '../../domain/registration'
import { teamLogoBucket, teamLogoUrl } from '../../domain/teamLogo'
import { CODE, sha256Hex, TOKEN } from '../../domain/teamCode'
import { SecondaryButton } from '../../ui/Button'
import { LangToggle } from '../../ui/LangToggle'
import { Field } from '../../ui/Field'
import { KitDot } from '../../ui/KitDot'
import { StatusPill } from '../../ui/StatusPill'
import { checkEmail } from '../auth/form'
import { Problem } from '../auth/Screen'
import { Turnstile } from '../auth/Turnstile'
import { teamStatusLabel } from '../home/Teams'
import { SaveStatusBar } from '../save-status/SaveStatusBar'
import { token } from '../../ui/brand'
import { ColourField } from '../setup/Setup'
import { Apply, PHONE } from './Apply'
import { ClosedSquad, Squad } from './Squad'
import { Steps } from './Steps'

type State = { step: 'loading' | 'captcha' | 'bad' | 'dead' } | { step: 'problem'; text: string } | { step: 'form'; form: RegistrationForm; hash: string }

/** /register: a Team's own form from its Registration link (#<token>), or the Season's open sign-up link (?apply=<key>, FT-12). */
export function Register() {
  const applyKey = location.hash.length > 1 ? null : new URLSearchParams(location.search).get('apply')
  return applyKey ? <Apply applyKey={applyKey} /> : <TeamLink />
}

/**
 * /register#<token>: a Team manager's own Team form (AD-19). Sealed: no App bar, tabs, Settings or link to anywhere
 * else. The page's anonymous session (its own storage key, see domain/supabase.ts) redeems the token for a grant to
 * this one Team; every read and change is fenced by that grant on the server.
 */
function TeamLink() {
  const token = location.hash.slice(1)
  const [state, setState] = useState<State>({ step: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [captchaKey, setCaptchaKey] = useState(0)
  // Another link opened in this tab changes only the fragment: start again from it.
  useEffect(() => {
    const h = () => location.reload()
    window.addEventListener('hashchange', h)
    return () => window.removeEventListener('hashchange', h)
  }, [])

  useEffect(() => {
    let live = true
    const show = (s: State) => live && setState(s)
    void (async () => {
      if (!TOKEN.test(token)) return show({ step: 'bad' })
      const hash = await sha256Hex(token)
      if (!(await hasSession())) return show({ step: 'captcha' })
      const r = await redeem(token)
      if (r.code === 'not_signed_in') {
        await signOut()
        return show({ step: 'captcha' })
      }
      if (r.code === 'link_dead') {
        forgetForm()
        return show({ step: 'dead' })
      }
      // Offline (or any other trouble redeeming): the form this phone last read through this link, if any.
      if (!r.ok && r.code !== 'offline' && r.code !== 'unknown') return show({ step: 'problem', text: messageFor(r.code) })
      const f = await registrationForm(hash)
      if ('form' in f) {
        const queued = await queuedFor(f.form.team.id)
        return show({ step: 'form', hash, form: overlayForm(f.form, queued) })
      }
      show(f.code === 'link_dead' ? { step: 'dead' }
        : { step: 'problem', text: t(f.code === 'offline' ? messages.offline : messages.registration_unknown) })
    })()
    return () => {
      live = false
    }
  }, [token, attempt])

  async function signIn(captcha: string | null) {
    if (captcha === null) return
    setState({ step: 'loading' })
    const failure = await signInAnonymously(captcha)
    setCaptchaKey((k) => k + 1)
    if (failure) setState({ step: 'problem', text: failure.message })
    else setAttempt((n) => n + 1)
  }

  const again = <SecondaryButton label={t('Try the link again')} onClick={() => (setState({ step: 'loading' }), setAttempt((n) => n + 1))} />
  if (state.step === 'form') return <TeamForm key={state.hash} initial={state.form} hash={state.hash} />
  return (
    <main className="screen register">
      <h1 className="title">{t('Team registration')}</h1>
      <LangToggle />
      {state.step === 'loading' && <p className="body" aria-busy="true">{t("Opening your Team's form…")}</p>}
      {state.step === 'captcha' && (
        <>
          <p className="body">{t(messages.captcha_wait)}</p>
          <Turnstile key={captchaKey} quiet onToken={(t) => void signIn(t)} />
        </>
      )}
      {state.step === 'bad' && <Problem text={t(messages.link_incomplete)} />}
      {state.step === 'dead' && <Problem text={t(messages.link_dead)} />}
      {state.step === 'problem' && (
        <>
          <Problem text={state.text} />
          {again}
        </>
      )}
    </main>
  )
}

/**
 * The Team form: open until the link closes (fields save on leaving them), then read-only by itself. The clock is read
 * every 15 s, but not while a field has focus, so a change being typed at the close is still sent (the server judges it).
 */
function TeamForm({ initial, hash }: { initial: RegistrationForm; hash: string }) {
  const [form, setForm] = useState(initial)
  const [now, setNow] = useState(() => serverNow().getTime())
  useEffect(() => {
    const t = setInterval(() => document.activeElement?.matches('input, textarea, select') || setNow(serverNow().getTime()), 15_000)
    return () => clearInterval(t)
  }, [])
  const waiting = useOutbox().entries.length > 0
  const closed = registrationClosed(form, now)
  const end = closesAt(form)
  const minutes = end === null ? Infinity : Math.ceil((end - now) / 60_000)
  // An approved or withdrawn Team is read-only for its manager (Story 2.8); the server refuses changes too.
  const status = form.team.status
  const locked = status === 'approved' || status === 'withdrawn'
  const last = lastOpenDay(form)
  const day = last ? formatDay(last) : null
  async function load() {
    const f = await registrationForm(hash)
    return 'form' in f ? overlayForm(f.form, await queuedFor(f.form.team.id)) : null
  }

  return (
    <main className="screen register">
      <header className="register-bar">
        <p className="meta">{form.tournamentName} · {t('Season {n}', { n: form.seasonNumber })}</p>
        <h1 className="title">{t('Team registration')}</h1>
        <LangToggle />
      </header>
      {!closed && !locked && <Steps form={form} />}
      {((!closed && !locked) || waiting) && <SaveStatusBar />}
      {status === 'returned' && (
        <section className="deadline-banner">
          <p className="body-strong">{t('The organiser returned this Team with a note:')}</p>
          {form.team.returnNote && <p className="body">{form.team.returnNote}</p>}
          <p className="body">{t('Change what the note asks for, then send this Team for review again.')}</p>
        </section>
      )}
      {locked && (
        <section className="deadline-banner">
          <p className="body-strong">{status === 'approved' ? t('The organiser approved this Team.') : t('The organiser withdrew this Team.')}</p>
          <p className="body">{status === 'approved' ? t('This form can only be read now. To change anything, ask the organiser.')
            : t("It won't play in this Season. This form can only be read.")}</p>
        </section>
      )}
      <section className="deadline-banner" aria-live="polite">
        {closed ? (
          <>
            <p className="body-strong">{day ? t('Registration closed on {day}.', { day }) : t('Registration is closed.')}</p>
            <p className="body">{t('To change anything now, ask the organiser.')}</p>
          </>
        ) : (
          <>
            {reopened(form) && <p className="body">{t('The organiser reopened this form: {reason}', { reason: form.team.reopenReason ?? '' })}</p>}
            {minutes <= 30 ? <p className="body-strong">{minutes === 1 ? t('Closes in 1 minute') : t('Closes in {n} minutes', { n: minutes })}</p>
              : day && <p className="body-strong">{t('Open until {day}.', { day })}</p>}
            <p className="body">{t('After that this form can only be read.')}</p>
          </>
        )}
      </section>
      {closed || locked ? <ClosedTeam form={form} /> : <TeamEditor form={form} setForm={setForm} load={load} />}
    </main>
  )
}

/** The Team, Squad and Staff as text: no inputs, no date of birth. */
export function ClosedTeam({ form }: { form: RegistrationForm }) {
  return (
    <>
      <TeamCard form={form} />
      {form.seasonStatus === 'finished' && <p className="meta">{t(messages.season_finished)}</p>}
      <ClosedSquad form={form} />
    </>
  )
}

function TeamCard({ form }: { form: RegistrationForm }) {
  const tm = form.team
  return (
    <section className="card">
      <h2 className="body-strong">{tm.name}</h2>
      <StatusPill state={tm.status === 'approved' ? 'done' : 'pending'} label={t(teamStatusLabel[tm.status])} />
      <p className="body">{t('Team code {code}', { code: tm.code })}</p>
      <p className="body register-kit">{tm.kitColour ? <>{t('Kit colour')} <KitDot colour={tm.kitColour} /></> : t('No kit colour yet')}</p>
      {form.organiser && tm.phone && <p className="body">{t('Phone number')}: <a href={`tel:${tm.phone}`}>{tm.phone}</a></p>}
      {form.organiser && tm.email && <p className="body">{t('Email')}: <a href={`mailto:${tm.email}`}>{tm.email}</a></p>}
    </section>
  )
}

/**
 * Team details, Players, Staff, Eligibility and photos, each saved on leaving it through the same commands for the Team
 * manager (their grant) and the Organiser (their membership). load: the form read again with pending changes laid over.
 */
export function TeamEditor({ form, setForm, load }: {
  form: RegistrationForm; setForm: Dispatch<SetStateAction<RegistrationForm>>; load: () => Promise<RegistrationForm | null>
}) {
  const [problem, setProblem] = useState<string | null>(null)
  const [kit, setKit] = useState(form.team.kitColour)
  // With no kit colour yet the picker shows a placeholder; leaving it untouched must not save that.
  const picked = useRef(false)
  const tm = form.team

  async function reload() {
    const next = await load()
    if (!next) return
    setForm(next)
    setKit(next.team.kitColour)
  }

  async function save(change: { name?: string; code?: string; kit_colour?: string }) {
    setProblem(null)
    setForm((f) => ({ ...f, team: { ...f.team, ...('name' in change ? { name: change.name! } : {}),
      ...('code' in change ? { code: change.code! } : {}), ...('kit_colour' in change ? { kitColour: change.kit_colour! } : {}) } }))
    const r = await send('edit_team', { team_id: tm.id, ...change }, { scope: tm.id, versionOf: tm.id })
    // A conflict waits in the hand-back sheet (Keep theirs / Send mine); any other refusal is said here and dropped.
    if (!r.ok && r.code !== 'queued' && r.code !== 'version_conflict') {
      if (r.commandId) void forgetRefused(r.commandId)
      setProblem(messageFor(r.code))
    }
    void reload()
  }

  /** The logo or a contact (FT-17): each on its own, so nothing here can conflict with a change to the name, code or colour. */
  async function saveProfile(change: { logo_path?: string; phone?: string; email?: string }, upload?: Upload) {
    setProblem(null)
    setForm((f) => ({ ...f, team: { ...f.team, ...(upload ? { logoPath: upload.path, logoBlob: upload.blob } : {}),
      ...('phone' in change ? { phone: change.phone || null } : {}), ...('email' in change ? { email: change.email || null } : {}) } }))
    const r = await send('set_team_profile', { team_id: tm.id, ...change }, { scope: tm.id, ...(upload ? { upload } : {}) })
    if (!r.ok && r.code !== 'queued') {
      if (r.commandId) void forgetRefused(r.commandId)
      setProblem(r.uploadFailed ? t(messages.team_logo_failed) : messageFor(r.code))
    }
    void reload()
  }

  const logo = <LogoField form={form} onPick={(upload) => void saveProfile({ logo_path: upload.path }, upload)} />
  // A started Season: the Team's name, code and kit are fixed; an Organiser still adds its logo and changes the Squad.
  if (form.seasonStatus === 'started') {
    return (
      <>
        <TeamCard form={form} />
        <section className="card">
          {logo}
          <Problem text={problem} />
        </section>
        <Squad form={form} reload={reload} />
      </>
    )
  }
  return (
    <>
      <section className="card" id="step-team">
        <h2 className="body-strong">{t('Team')}</h2>
        {logo}
        <Field label={t('Team name')} value={tm.name} required requiredMessage={t(messages.team_name_required)} autoComplete="off"
          validate={(v) => (v.length > 80 ? t(messages.name_long) : null)} onSave={(name) => void save({ name })} />
        <Field label={t('Team code')} value={tm.code} required requiredMessage={t(messages.team_code_required)} autoComplete="off"
          validate={(v) => (CODE.test(v.toUpperCase()) ? null : t(messages.code_invalid))}
          hint={() => t('The Team code shows on the score bug. 2–5 letters or numbers.')}
          onSave={(code) => code.toUpperCase() !== tm.code && void save({ code: code.toUpperCase() })} />
        <div className="register-kit">
          <KitDot colour={kit} />
          <ColourField label={t('Kit colour')} value={kit ?? token('--ink-dark')} onInput={(c) => ((picked.current = true), setKit(c))}
            onSave={(c) => (tm.kitColour !== null || picked.current) && c !== tm.kitColour && void save({ kit_colour: c })} />
        </div>
        <h3 className="body-strong">{t('Contact')}</h3>
        <p className="meta">{t('Add a phone number, an email or both. Only the organiser sees them.')}</p>
        <Field label={t('Phone number')} value={tm.phone ?? ''} required={!form.organiser && !tm.email} requiredMessage={t(messages.contact_required)} inputMode="tel" autoComplete="tel"
          validate={(v) => (PHONE.test(v) ? null : t(messages.contact_invalid))} onSave={(phone) => phone !== (tm.phone ?? '') && void saveProfile({ phone })} />
        <Field label={t('Email')} value={tm.email ?? ''} required={!form.organiser && !tm.phone} requiredMessage={t(messages.contact_required)} type="email" inputMode="email" autoComplete="email"
          validate={(v) => checkEmail(v) && t(messages.contact_email_invalid)} onSave={(email) => email !== (tm.email ?? '') && void saveProfile({ email })} />
        <Problem text={problem} />
      </section>
      <Squad form={form} reload={reload} />
    </>
  )
}

/** The Team's logo: chosen from the camera or gallery, scaled down on the phone, saved at once (FT-17). */
function LogoField({ form, onPick }: { form: RegistrationForm; onPick: (upload: Upload) => void }) {
  const { logoBlob, logoPath, tournamentId, id } = form.team
  const [problem, setProblem] = useState<string | null>(null)
  const fileId = useId()
  // ponytail: object URLs of picked logos are not revoked; a handful per visit.
  const picked = useMemo(() => (logoBlob ? URL.createObjectURL(logoBlob) : null), [logoBlob])
  const src = picked ?? teamLogoUrl(logoPath)
  async function pick(file: File | undefined) {
    if (!file) return
    setProblem(null)
    try {
      const blob = await resizeImage(file)
      onPick({ bucket: teamLogoBucket, path: `${tournamentId}/${id}/${crypto.randomUUID()}.webp`, blob, contentType: blob.type || 'image/webp', upsert: false })
    } catch (e) {
      setProblem(t(e instanceof RangeError ? messages.image_too_large : messages.logo_unreadable))
    }
  }
  return (
    <div className="ui-field">
      <span className="body-strong">{t('Team logo')}</span>
      {src ? <img className="logo-preview" src={src} alt={t("{name}'s logo", { name: form.team.name })} />
        : <p className="meta">{form.organiser ? t('No logo yet.') : t('Needed before you can send the Team.')}</p>}
      <input id={fileId} className="ui-visually-hidden file-input" type="file" accept="image/*"
        onChange={(e) => (void pick(e.target.files?.[0]), (e.target.value = ''))} />
      <label htmlFor={fileId} className="ui-button ui-secondary file-button">{src ? t('Change the logo') : t('Choose a logo')}</label>
      <Problem text={problem} />
    </div>
  )
}
