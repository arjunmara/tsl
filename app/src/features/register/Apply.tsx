import { useEffect, useRef, useState } from 'react'
import { hasSession, signInAnonymously, signOut } from '../../domain/auth'
import { formatDay } from '../../domain/format'
import { messageFor, messages } from '../../domain/messages'
import { appliedHere, applyInfo, applyTeam, keepApplied, keepDraft, keptDraft, newApplication, type Application, type Applied, type ApplyInfo } from '../../domain/registration'
import { registrationUrl } from '../../domain/teams'
import { t } from '../../lang'
import { PrimaryButton, SecondaryButton } from '../../ui/Button'
import { Field } from '../../ui/Field'
import { LangToggle } from '../../ui/LangToggle'
import { blocked, checkEmail, useForm } from '../auth/form'
import { Problem } from '../auth/Screen'
import { Turnstile } from '../auth/Turnstile'

// As the server's check (0080): 6 to 19 digits, single spaces or hyphens between them, an optional + first.
export const PHONE = /^\+?[0-9]([ -]?[0-9]){5,18}$/
const problemFor = (code: string | null) =>
  code === 'registration_closed' || code?.startsWith('season_') ? t(messages.apply_closed) : code === 'link_dead' ? t(messages.apply_off) : messageFor(code)

/**
 * /register?apply=<key>: the Season's open sign-up link (FT-12). A Team's manager types the Team's name and a phone number, an email or both; the Team is
 * added as invited with a Registration link made on this phone, and the manager goes on to its form like any invited Team. The anonymous
 * session (and its CAPTCHA) starts only when they register, not when the page opens.
 */
