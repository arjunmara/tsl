import { forwardRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { ResultData, Side } from '../../../domain/graphics'
import { backgroundUrl, type Align, type Block, type Layout, type TemplateDesign } from '../../../domain/templateDesign'
import { brandDefaults, inkFor, readable, textColours } from '../../../ui/brand'
import { GoalList, useGoalFit } from '../shared'
import '../graphics.css'

const FLEX: Record<Align, CSSProperties['justifyContent']> = { left: 'flex-start', center: 'center', right: 'flex-end' }

/** The % of the canvas under the Goals block before the next visible block that overlaps it sideways (or the bottom margin): the room the "+N more" fit works in. */
function roomBelow(l: Layout) {
  const g = l.blocks.goals
  const below = Object.entries(l.blocks).filter(([k, b]) => k !== 'goals' && b.visible && b.y > g.y && b.x < g.x + g.w && b.x + b.w > g.x).map(([, b]) => b.y)
  return Math.max(Math.min(...below, 96) - g.y, 0)
}

/**
 * A custom Template drawn from a stored design (TB-1): each visible block at its place on the 1080x1350 canvas, built from the same pieces as the standard Templates.
 * Only layout and background come from the design; fonts, Team colours and contrast (`ui/brand`) stay the system's. With a background image, every block sits on a solid panel
 * of the field colour so its text keeps 4.5:1 whatever the picture is, and an image that fails to load leaves the plain fill. Never a "Made with" mark.
 */
export const Designed = forwardRef<HTMLDivElement, { data: ResultData; design?: TemplateDesign | null }>(function Designed({ data, design: given }, ref) {
  const design = given ?? data.design
  const layout = design?.layout
  // The path that failed to load; a new background path tries again.
  const [brokenPath, setBroken] = useState<string | null>(null)
  const broken = brokenPath != null && brokenPath === design?.backgroundPath
  const { area, limit } = useGoalFit(Math.max(data.home.goals.length, data.away.goals.length), [JSON.stringify(layout), data.sponsors.length, data.date, data.venue])
  if (!layout) return null
  const ink = textColours()
  const def = brandDefaults()
  const fillColour = { primary: data.primary ?? def.primary, secondary: data.secondary ?? def.secondary, navy: ink.navy, white: ink.white }[layout.background.fill]
  const field = readable(fillColour, ink)
  const image = layout.background.image && design.backgroundPath && !broken ? backgroundUrl(design.backgroundPath) : null
  const when = [data.date, data.venue].filter(Boolean)
  const b = layout.blocks
  const place = (k: keyof Layout['blocks'], body: ReactNode, extra?: CSSProperties, panel = true) => {
    const x: Block & { align?: Align } = b[k]
    if (!x.visible) return null
    const style: CSSProperties = { position: 'absolute', left: `${x.x}%`, top: `${x.y}%`, width: `${x.w}%`, textAlign: x.align, ...extra }
    if (image && panel) Object.assign(style, { background: field.panel, color: field.text, padding: 16, borderRadius: 16 })
    return <div key={k} className={`graphic-block graphic-block-${k}`} style={style}>{body}</div>
  }
  const crest = (s: Side) => {
    const kit = inkFor([s.kit ?? ink.navy], 72, ink)
    return (
      <div className="graphic-crest">
        <div className="graphic-disc" style={{ background: kit.fill ?? s.kit ?? ink.navy, color: kit.text }}>{s.code}</div>
        <p className="graphic-team">{s.name}</p>
      </div>
    )
  }
  return (
    <div ref={ref} className="graphic-classic" data-template="custom" style={{ display: 'block', padding: 0, background: field.panel, color: field.text }}>
      {image && (
        <>
          <img src={image} alt="" crossOrigin="anonymous" onError={() => setBroken(design?.backgroundPath ?? null)} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />
          <div style={{ position: 'absolute', inset: 0, background: ink.navy, opacity: layout.background.dim / 100 }} />
        </>
      )}
      {data.logo && place('logo', <img className="graphic-logo" src={data.logo} alt="" crossOrigin="anonymous" style={{ width: '100%', height: 'auto', aspectRatio: '1' }} />)}
      {place('tournament', <div className="graphic-eyebrow" style={{ justifyContent: FLEX[b.tournament.align] }}><span>{data.tournament}</span></div>)}
      {place('round', <p className="graphic-round" style={{ marginTop: 0 }}>{data.round}</p>)}
      {place('home', crest(data.home))}
      {place('away', crest(data.away))}
      {place('score', (
        <>
          <p className="graphic-score">{data.home.score}–{data.away.score}</p>
          {data.pens && <p className="graphic-pens">{data.pens.home}–{data.pens.away} on penalties</p>}
        </>
      ))}
      {place('goals', (
        <div ref={area} className="graphic-goals" style={{ height: '100%', marginTop: 0 }}>
          <GoalList side={data.home} limit={limit} style={{ textAlign: b.goals.align }} /><GoalList side={data.away} limit={limit} style={{ textAlign: b.goals.align }} />
        </div>
      ), { height: `${roomBelow(layout)}%` })}
      {when.length > 0 && place('when', <p className="graphic-when" style={{ marginTop: 0 }}>{when.join('\n')}</p>)}
      {data.sponsors.length > 0 && place('sponsors', (
        <div className="graphic-sponsors" style={{ marginTop: 0 }}>
          {data.sponsors.map((x, i) => <div key={i} className="graphic-plate"><img src={x.logo} alt="" crossOrigin="anonymous" /><span>{x.name}</span></div>)}
        </div>
      ), undefined, false)}
    </div>
  )
})
