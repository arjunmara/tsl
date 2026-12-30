import { Component, lazy, Suspense, type ComponentType, type ReactNode } from 'react'
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from 'react-router'
import { useLang } from './lang'
import { reportError } from './domain/report'
import { AuthCallback } from './features/auth/AuthCallback'
import { CheckEmail } from './features/auth/CheckEmail'
import { ForgotPassword } from './features/auth/ForgotPassword'
import { ResetPassword } from './features/auth/ResetPassword'
import { RequireSession, RequireVerified, SessionProvider } from './features/auth/session'
import { SignIn, SignInCode } from './features/auth/SignIn'
import { SignUp } from './features/auth/SignUp'
import { PhoneNav } from './features/home/PhoneNav'
import { SaveStatusBar } from './features/save-status/SaveStatusBar'
import { PrimaryButton } from './ui/Button'

/**
 * Screens load on first visit (OPT-1): a Scorer, Team-manager or Overlay page downloads only its own screens, not the Organiser app.
 * The service worker precaches every chunk, so offline phones still open any screen.
 */
const loaders: (() => Promise<unknown>)[] = []
// A screen that fails to load while online is a chunk from a replaced version (another tab activated the update): reload once to
// get the current one. Offline, or right after such a reload, the screen's error boundary offers "Reload this page".
const RELOADED = 'tsl-chunk-reload'
const reloadedLately = () => {
  try {
    return Date.now() - Number(sessionStorage.getItem(RELOADED) ?? 0) < 10_000
  } catch {
    return true
  }
}
function lazyNamed<M, K extends keyof M>(load: () => Promise<M>, name: K) {
  loaders.push(load)
  type Props = M[K] extends ComponentType<infer P> ? P : never
  return lazy(async () => {
    try {
      return { default: (await load())[name] as ComponentType<Props> }
    } catch (e) {
      if (!navigator.onLine || reloadedLately()) throw e
      try {
        sessionStorage.setItem(RELOADED, String(Date.now()))
      } catch {
        throw e
      }
      location.reload()
      return new Promise<never>(() => {})
    }
  })
}
// The Overlay (/overlay/<key>) is transparent from the first frame: OBS and PRISM must never show the app's background or a loading line.
const onOverlay = /^\/overlay\/[^/]+\/?$/.test(location.pathname)
if (onOverlay) for (const e of [document.documentElement, document.body]) e.style.background = 'transparent'
// Once the first screen is up and there is a signal, the rest download while the phone is idle, so a screen opened later with no signal
// still opens (even before the service worker has cached it). The Overlay, the public page and the Registration link never leave their one screen; a Scorer
// phone takes only its console and Post-match pack.
const later = (f: () => void) => addEventListener('load', () => ('requestIdleCallback' in window ? requestIdleCallback(f, { timeout: 3000 }) : setTimeout(f, 1500)), { once: true })
const page = location.pathname
if (navigator.onLine && /^\/score(\/|$)/.test(page)) later(() => void Promise.all([import('./features/console/Console'), import('./features/graphics/Pack')]).catch(() => {}))
else if (navigator.onLine && !onOverlay && page !== '/register' && !/^\/f\//.test(page)) later(() => loaders.forEach((l) => void l().catch(() => {})))
const MyTournaments = lazyNamed(() => import('./features/tournaments/MyTournaments'), 'MyTournaments')
const SeasonsPage = lazyNamed(() => import('./features/home/Seasons'), 'SeasonsPage')
const NewTournament = lazyNamed(() => import('./features/setup/Setup'), 'NewTournament')
const SettingsSection = lazyNamed(() => import('./features/setup/Setup'), 'SettingsSection')
const SetupStep = lazyNamed(() => import('./features/setup/Setup'), 'SetupStep')
const Home = lazyNamed(() => import('./features/home/Home'), 'Home')
const MatchDetail = lazyNamed(() => import('./features/home/MatchDetail'), 'MatchDetail')
const PackPage = lazyNamed(() => import('./features/graphics/Pack'), 'PackPage')
const PhotoGraphicPage = lazyNamed(() => import('./features/graphics/PhotoGraphicPage'), 'PhotoGraphicPage')
const ScorerPackPage = lazyNamed(() => import('./features/graphics/Pack'), 'ScorerPackPage')
const Settings = lazyNamed(() => import('./features/home/Settings'), 'Settings')
const Activity = lazyNamed(() => import('./features/home/Activity'), 'Activity')
const CoOrganisers = lazyNamed(() => import('./features/home/CoOrganisers'), 'CoOrganisers')
const Scorers = lazyNamed(() => import('./features/home/Scorers'), 'Scorers')
const TemplatePicker = lazyNamed(() => import('./features/graphics/TemplatePicker'), 'TemplatePicker')
const Invite = lazyNamed(() => import('./features/auth/Invite'), 'Invite')
const Register = lazyNamed(() => import('./features/register/Register'), 'Register')
const Score = lazyNamed(() => import('./features/score/Score'), 'Score')
const PublicPagePage = lazyNamed(() => import('./features/public/PublicPage'), 'PublicPagePage')
const OverlayPage = lazyNamed(() => import('./features/overlay/Overlay'), 'OverlayPage')
const OverlaySettings = lazyNamed(() => import('./features/home/OverlaySettings'), 'OverlaySettings')
const PayReturn = lazyNamed(() => import('./features/plans/PayReturn'), 'PayReturn')
const PlanSettings = lazyNamed(() => import('./features/home/PlanSettings'), 'PlanSettings')
const LayoutEditor = lazyNamed(() => import('./features/layout/LayoutEditor'), 'LayoutEditor')
const TemplateDesigns = lazyNamed(() => import('./features/templates/TemplateDesigns'), 'TemplateDesigns')
const TemplateEditor = lazyNamed(() => import('./features/templates/TemplateEditor'), 'TemplateEditor')
const TakeoverPrompt = lazyNamed(() => import('./features/home/TakeoverPrompt'), 'TakeoverPrompt')
const Console = lazyNamed(() => import('./features/console/Console'), 'Console')

/** Catches a render error in the screen below, reports it and offers a reload. */
class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(error: unknown) {
    reportError(error)
  }
  render() {
    if (!this.state.failed) return this.props.children
    return (
      <main className="screen">
        <p role="alert" className="body-strong">Something went wrong on this screen.</p>
        <PrimaryButton label="Reload this page" onClick={() => location.reload()} />
      </main>
    )
  }
}

