import { useLayoutEffect, useRef, useState } from 'react'
import type { ResultData } from '../../domain/graphics'
import { token } from '../../ui/brand'
import { Result } from '../graphics/templates'
import '../graphics/graphics.css'

const W = 1080

/** Step 1's "Sample Graphic": the real Classic Result Template, scaled to its box, with the wizard's live name, logo and colours and sample Teams. No reads. */
export function SampleGraphic({ name, logo, primary, secondary }: { name: string; logo: string | null; primary: string; secondary: string }) {
  const box = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(0.3)
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const fit = () => el.clientWidth && setScale(el.clientWidth / W)
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const side = (code: string, team: string, kit: string, score: number, goals: ResultData['home']['goals']) => ({ code, name: team, kit, score, goals })
  const data: ResultData = {
    paid: true, template: 'classic', tournament: name.trim() || 'Your tournament', logo, primary, secondary, round: 'Group A', pens: null, date: '', venue: '', sponsors: [],
    home: side('RTM', 'Red Tigers', token('--live'), 3, [{ who: 'Sample Player', minute: '12' }, { who: 'Sample Player', minute: '31' }]),
    away: side('BLE', 'Blue Eagles', token('--surface-dark'), 1, [{ who: 'Sample Player', minute: '20' }]),
  }
  return (
    <figure className="sample" aria-hidden="true">
      <figcaption className="meta">Sample Graphic</figcaption>
      <div ref={box} className="graphic-thumb">
        <div className="graphic-stage" style={{ transform: `scale(${scale})` }}><Result data={data} /></div>
      </div>
    </figure>
  )
}