export function Apply({ applyKey }: { applyKey: string }) {
  const [info, setInfo] = useState<ApplyInfo | 'loading' | 'off' | 'offline'>('loading')
  const [attempt, setAttempt] = useState(0)
  const [mine, setMine] = useState(() => appliedHere(applyKey))
  const [made, setMade] = useState<Applied | null>(null)
  const [another, setAnother] = useState(false)
  const [busy, setBusy] = useState<'captcha' | 'sending' | null>(null)
  const [captchaKey, setCaptchaKey] = useState(0)
  const [problem, setProblem] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  // The try in hand, kept on the phone until it has a final answer: sent again as the same command when its answer was lost (even after
  // a reload, which finds the form filled as it was), so one Team is made and its link's token is never lost.
  const [kept] = useState(() => keptDraft(applyKey))
  const draft = useRef<Application | null>(kept)
  const [name, setName] = useState(kept?.name ?? '')
  const [contact, setContact] = useState(kept?.contact ?? '')
  const [email, setEmail] = useState(kept?.email ?? '')
  const { ref, showErrors, values } = useForm()

  useEffect(() => {
    let live = true
    void applyInfo(applyKey).then((r) => live && setInfo('code' in r ? 'offline' : r.info ?? 'off'))
    return () => {
      live = false
    }
  }, [applyKey, attempt])

  const forget = () => ((draft.current = null), keepDraft(applyKey, null))

  /** fresh: this session was just made, so "not signed in" is a real refusal, not an old session to replace. */
  async function send(fresh: boolean) {
    const d = draft.current
    if (!d) return
    setBusy('sending')
    const r = await applyTeam(applyKey, d)
    if (r.code === 'not_signed_in' && !fresh) {
      await signOut()
      return setBusy('captcha')
    }
    setBusy(null)
    if (r.ok) {
      const a = { name: d.name, token: d.token }
      keepApplied(applyKey, a)
      forget()
      setMine((m) => [...m, a])
      setAnother(false)
      return setMade(a)
    }
    // Offline or unsure: the same command goes again. Any other answer is final, so the next try is a new one.
    if (r.code !== 'offline' && r.code !== 'unknown') forget()
    setProblem(problemFor(r.code))
  }

  async function submit() {
    const v = values()
    if (!v || busy) return
    setProblem(null)
    const n = v['team-name']!
    const c = v['contact']!
    const m = v['email']!
    if (!c && !m) return setProblem(t(messages.contact_required))
    if (draft.current?.name !== n || draft.current.contact !== c || (draft.current.email ?? '') !== m) draft.current = await newApplication(n, c, m)
    keepDraft(applyKey, draft.current)
    if (await hasSession()) return send(false)
    setBusy('captcha')
  }

  async function signIn(captcha: string | null) {
    if (captcha === null) return
    const failure = await signInAnonymously(captcha)
    setCaptchaKey((k) => k + 1)
    if (!failure) return send(true)
    setBusy(null)
    setProblem(messageFor(failure.code))
  }

  async function copy(a: Applied) {
    const url = registrationUrl(a.token)
    try {
      await navigator.clipboard.writeText(url)
      setNotice(t("Link copied. Paste it somewhere you'll find it again, like a message to yourself."))
    } catch {
      setNotice(t('Copy this link and keep it: {url}', { url }))
    }
  }
  const share = (a: Applied) => void navigator.share({ title: t("{name}'s registration link", { name: a.name }), url: registrationUrl(a.token) }).catch(() => {})
  const open = (a: Applied) => location.assign(registrationUrl(a.token))

  const day = typeof info === 'object' && info.deadline ? formatDay(info.deadline) : null
  return (
    <main className="screen register">
      <header className="register-bar">
        {typeof info === 'object' && <p className="meta">{info.tournament} · {t('Season {n}', { n: info.season })}</p>}
        <h1 className="title">{t('Register your Team')}</h1>
        <LangToggle />
      </header>
      {info === 'loading' && <p className="body" aria-busy="true">{t('Opening the sign-up page…')}</p>}
      {info === 'off' && <Problem text={t(messages.apply_off)} />}
      {info === 'offline' && (
        <>
          <Problem text={t(messages.offline)} />
          <SecondaryButton label={t('Try the link again')} onClick={() => (setInfo('loading'), setAttempt((n) => n + 1))} />
        </>
      )}
      {made ? (
        <section className="card">
          <h2 className="body-strong">{t('{name} is registered', { name: made.name })}</h2>
          <p className="body">{t("Save your Team's link before you go on. It is the only way back to your Team's form. If you lose it, ask the organiser for a new one.")}</p>
          <SecondaryButton label={t("Copy my Team's link")} onClick={() => void copy(made)} />
          {'share' in navigator && <SecondaryButton label={t("Share my Team's link")} onClick={() => share(made)} />}
          <p role="status" className="meta">{notice}</p>
          <p className="body">{t('Next, add your Players and Staff, then send the Team to the organiser for review.')}</p>
          <PrimaryButton label={t("Open my Team's form")} onClick={() => open(made)} />
        </section>
      ) : typeof info === 'object' && (
        <>
          {mine.length > 0 && (
            <section className="card">
              <h2 className="body-strong">{t('Registered from this phone')}</h2>
              {mine.map((a) => <SecondaryButton key={a.token} label={t("Open {name}'s form", { name: a.name })} onClick={() => open(a)} />)}
            </section>
          )}
          {!info.open ? <p className="body-strong">{t(messages.apply_closed)}</p> : mine.length > 0 && !another ? (
            <SecondaryButton label={t('Register another Team')} onClick={() => setAnother(true)} />
          ) : (
            <section className="card">
              <p className="body">{day ? t('Register your Team for {tournament}. Open until {day}.', { tournament: info.tournament, day })
                : t('Register your Team for {tournament}.', { tournament: info.tournament })}</p>
              <form ref={ref} noValidate onSubmit={(e) => (e.preventDefault(), void submit())}>
                <Field label={t('Team name')} name="team-name" value={name} onSave={setName} required requiredMessage={t(messages.team_name_required)}
                  validate={(v) => (v.length > 80 ? t(messages.name_long) : null)} showErrors={showErrors} autoComplete="organization" />
                <Field label={t('Your phone number')} name="contact" value={contact} onSave={setContact} inputMode="tel" autoComplete="tel"
                  validate={(v) => (PHONE.test(v) ? null : t(messages.contact_invalid))} showErrors={showErrors}
                  emptyHint={t('The organiser calls this number about your Team.')} />
                <Field label={t('Your email')} name="email" type="email" value={email} onSave={setEmail} inputMode="email" autoComplete="email"
                  validate={(v) => checkEmail(v) && t(messages.contact_email_invalid)} showErrors={showErrors}
                  emptyHint={t('A phone number or an email is needed. You can add both.')} />
                <Problem text={problem} />
                {busy === 'captcha' && (
                  <>
                    <p className="body">{t(messages.captcha_wait)}</p>
                    <Turnstile key={captchaKey} quiet onToken={(token) => void signIn(token)} />
                  </>
                )}
                <PrimaryButton label={t('Register this Team')} onClick={() => void submit()} {...blocked(busy !== null && t('Registering your Team…'))} />
              </form>
            </section>
          )}
        </>
      )}
    </main>
  )
}
