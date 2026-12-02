import { createContext, useContext, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { messages } from '../../domain/messages'
import { PrimaryButton, SecondaryButton } from '../../ui/Button'
import { SaveStatusBar } from '../save-status/SaveStatusBar'

export const STEPS = ['Name & logo', 'Description & rules', 'Dates', 'Format', 'Line-up rules', 'Structure', 'Sponsors']

/** True when a wizard step is shown as a Settings section: no Next, no step progress, Back returns to Settings. */
export const SettingsMode = createContext(false)
/** True once the Season has started: steps 2 to 6 (rules, dates, Format, Line-up rules, Structure) lock, but the description in step 2 saves; name, logo and Sponsors stay open. */
export const SeasonStarted = createContext<false | 'started' | 'finished'>(false)

/** The number of a past Season being viewed (Settings, ?season=): everything in it is read-only. */
export const PastSeason = createContext<number | null>(null)

/** The Tournament the create-flow header shows: set by the step loader (undefined while it loads); StepOne passes its live values as Frame props instead. */
export const WizardBrand = createContext<{ name: string; logo: string | null } | undefined>(undefined)

/** Where Back goes from this step: the previous step (step 1: My tournaments), or Settings in a Settings section. */
export function useLeave(tournamentId: string, step: number) {
  const navigate = useNavigate()
  const settings = useContext(SettingsMode)
  // Opened from the Settings list (pushed): step back to it, so the browser's Back doesn't find a second copy.
  const fromList = (useLocation().state as { fromList?: boolean } | null)?.fromList
  const search = useLocation().search
  return () => (settings && fromList ? navigate(-1) : navigate(settings ? `/t/${tournamentId}/settings${search}` : step === 1 ? '/' : `/t/${tournamentId}/setup/${step - 1}`, { replace: true }))
}

/**
 * The wizard frame: "Step n of 7 · Name", a thin bar of the steps finished before this one, and the fixed Back / Next bar.
 * In a Settings section: "Settings · Name" and only "Back to settings"; Enter never submits (each field saves when left).
 * backLabel and nextLabel replace "Back" / "Back to settings" and "Next" (step 7's "Finish setup", its editor's "Back to Sponsors").
 */
export function Frame({ step, onBack, onNext, backLabel, nextLabel = 'Next', name, logo, children }: {
  step: number; onBack: () => void; onNext?: () => void; backLabel?: string; nextLabel?: string; name?: string; logo?: string | null; children: ReactNode
}) {
  const brand = useContext(WizardBrand)
  const shownName = name ?? brand?.name
  const shownLogo = logo !== undefined ? logo : brand?.logo
  const settings = useContext(SettingsMode)
  const season = useContext(SeasonStarted)
  const locked = !!season && ((step >= 2 && step <= 6) || (season === 'finished' && step === 7))
  // Steps 2 and 3 stay open for one field after start (the description, the venue); the rest locks inside the step.
  const past = useContext(PastSeason)
  const wholeStep = past !== null || (locked && ((step !== 2 && step !== 3) || season === 'finished'))
  if (settings) {
    return (
      <main className="wizard" onSubmitCapture={(e) => (e.preventDefault(), e.stopPropagation())}>
        <h1 className="title">Settings · {STEPS[step - 1]}</h1>
        {past ? <p className="body">Season {past} · Finished · read-only</p> : locked && <p className="body">{season === 'finished' ? messages.season_finished : step === 2 ? messages.rules_locked : step === 3 ? messages.dates_locked : messages.season_started}</p>}
        <fieldset disabled={wholeStep} className="wizard-fields">{children}</fieldset>
        <div className="wizard-bar">
          <div className="wizard-bar-inner">
            <SecondaryButton label={backLabel ?? 'Back to settings'} onClick={onBack} />
          </div>
        </div>
      </main>
    )
  }
  return (
    <main className="wizard">
      <header className="wizard-head">
        <div className="resume-head wizard-who">
          {shownLogo ? <img className="wizard-logo" src={shownLogo} alt="" />
            : shownName !== undefined && <span className="wizard-logo resume-initial" aria-hidden="true">{[...shownName.trim()][0]?.toUpperCase() ?? ''}</span>}
          <p className="body-strong wizard-name">{shownName === undefined ? '' : shownName.trim() || 'New tournament'}</p>
        </div>
        <h1 className="meta">Step {step} of 7 · {STEPS[step - 1]}</h1>
        <div className="wizard-progress" aria-hidden="true">
          <div style={{ width: `${(step / 7) * 100}%` }} />
        </div>
        <div className="wizard-save"><SaveStatusBar carry /></div>
      </header>
      {children}
      <div className="wizard-bar">
        <div className="wizard-bar-inner">
          <SecondaryButton label={backLabel ?? 'Back'} onClick={onBack} />
          {onNext && <PrimaryButton label={nextLabel} onClick={onNext} />}
        </div>
      </div>
    </main>
  )
}
