import { useEffect, useId, useRef, useState } from 'react'
import { discard, resend, sendMine, type OutboxEntry } from '../../domain/commands'
import { goalTypes, playerNames } from '../../domain/console'
import { formatDate, inZone } from '../../domain/format'
import { formatText, type MatchFormat } from '../../domain/matches'
import { messageFor, messages } from '../../domain/messages'
import { t } from '../../lang'
import { LAYER_NAMES, LAYERS, placeOf, type Layout } from '../../domain/overlay'
import { DOCUMENT_TYPES, photoBucket, scanBucket } from '../../domain/registration'
import { STAFF_ROLES, STRUCTURES, TIEBREAKS } from '../../domain/tournaments'
import { Sheet } from '../../ui/Sheet'
import { fieldLabels, labelFor } from './labels'

/** "10:00, Tuesday · Kartik 24, 2083 BS (10 Nov 2026)" in Kathmandu time. */
const when = (ts: string) => {
  const z = inZone(ts)
  return `${z.time}, ${formatDate(z.date)}`
}
const DATES = new Set(['starts_on', 'ends_on', 'registration_deadline'])
// Choices in the words the wizard steps use.
const WORDS: Record<string, string> = {
  stopped: 'Stopped clock', running: 'Running clock', rolling: 'Rolling', limited: 'Limited',
  ...goalTypes, ...Object.fromEntries([...STAFF_ROLES, ...STRUCTURES, ...TIEBREAKS, ...DOCUMENT_TYPES]),
}
const layoutWords = (v: unknown) =>
  LAYERS.map((l) => {
    const p = placeOf(v as Layout, l)
    return `${LAYER_NAMES[l].replace(/^./, (c) => c.toUpperCase())}: ${p.visible ? `${Math.round(p.x)}% across, ${Math.round(p.y)}% down, ${Math.round(p.w)}% wide` : 'hidden'}`
  }).join('\n')

/**
 * A field's value in words: dates in BS and AD, like every date the app shows; on/off for a switch; a list in order;
 * nothing set as "Not set".
 */
export const show = (k: string, v: unknown): string =>
  typeof v === 'string' && (k === 'player_id' || k === 'assist_id') && playerNames.has(v) ? playerNames.get(v)!
  : k === 'settings' ? formatText(v as Partial<MatchFormat> | null) || "The Season's settings"
  : k === 'layout' && v == null ? 'The default layout' : v == null || v === '' ? t('Not set') : typeof v === 'boolean' ? (v ? t('On') : t('Off'))
    : Array.isArray(v) ? (v.length ? v.map((x) => show(k, x)).join(', ') : t('None'))
      : k === 'layout' ? layoutWords(v) : typeof v !== 'string' ? JSON.stringify(v) : DATES.has(k) ? formatDate(v) || v : k === 'kick_off' ? when(v) : WORDS[v] ? t(WORDS[v]) : v

/**
 * The hand-back sheet: the user's choice for each refused change, oldest first, one at a time.
 * A conflict offers "Keep their version" / "Send my version"; any other refusal "Try sending again" /
 * "Discard this change" (confirmed in the same sheet, never a second one). Closing without choosing keeps every change.
 */
