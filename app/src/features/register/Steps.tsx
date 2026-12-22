import type { RegistrationForm } from '../../domain/registration'
import { squadProgress } from '../../domain/squadProgress'
import { t } from '../../lang'

type Step = { id: string; label: string; done: boolean; detail: string; optional?: true }

/** What the Team still needs, in order; the same rules submit_team checks (migration 0083). Staff is the one optional step. */
function stepsOf(form: RegistrationForm): Step[] {
  const { starters, maxBench, terms } = form.rules
  const g = squadProgress(form.players, starters, starters !== null && maxBench !== null ? starters + maxBench : null)
  const tm = form.team
  const signing = terms.trim() !== '' && form.acceptance?.terms !== terms
  return [
    { id: 'step-team', label: t('Team'), done: !!tm.logoPath && !!(tm.phone || tm.email), detail: tm.logoPath ? t('add a phone number or an email') : t('add the logo') },
    { id: 'step-players', label: t('Players'), done: g.count > 0 && !g.short && !g.over,
      detail: g.short ? t('{n} more needed', { n: g.short }) : g.over ? t('{n} over the limit', { n: g.over }) : t('add the first one') },
    { id: 'step-documents', label: t('Documents'), done: g.count > 0 && !g.noDocument.length, detail: t('{n} missing', { n: g.noDocument.length }) },
    { id: 'step-staff', label: t('Staff'), done: form.staff.length > 0, detail: '', optional: true },
    { id: 'step-send', label: signing ? t('Sign and send') : t('Send'), done: tm.status === 'submitted' || tm.status === 'approved', detail: '' },
  ]
}

function goTo(id: string) {
  const section = document.getElementById(id)
  const heading = section?.querySelector<HTMLElement>('h2')
  section?.scrollIntoView()
  if (!heading) return
  heading.tabIndex = -1
  heading.focus({ preventScroll: true })
}

/** The bar kept at the top of a Team's own form (FT-17): how far it is, what comes next, and a way to each part of the page. */
export function Steps({ form }: { form: RegistrationForm }) {
  const steps = stepsOf(form)
  const needed = steps.filter((s) => !s.optional)
  const done = needed.filter((s) => s.done).length
  const next = needed.find((s) => !s.done)
  const count = t('{done} of {n} steps done', { done, n: needed.length })
  return (
    <nav className="register-steps" aria-label={t('Registration steps')}>
      <p className="meta" role="status"><span className="body-strong">{count}</span>{next && <> · {t('Next: {step}', { step: next.detail ? `${next.label}, ${next.detail}` : next.label })}</>}</p>
      <progress value={done} max={needed.length} aria-label={count} />
      <ol>
        {steps.map((s) => (
          <li key={s.id}>
            <button type="button" className={s.done ? 'step-done' : s === next ? 'step-next' : undefined} onClick={() => goTo(s.id)}>
              <span className="step-mark" aria-hidden="true">{s.done ? '✓' : s.optional ? '+' : needed.indexOf(s) + 1}</span>
              <span>{s.label}</span>
              <span className="ui-visually-hidden">, {s.done ? t('done') : s.optional ? t('optional') : t('to do')}</span>
            </button>
          </li>
        ))}
      </ol>
    </nav>
  )
}
