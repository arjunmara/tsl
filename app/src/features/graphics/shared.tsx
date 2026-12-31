import { useLayoutEffect, useRef, useState } from 'react'
import type { Side } from '../../domain/graphics'
import { customComponent } from './custom'
import { platformName } from '../../domain/env'
import type { TemplateDesign } from '../../domain/templateDesign'

/** The goals area of a result Graphic: as many goal rows as fit, then "+N more" (the caption keeps them all). Classic does the same inline. */
export function useGoalFit(most: number, deps: unknown[]) {
  const area = useRef<HTMLDivElement>(null)
  const [limit, setLimit] = useState(Infinity)
  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    const fit = () => {
      const row = el.querySelector('li')
      if (!row) return
      const rows = Math.floor(el.clientHeight / row.offsetHeight)
      setLimit(most <= rows ? Infinity : Math.max(rows - 1, 0))
    }
    fit()
    // The space changes when the fonts arrive and names shrink to fit.
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the caller names what changes the space
  }, [most, ...deps])
  return { area, limit }
}

/** Text that shrinks to its box's width, so a long school or family name is never cut. tall: to this many times the box's height too, for a box whose height the layout sets (above 1 when the font's capitals are well short of its size). */
export function Fit({ text, max, className, tall }: { text: string; max: number; className: string; tall?: number }) {
  const el = useRef<HTMLSpanElement>(null)
  const [px, setPx] = useState(max)
  useLayoutEffect(() => {
    const fit = () => {
      const n = el.current
      if (!n?.parentElement) return
      const now = parseFloat(getComputedStyle(n).fontSize)
      const box = getComputedStyle(n.parentElement)
      const width = n.parentElement.clientWidth - parseFloat(box.paddingLeft) - parseFloat(box.paddingRight)
      setPx(Math.min(max, Math.floor((now * width) / Math.max(n.offsetWidth, 1)), tall ? Math.floor(n.parentElement.clientHeight * tall) : max))
    }
    fit()
    void document.fonts.ready.then(fit)
  }, [text, max, tall])
  return <p className={className}><span ref={el} style={{ fontSize: px }}>{text}</span></p>
}

export function GoalList({ side, limit, style }: { side: Side; limit: number; style?: React.CSSProperties }) {
  const shown = side.goals.slice(0, limit)
  return (
    <ul style={style}>
      {shown.map((g, i) => <li key={i}>{g.who} {g.minute}′</li>)}
      {shown.length < side.goals.length && <li>+{side.goals.length - shown.length} more</li>}
    </ul>
  )
}

/** The leading side of a result: more goals, else more penalties; null when level. */
export function leader(d: { home: Side; away: Side; pens: { home: number; away: number } | null }): 'home' | 'away' | null {
  const diff = d.home.score - d.away.score || (d.pens ? d.pens.home - d.pens.away : 0)
  return diff > 0 ? 'home' : diff < 0 ? 'away' : null
}

/** The "Made with" mark: the Free tier shows it, the Paid tier prints nothing, and a custom Template (a registered file or a stored design) never has it. The one place that decides it. */
export function MadeWith({ paid, template, design }: { paid: boolean; template?: string; design?: TemplateDesign | null }) {
  // A delivered custom Template is a paid product: no mark even when its design can't be read this time (it then draws as Classic).
  return paid || (template && (template.startsWith('custom:') || customComponent(template, design))) ? null : <p className="graphic-made">Made with {platformName}</p>
}