export function HandBack({ open, entries, onClose }: { open: boolean; entries: OutboxEntry[]; onClose: () => void }) {
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [shown, setShown] = useState<number | undefined>()
  const cancel = useRef<HTMLButtonElement>(null)
  const bodyId = useId()
  const e = entries[0]
  // A different change on show starts from its first step.
  if (e?.seq !== shown) {
    setShown(e?.seq)
    setConfirming(false)
    setError(null)
  }
  useEffect(() => {
    if (confirming) cancel.current?.focus()
  }, [confirming])
  const label = e ? labelFor(e.name, e.args) : ''
  const kind = e?.state === 'conflict' ? t('Someone else changed this first') : t("This change wasn't saved")
  const many = entries.length > 1
  const title = !e ? '' : confirming ? t('Discard "{label}"?', { label }) : many ? t('Review refused changes') : kind

  return (
    <Sheet open={open && !!e} title={title} describedBy={bodyId} onClose={() => (setConfirming(false), setError(null), onClose())}>
      {({ close, focusHeading }) => {
        if (!e) return null
        // After a choice: the next refused change (focus on the heading), or close when this was the last.
        // A failed choice keeps the sheet open and says so.
        const choose = async (act: () => Promise<void>) => {
          setError(null)
          try {
            await act()
          } catch {
            setError(t(messages.unknown))
            return
          }
          setConfirming(false)
          if (entries.length <= 1) close()
          else focusHeading()
        }
        const problem = error && <p role="alert" className="body-strong">{error}</p>
        if (confirming) return (
          <>
            <p id={bodyId} className="body ui-sheet-change">{t("It won't be saved. This is logged.")}</p>
            {problem}
            <div className="ui-sheet-actions">
              <button type="button" className="ui-button ui-secondary ui-destructive"
                onClick={() => void choose(() => discard(e.seq, e.code ?? 'unknown'))}>
                {t('Discard this change')}
              </button>
              <button ref={cancel} type="button" className="ui-button ui-secondary" onClick={() => {
                setConfirming(false)
                focusHeading()
              }}>
                {t('Cancel')}
              </button>
            </div>
          </>
        )
        const intro = (
          <>
            {many && <p className="body-strong">{kind}</p>}
            <p className="body-strong">{label}</p>
          </>
        )
        if (e.state === 'conflict' && e.conflict) {
          const c = e.conflict
          const fields = Object.keys(e.args).filter((k) =>
            k !== 'expected_version' && Object.hasOwn(c.current, k) && show(k, e.args[k]) !== show(k, c.current[k]))
          const column = (name: string, values: Record<string, unknown>) => (
            <section className="handback-col">
              <h3 className="body-strong">{name}</h3>
              <dl>
                {fields.map((k) => (
                  <div key={k}>
                    <dt className="meta">{t(fieldLabels[k] ?? k)}</dt>
                    <dd className="body handback-value">{show(k, values[k])}</dd>
                  </div>
                ))}
              </dl>
            </section>
          )
          return (
            <>
              <div id={bodyId} className="ui-sheet-change">
                {intro}
                {fields.length ? (
                  <div className="handback-cols">
                    {column(t('Your change'), e.args)}
                    {column(t('Their version'), c.current)}
                  </div>
                ) : (
                  <p className="body">{t('Nothing you changed differs from their version.')}</p>
                )}
                <p className="meta">{t('Changed by {who} at {when}', { who: c.changed_by?.trim() || t('someone'), when: when(c.changed_at) })}</p>
              </div>
              {problem}
              <div className="ui-sheet-actions">
                <button type="button" className="ui-button ui-primary" onClick={() => void choose(() => discard(e.seq, 'kept_theirs'))}>
                  {t('Keep their version')}
                </button>
                <button type="button" className="ui-button ui-secondary" onClick={() => void choose(() => sendMine(e.seq))}>
                  {t('Send my version')}
                </button>
                <button type="button" className="ui-button ui-secondary" onClick={close}>
                  {t('Close without choosing')}
                </button>
              </div>
            </>
          )
        }
        return (
          <>
            <div id={bodyId} className="ui-sheet-change">
              {intro}
              {/* A refused entry still holding its scan was refused at the upload (the upload is dropped once done). */}
              <p className="body">{e.upload?.bucket === scanBucket ? t(messages.scan_upload_failed)
                : e.upload?.bucket === photoBucket ? t(messages.photo_upload_failed)
                : e.code === 'lineup_violation' && e.message ? e.message : messageFor(e.code ?? null)}</p>
            </div>
            {problem}
            <div className="ui-sheet-actions">
              <button type="button" className="ui-button ui-primary" onClick={() => void choose(() => resend(e.seq))}>
                {t('Try sending again')}
              </button>
              <button type="button" className="ui-button ui-secondary ui-destructive" onClick={() => setConfirming(true)}>
                {t('Discard this change')}
              </button>
              <button type="button" className="ui-button ui-secondary" onClick={close}>
                {t('Close without choosing')}
              </button>
            </div>
          </>
        )
      }}
    </Sheet>
  )
}
