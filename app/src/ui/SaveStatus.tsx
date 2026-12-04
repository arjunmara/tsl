import { useId, useState } from 'react'
import { t } from '../lang'
import { SecondaryButton } from './Button'
import './components.css'

export type SaveState = 'saving' | 'saved' | 'offline' | 'failed'

const changes = (n: number) => (n === 1 ? t('1 change waiting to send') : t('{n} changes waiting to send', { n }))
// mode: beside a scoring console the offline words are short, and a saved Match that is on air says so.
const words = (state: SaveState, count: number, mode: 'console' | 'on-air' | null) =>
  ({
    saving: count ? `${t('Saving…')} · ${changes(count)}` : t('Saving…'),
    saved: mode === 'on-air' ? t('Saved · on the stream') : t('Saved'),
    offline: mode ? `${t('Offline')} · ${changes(count)}` : `${t('Offline')} · ${changes(count)}. ${t("They'll send when the signal is back.")}`,
    failed: t("Couldn't save"),
  })[state]

/**
 * Dot plus words, never icon-only; null state shows nothing. The polite live region and the alert region
 * stay mounted so screen readers hear each change. Tapping lists the changes (items, in plain words);
 * when failed, a separate button (reviewLabel) calls onReview.
 */
export function SaveStatus({ state, count, items, reviewLabel, onReview, mode = null }: {
  state: SaveState | null; count: number; items: string[]; reviewLabel: string; onReview: () => void; mode?: 'console' | 'on-air' | null
}) {
  const [open, setOpen] = useState(false)
  const listId = useId()
  const failed = state === 'failed'
  const body = state && (
    items.length ? (
      <button type="button" className="ui-save-toggle body-strong" aria-expanded={open}
        aria-controls={open ? listId : undefined} onClick={() => setOpen((o) => !o)}>
        <span className="ui-save-dot" aria-hidden="true" />
        {words(state, count, mode)}
      </button>
    ) : (
      <p className="ui-save-toggle body-strong">
        <span className="ui-save-dot" aria-hidden="true" />
        {words(state, count, mode)}
      </p>
    )
  )
  return (
    <div className={state ? `ui-save ui-save-${state}` : 'ui-save'}>
      <div aria-live="polite">{!failed && body}</div>
      <div role="alert">{failed && body}</div>
      {failed && <SecondaryButton label={reviewLabel} onClick={onReview} />}
      {state && open && items.length > 0 && (
        <ul id={listId} className="ui-save-list body" aria-label={t('Changes waiting to send')}>
          {items.map((t, i) => <li key={i}>{t}</li>)}
        </ul>
      )}
    </div>
  )
}
