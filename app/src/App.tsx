import { Component, type ReactNode } from 'react'
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from 'react-router'
import { reportError } from './domain/report'
import { AuthCallback } from './features/auth/AuthCallback'
import { CheckEmail } from './features/auth/CheckEmail'
import { ForgotPassword } from './features/auth/ForgotPassword'
import { ResetPassword } from './features/auth/ResetPassword'
import { RequireSession, RequireVerified, SessionProvider } from './features/auth/session'
import { SignIn, SignInCode } from './features/auth/SignIn'
import { SignUp } from './features/auth/SignUp'
import { MyTournaments } from './features/tournaments/MyTournaments'
import { SeasonsPage } from './features/home/Seasons'
import { NewTournament, SettingsSection, SetupStep } from './features/setup/Setup'
import { Home } from './features/home/Home'
import { MatchDetail } from './features/home/MatchDetail'
import { PackPage, ScorerPackPage } from './features/graphics/Pack'
import { Settings } from './features/home/Settings'
import { Activity } from './features/home/Activity'
import { CoOrganisers } from './features/home/CoOrganisers'
import { Scorers } from './features/home/Scorers'
import { TemplatePicker } from './features/graphics/TemplatePicker'
import { TakeoverPrompt } from './features/home/TakeoverPrompt'
import { Invite } from './features/auth/Invite'
import { Register } from './features/register/Register'
import { Score } from './features/score/Score'
import { OverlayPage } from './features/overlay/Overlay'
import { OverlaySettings } from './features/home/OverlaySettings'
import { PayReturn } from './features/plans/PayReturn'
import { PlanSettings } from './features/home/PlanSettings'
import { LayoutEditor } from './features/layout/LayoutEditor'
import { TemplateDesigns } from './features/templates/TemplateDesigns'
import { TemplateEditor } from './features/templates/TemplateEditor'
import { Console } from './features/console/Console'
import { SaveStatusBar } from './features/save-status/SaveStatusBar'
import { PrimaryButton } from './ui/Button'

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
  return /^\/(t\/[^/]+(\/settings|\/setup\/\d+|\/teams\/[^/]+|\/score\/[^/]+)?|new|register|score(\/[^/]+)?|overlay\/[^/]+)\/?$/.test(useLocation().pathname) ? null : <SaveStatusBar />
}

/** Every Organiser page of a Tournament (the scoring console too): the pages and, over them, a Scorer phone's ask to take over scoring (Story 4.8). */
function TournamentShell() {
  return (
    <>
      <TakeoverPrompt />
      <Outlet />
    </>
  )
}

function Crash(): ReactNode {
  throw new Error('Test crash from /__crash for test@example.com, 9800000001')
}

export function App() {
  return (
    <BrowserRouter>
      <SessionProvider>
        <PageSaveStatus />
        <ScreenBoundary>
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
        </ScreenBoundary>
      </SessionProvider>
    </BrowserRouter>
  )
}