/** The boundary starts afresh on every navigation, so another screen works again. */
function ScreenBoundary({ children }: { children: ReactNode }) {
  return <ErrorBoundary key={useLocation().pathname}>{children}</ErrorBoundary>
}

// /__crash throws, to check error reporting: only in dev or with ?crashtest. The fake email and number
// in its message must not reach the log.
const crashTest = import.meta.env.DEV || new URLSearchParams(location.search).has('crashtest')
/**
 * The page-wide Save status, except where a screen shows it itself: the Tournament home, an open Team and the Settings list (in the App bar),
 * the setup wizard (in its header), the Registration link form (only while it's open) and the scoring console (inside it, before the Event log).
 */
function PageSaveStatus() {
  return /^\/(t\/[^/]+(\/settings|\/setup\/\d+|\/teams\/[^/]+|\/score\/[^/]+)?|new|register|score(\/[^/]+)?|overlay\/[^/]+|f\/[^/]+)\/?$/.test(useLocation().pathname) ? null : <SaveStatusBar />
}

/** Every Organiser page of a Tournament (the scoring console too): the pages and, over them, a Scorer phone's ask to take over scoring (Story 4.8). */
function TournamentShell() {
  return (
    <>
      <Suspense fallback={null}>
        <TakeoverPrompt />
      </Suspense>
      <Outlet />
      <PhoneNav />
    </>
  )
}

function Crash(): ReactNode {
  throw new Error('Test crash from /__crash for test@example.com, 9800000001')
}

export function App() {
  // Re-renders every screen when this device's language changes (FT-4).
  useLang()
  return (
    <BrowserRouter>
      <SessionProvider>
        <PageSaveStatus />
        <ScreenBoundary>
        <Suspense fallback={onOverlay ? null : <main className="screen"><p className="body" aria-busy="true">Opening…</p></main>}>
        <Routes>
          <Route path="/sign-up" element={<SignUp />} />
          <Route path="/sign-in" element={<SignIn />} />
          <Route path="/sign-in/code" element={<SignInCode />} />
          <Route path="/check-email" element={<CheckEmail />} />
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          <Route path="/auth/callback" element={<AuthCallback />} />
          <Route path="/invite/:token" element={<Invite />} />
          <Route path="/register" element={<Register />} />
          <Route path="/score" element={<Score />} />
          <Route path="/score/:matchId" element={<Console scorer />} />
          <Route path="/score/:matchId/pack" element={<ScorerPackPage />} />
          <Route path="/overlay/:key" element={<OverlayPage />} />
          <Route path="/f/:key" element={<PublicPagePage />} />
          <Route path="/pay/return/:provider/:paymentId" element={<PayReturn />} />
          <Route element={<RequireSession />}>
            <Route path="/" element={<MyTournaments />} />
            {/* The founder's Template editor: hidden, linked from nowhere (TB-2). */}
            <Route path="/admin/templates" element={<TemplateDesigns />} />
            <Route path="/admin/templates/:key" element={<TemplateEditor />} />
            <Route element={<RequireVerified />}>
              <Route path="/new" element={<NewTournament />} />
              <Route path="/t/:tournamentId/setup/:step" element={<SetupStep />} />
              <Route element={<TournamentShell />}>
                <Route path="/t/:tournamentId/m/:matchId" element={<MatchDetail />} />
                <Route path="/t/:tournamentId/m/:matchId/pack" element={<PackPage />} />
                <Route path="/t/:tournamentId/m/:matchId/photo" element={<PhotoGraphicPage />} />
                <Route path="/t/:tournamentId/score/:matchId" element={<Console />} />
                <Route path="/t/:tournamentId" element={<Home />} />
                <Route path="/t/:tournamentId/teams/:teamId" element={<Home />} />
                <Route path="/t/:tournamentId/settings" element={<Settings />} />
                <Route path="/t/:tournamentId/settings/co-organisers" element={<CoOrganisers />} />
                <Route path="/t/:tournamentId/settings/activity" element={<Activity />} />
                <Route path="/t/:tournamentId/settings/scorers" element={<Scorers />} />
                <Route path="/t/:tournamentId/settings/seasons" element={<SeasonsPage />} />
                <Route path="/t/:tournamentId/settings/graphics" element={<TemplatePicker />} />
                <Route path="/t/:tournamentId/settings/overlay" element={<OverlaySettings />} />
                <Route path="/t/:tournamentId/settings/plan" element={<PlanSettings />} />
                <Route path="/t/:tournamentId/settings/overlay/layout" element={<LayoutEditor />} />
                <Route path="/t/:tournamentId/settings/:section" element={<SettingsSection />} />
              </Route>
            </Route>
          </Route>
          {crashTest && <Route path="/__crash" element={<Crash />} />}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
        </Suspense>
        </ScreenBoundary>
      </SessionProvider>
    </BrowserRouter>
  )
}
