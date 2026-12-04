import { useEffect, useState } from 'react'
import { useOutbox } from '../../domain/commands'
import { messageFor } from '../../domain/messages'
import { t } from '../../lang'
import { SaveStatus, type SaveState } from '../../ui/SaveStatus'
import { useOnline } from '../app/online'
import { HandBack } from './HandBack'
import { labelFor } from './labels'
import { useConsoleMode } from './mode'

/**
 * The page header's Save status for the signed-in user: shown only while changes wait or are refused, then
 * "Saved" briefly. Tapping it lists the changes, refused ones first; the review button opens the hand-back sheet.
 */
// The wizard's bar unmounts mid-save when the first save of /new moves to step 1; with `carry`, the next wizard bar still says "Saved".
let busyLeftAt = -Infinity

export function SaveStatusBar({ carry = false }: { carry?: boolean } = {}) {
  const { entries, sending } = useOutbox()
  const online = useOnline()
  const mode = useConsoleMode()
  const [review, setReview] = useState(false)
  const pending = entries.filter((e) => e.state === 'pending').length
  const stopped = entries.filter((e) => e.state !== 'pending')
  if (review && !stopped.length) setReview(false)
  const busy = sending || entries.length > 0
  const [wasBusy, setWasBusy] = useState(busy)
  const [saved, setSaved] = useState(() => carry && !busy && performance.now() - busyLeftAt < 3000)
  // Runs when this bar stops being busy or unmounts while busy: the moment the save left it.
  useEffect(() => () => {
    if (carry && busy) busyLeftAt = performance.now()
  }, [busy, carry])
  if (busy !== wasBusy) {
    setWasBusy(busy)
    setSaved(!busy)
  }
  useEffect(() => {
    if (!saved) return
    const t = setTimeout(() => setSaved(false), 3000)
    return () => clearTimeout(t)
  }, [saved])

  const state: SaveState | null = stopped.length ? 'failed'
    : pending && !online ? 'offline' : pending || sending ? 'saving' : saved ? 'saved' : null
  const items = [
    ...stopped.map((e) => `${labelFor(e.name, e.args)} · ${messageFor(e.code ?? null)}`),
    ...entries.filter((e) => e.state === 'pending').map((e) => labelFor(e.name, e.args)),
  ]
  return (
    <header className={state ? 'save-bar' : 'save-bar save-bar-empty'}>
      <SaveStatus state={state} count={pending} items={items} mode={mode}
        reviewLabel={stopped.length > 1 ? t('Review refused changes') : t('Review this change')} onReview={() => setReview(true)} />
      <HandBack open={review} entries={stopped} onClose={() => setReview(false)} />
    </header>
  )
}
