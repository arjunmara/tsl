import type { CSSProperties } from 'react'
import type { ConsoleTeam } from '../../domain/console'
import { t } from '../../lang'

/** Two GOAL buttons side by side in the Scoreboard's order (Story 4.4): orange, with the Team's kit colour as a band on the outer edge. */
export function GoalButtons({ home, away, kits, onGoal }: { home: ConsoleTeam; away: ConsoleTeam; kits: Record<string, string>; onGoal: (t: ConsoleTeam) => void }) {
  return (
    <div className="goal-buttons">
      {[home, away].map((tm, i) => (
        <button key={tm.teamId} type="button" className={`goal-button ${i ? 'goal-away' : 'goal-home'}`} style={{ '--kit': kits[tm.teamId] || 'var(--surface)' } as CSSProperties}
          aria-label={t('GOAL {code}', { code: tm.code })} onClick={() => onGoal(tm)}>
          <span className="display-lg">{t('GOAL')}</span>
          <span className="display-md">{tm.code}</span>
        </button>
      ))}
    </div>
  )
}
