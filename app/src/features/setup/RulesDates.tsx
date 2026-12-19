import { useContext, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { send } from '../../domain/commands'
import { BS_RANGE, formatDate, toBs } from '../../domain/format'
import { messages } from '../../domain/messages'
import type { SeasonAnswers } from '../../domain/tournaments'
import { Field } from '../../ui/Field'
import { useForm } from '../auth/form'
import { Frame, SeasonStarted, SettingsMode, useLeave } from './Frame'

type Props = { tournamentId: string; seasonId: string; initial: SeasonAnswers }
type Key = keyof SeasonAnswers

/**
 * One wizard step that edits the Season: each field saves when it is left, sending only what differs from the last
 * saved value as one versioned edit (the outbox fills in expected_version). Next saves every field, records the step
 * as finished and opens the next one.
 */
function useSeasonStep({ tournamentId, seasonId, initial }: Props, step: number, command: string, keys: readonly Key[], defaults: Partial<Record<Key, string>> = {}) {
  const navigate = useNavigate()
  const leave = useLeave(tournamentId, step)
  const { ref, showErrors, values } = useForm()
  const [saved, setSaved] = useState(initial)
  const last = useRef(initial)

  function save(fields: Partial<SeasonAnswers>) {
    const changed = Object.fromEntries(Object.entries(fields).filter(([k, v]) => v !== undefined && v !== last.current[k as Key]))
    if (!Object.keys(changed).length) return
    last.current = { ...last.current, ...changed }
    setSaved(last.current)
    // The venue is its own command: it stays editable after the Season starts, the dates don't.
    const { venue, ...rest } = changed
    const to = { scope: tournamentId, versionOf: seasonId }
    if (Object.keys(rest).length) void send(command, { season_id: seasonId, ...rest }, to)
    if (venue !== undefined) void send('set_season_venue', { season_id: seasonId, venue }, to)
  }

  function next() {
    const v = values()
    if (!v) return
    save(Object.fromEntries(keys.map((k) => [k, v[k] ?? ''])))
    void send('set_setup_step', { season_id: seasonId, step }, { scope: tournamentId })
    navigate(`/t/${tournamentId}/setup/${step + 1}`, { replace: true })
  }

  // A value that became valid after it was left (another date moved) is saved too; shown problems are not.
  function back() {
    const els = ref.current?.elements
    save(Object.fromEntries(keys.flatMap((k) => {
      const el = els?.namedItem(k) as HTMLInputElement | HTMLTextAreaElement | null
      const v = el?.value.trim() ?? ''
      // A prefilled default is saved by Next only.
      if (v && v === defaults[k] && !last.current[k]) return []
      return el && el.getAttribute('aria-invalid') !== 'true' && (v || !(DATES as readonly string[]).includes(k)) ? [[k, v]] : []
    })))
    leave()
  }
  const field = (k: Key) => ({ name: k, value: saved[k], onSave: (v: string) => save({ [k]: v }), showErrors })
  return { ref, saved, next, back, field }
}

// Code points, as the server's char_length counts them.
const atMost = (n: number, message: string) => (v: string) => ([...v].length <= n ? null : message)
const RULES = ['description', 'rules', 'photo_consent'] as const
const CONSENT_DEFAULT = "Teams agree that photos of their Players and Staff may be taken at Matches and used on this Tournament's Graphics and stream. A Player under 18 needs a parent's or guardian's consent, recorded at registration. Ask the Organiser to remove any photo."

/** The standard rules offered when the Rules field is empty; the Organiser edits them (and may write them in Nepali). */
const RULES_DEFAULT = `1. Eligibility: every Player must belong to the Team and live in, or be from, the area the Tournament names. The Organiser may ask for proof of age or residence at any time.
2. Line-up: a Team plays only the numbers of Players and Staff this Season allows. Every Player must be in the Squad sent for review.
3. Fair play: respect the referee, the opponents and the crowd. The referee's decisions on the pitch are final.
4. Cards and suspensions: a red card means the Player misses the next Match. More serious conduct can mean a longer suspension, decided by the Organiser.
5. Kick-off: a Team must be ready at the kick-off time. A Team that is late or does not turn up loses the Match as a walkover.
6. Disputes: the Organiser decides every dispute, and the decision is final.
7. If a Player is found not to belong to the Team, the Team is knocked out of the tournament (its Matches are awarded to the opponents as walkovers), fined Rs 10,000 and banned from the tournament for 2 years.`

/** Step 2, Description & rules. The photo-consent statement is needed before Next. */
export function StepTwo(props: Props) {
  // Once the Season has started only the description changes (it saves on leaving the field, no sheet); the rest is text.
  const started = useContext(SeasonStarted)
  // The default is offered only in the create flow, where Next saves it; a Settings section shows what is saved.
  const settings = useContext(SettingsMode)
  const offer = !started && !settings
  const { ref, saved, next, back, field } = useSeasonStep(props, 2, 'set_season_rules', started === 'started' ? ['description'] : RULES, offer ? { photo_consent: CONSENT_DEFAULT, rules: RULES_DEFAULT } : {})
  return (
    <Frame step={2} onBack={back} onNext={next}>
      <form ref={ref} noValidate className="wizard-fields wizard-single" onSubmit={(e) => (e.preventDefault(), next())}>
        <Field label="Description" multiline {...field('description')} validate={atMost(1000, messages.description_long)} />
        <fieldset disabled={!!started} className="wizard-fields">
          <Field label="Rules" multiline {...field('rules')} value={saved.rules || (offer ? RULES_DEFAULT : '')} validate={atMost(10000, messages.rules_long)} />
          <Field label="Photo-consent statement" multiline required requiredMessage={messages.consent_required}
            {...field('photo_consent')} value={saved.photo_consent || (offer ? CONSENT_DEFAULT : '')} validate={atMost(2000, messages.consent_long)} />
        </fieldset>
      </form>
    </Frame>
  )
}

const venueProblem = (v: string) => ([...v.trim()].length > 80 || /\p{Cc}/u.test(v) ? messages.venue_invalid : null)
const DATE_HINT = 'Shown to fans in BS and AD, like Saturday · Kartik 14, 2083 BS (31 Oct 2026).'
const DATES = ['starts_on', 'ends_on', 'registration_deadline'] as const

/** Step 3, Dates. Each date shows in BS and AD; a deadline after the start or an end before it says why and isn't saved. */
export function StepThree(props: Props) {
  const started = useContext(SeasonStarted)
  const { ref, saved, next, back, field } = useSeasonStep(props, 3, 'set_season_dates', [...DATES, 'venue'])
  // Checked against the other dates as last saved, as the server checks them.
  const order = (k: Key) => (v: string) => {
    if (!toBs(v)) return messages.date_out_of_range
    const d = { ...saved, [k]: v }
    if (d.registration_deadline && d.starts_on && d.registration_deadline > d.starts_on) return messages.deadline_after_start
    if (d.ends_on && d.starts_on && d.ends_on < d.starts_on) return messages.end_before_start
    return null
  }
  const date = (k: Key, required: string) => ({
    ...field(k), type: 'date' as const, min: BS_RANGE.min, max: BS_RANGE.max, required: true, requiredMessage: required,
    validate: order(k), hint: (v: string) => formatDate(v) || null, emptyHint: DATE_HINT,
  })
  return (
    <Frame step={3} onBack={back} onNext={next}>
      <form ref={ref} noValidate className="wizard-fields wizard-single" onSubmit={(e) => (e.preventDefault(), next())}>
        <fieldset disabled={!!started} className="wizard-fields">
          <Field label="Season starts" {...date('starts_on', messages.start_required)} />
          <Field label="Season ends" {...date('ends_on', messages.end_required)} />
          <Field label="Registration deadline" {...date('registration_deadline', messages.deadline_required)} />
          <p className="meta">Teams can register until the end of the deadline day.</p>
        </fieldset>
        <Field label="Venue (optional)" {...field('venue')} validate={venueProblem} />
        <p className="meta">Shown on the result Graphic and its caption.</p>
      </form>
    </Frame>
  )
}
