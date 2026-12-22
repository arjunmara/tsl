import { registerSW } from 'virtual:pwa-register'
import { hasWaitingChanges, startOutbox, whenEmpty } from '../../domain/commands'
import { startReporting } from '../../domain/report'

/** Once at app start: error reports, replay of queued changes, the leave warning, and the service-worker update gate. */
export function start() {
  startReporting()
  startOutbox()
  // Closing the tab with changes still on this device: ask first.
  window.addEventListener('beforeunload', (e) => {
    if (!hasWaitingChanges()) return
    e.preventDefault()
    e.returnValue = ''
  })
  // A new version activates (and reloads the page) only once every waiting change has been sent, and
  // only while the page is hidden, or within 20 s of opening it with nothing typed yet, so the reload never wipes a half-typed
  // field and one refresh is enough to get the new version.
  const waitingAtStart = navigator.serviceWorker?.getRegistration().then((r) => !!r?.waiting, () => false) ?? Promise.resolve(false)
  let typed = false
  window.addEventListener('input', () => (typed = true), { once: true, capture: true })
  const justOpened = () => !typed && performance.now() < 20_000
  const updateSW = registerSW({
    // An app left open asks for a new version whenever it comes back on screen; it then activates the next time it is hidden.
    onRegisteredSW: (_url, r) => document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void r?.update().catch(() => {})
    }),
    onNeedRefresh: () => void waitingAtStart.then((atStart) => {
      const recheck = whenEmpty(() => void updateSW(true), () => atStart || justOpened() || document.visibilityState === 'hidden')
      document.addEventListener('visibilitychange', recheck)
    }),
  })
}
