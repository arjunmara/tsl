import { forwardRef } from 'react'
import type { ResultData } from '../../../domain/graphics'
import { brandDefaults, inkFor, readable, textColours } from '../../../ui/brand'
import { GoalList } from '../shared'
import '../graphics.css'

/**
 * The sample custom Template: the founder's starting point and what the checks render. Same props as every standard Template, 1080x1350, the fixed system
 * elements (Team codes and kit dots, BS and AD date, contrast through `ui/brand`) and never a "Made with" mark.
 */
export const Sample = forwardRef<HTMLDivElement, { data: ResultData }>(function Sample({ data }, ref) {
  const ink = textColours()
  const def = brandDefaults()
  const field = readable(data.primary ?? def.primary, ink)
  const when = [data.date, data.venue].filter(Boolean)
  return (
    <div ref={ref} className="graphic-classic" data-template="custom" style={{ background: field.panel, color: field.text }}>
      <div className="graphic-eyebrow">
        {data.logo && <img className="graphic-logo" src={data.logo} alt="" crossOrigin="anonymous" />}
        <span>{data.tournament}</span>
      </div>
      <p className="graphic-round">{data.round}</p>
      <div className="graphic-row">
        {[data.home, data.away].map((s, i) => {
          const kit = inkFor([s.kit ?? ink.navy], 72, ink)
          return (
            <div key={i} className="graphic-crest">
              <div className="graphic-disc" style={{ background: kit.fill ?? s.kit ?? ink.navy, color: kit.text }}>{s.code}</div>
              <p className="graphic-team">{s.name}</p>
            </div>
          )
        })}
        <p className="graphic-score">{data.home.score}–{data.away.score}</p>
      </div>
      <div className="graphic-goals"><GoalList side={data.home} limit={Infinity} /><GoalList side={data.away} limit={Infinity} /></div>
      {when.length > 0 && <p className="graphic-when">{when.join('\n')}</p>}
    </div>
  )
})
