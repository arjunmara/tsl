import type { Console, EventKind } from '../../domain/console'
import { t } from '../../lang'

const buttons: { kind: EventKind; label: string; aria: string }[] = [
  { kind: 'card', label: 'Card', aria: 'Record card' }, { kind: 'foul', label: 'Foul', aria: 'Record foul' }, { kind: 'sub', label: 'Sub', aria: 'Record sub' },
  { kind: 'timeout', label: 'Timeout', aria: 'Record timeout' }, { kind: 'missed_penalty', label: 'Missed penalty', aria: 'Record missed penalty' },
]

/** The Event row (Story 4.5), under the GOAL buttons: 64px, short labels (aria-label keeps verb and object). Foul only when the Format has a foul limit, timeout only when it has timeouts. */
export function EventButtons({ rules, onPick }: { rules: Console['rules']; onPick: (k: EventKind) => void }) {
  return (
    <div className="event-buttons">
      {buttons.filter((b) => (b.kind !== 'foul' || rules.foulWarning) && (b.kind !== 'timeout' || rules.timeoutsPerPeriod)).map((b) => (
        <button key={b.kind} type="button" className="ui-button ui-secondary event-button" aria-label={t(b.aria)} onClick={() => onPick(b.kind)}>{t(b.label)}</button>
      ))}
    </div>
  )
}
