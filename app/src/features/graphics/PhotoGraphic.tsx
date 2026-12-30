import { forwardRef, useLayoutEffect, useRef, useState } from 'react'
import { bigWord, SCORERS, type PhotoData } from '../../domain/photoGraphics'
import { brandDefaults, darken, inkFor, readable, textColours } from '../../ui/brand'
import { GoalList, MadeWith } from './shared'
import './graphics.css'
import './photo.css'

/** Text that shrinks to its box's width, so a long school or family name is never cut. */
function Fit({ text, max, className }: { text: string; max: number; className: string }) {
  const el = useRef<HTMLSpanElement>(null)
  const [px, setPx] = useState(max)
  useLayoutEffect(() => {
    const fit = () => {
      const n = el.current
      if (!n?.parentElement) return
      const now = parseFloat(getComputedStyle(n).fontSize)
      setPx(Math.min(max, Math.floor((now * n.parentElement.clientWidth) / Math.max(n.offsetWidth, 1))))
    }
    fit()
    void document.fonts.ready.then(fit)
  }, [text, max])
  return <p className={className}><span ref={el} style={{ fontSize: px }}>{text}</span></p>
}

/** A Graphic around a match-day photo, 1080x1350, back to front: the photo, a shade, (for a Player) the big name, the cut-out Player over it, then the facts on solid panels. */
export const PhotoGraphic = forwardRef<HTMLDivElement, { data: PhotoData }>(function PhotoGraphic({ data }, ref) {
  const { base, logos, kickOff } = data.d
  const ink = textColours()
  const def = brandDefaults()
  const primary = base.primary ?? def.primary
  const accent = base.secondary ?? def.secondary
  const panel = readable(primary, ink)
  const chip = inkFor([accent], 40, ink)
  const solid = { background: panel.panel, color: panel.text }
  const tag = { background: chip.fill ?? accent, color: chip.text }
  const crest = (k: 'home' | 'away') => {
    const kit = inkFor([base[k].kit ?? ink.navy], 60, ink)
    return logos[k] ? <span className="photo-crest" style={{ background: ink.white }}><img src={logos[k]} alt="" crossOrigin="anonymous" /></span>
      : <span className="photo-crest" style={{ background: kit.fill ?? base[k].kit ?? ink.navy, color: kit.text }}>{base[k].code}</span>
  }
  const top = (
    <div className="photo-top">
      <span className="photo-event" style={solid}>{base.logo && <img src={base.logo} alt="" crossOrigin="anonymous" />}<span>{base.tournament}</span></span>
    </div>
  )
  const foot = (
    <div className="photo-foot">
      {data.sponsor && <div className="graphic-plate"><img src={data.sponsor.logo} alt="" crossOrigin="anonymous" /><span>Presented by {data.sponsor.name}</span></div>}
      {!base.paid && <div className="photo-made" style={solid}><MadeWith paid={base.paid} template={base.template} design={base.design} /></div>}
    </div>
  )
  const root = (children: React.ReactNode) => (
    <div ref={ref} className={`graphic-player photo-graphic photo-${data.kind}`} style={{ background: darken(primary, 0.3), color: ink.white }}>{children}</div>
  )
  const when = [[base.date, kickOff].filter(Boolean).join(', '), base.venue].filter(Boolean)

  if (data.kind === 'preview') {
    const half = (k: 'home' | 'away', i: number) => {
      const s = data.shots[i]
      const kit = base[k].kit ?? primary
      return (
        <div className={`photo-half photo-half-${k}`} style={{ background: `linear-gradient(${i ? 20 : 160}deg, ${kit}, ${darken(kit, 0.65)})` }}>
          {s && <img className="photo-half-img" src={s.cut ?? s.photo} alt="" />}
        </div>
      )
    }
    return root(
      <>
        {half('home', 0)}
        {half('away', 1)}
        <div className="photo-slash" style={{ background: accent }} />
        <div className="photo-name photo-name-home" style={solid}>{crest('home')}<Fit className="photo-team" text={base.home.name} max={76} /></div>
        <div className="photo-vs" style={tag}>VS</div>
        <div className="photo-name photo-name-away" style={solid}>{crest('away')}<Fit className="photo-team" text={base.away.name} max={76} /></div>
        {top}
        <div className="photo-bottom"><div className="photo-when" style={solid}><b>{base.round}</b>{when.map((x) => <span key={x}>{x}</span>)}</div>{foot}</div>
      </>,
    )
  }

  const shot = data.shots[0]
  if (data.kind === 'result') {
    const most = Math.max(base.home.goals.length, base.away.goals.length)
    return root(
      <>
        {shot && <img className="photo-upper" src={shot.photo} alt="" />}
        <div className="photo-shade" style={{ background: `linear-gradient(180deg, ${ink.navy}00 50%, ${ink.navy} 72%)` }} />
        <div className="graphic-frame" style={{ borderColor: accent, borderWidth: 14 }} />
        {top}
        <div className="photo-bottom">
          <div className="photo-label" style={tag}>{base.walkover ? 'Walkover' : 'Full time'} · {base.round}</div>
          <div className="photo-score" style={solid}>
            {crest('home')}<span className="photo-num">{base.home.score}</span><i style={{ background: accent }} /><span className="photo-num">{base.away.score}</span>{crest('away')}
          </div>
          <div className="photo-names" style={solid}><Fit className="photo-team" text={base.home.name} max={40} /><Fit className="photo-team" text={base.away.name} max={40} /></div>
          {base.pens && <p className="photo-pens" style={solid}>{base.pens.home}–{base.pens.away} on penalties</p>}
          {most > 0 && <div className="photo-goals" style={solid}><GoalList side={base.home} limit={most > 4 ? 3 : 4} /><GoalList side={base.away} limit={most > 4 ? 3 : 4} /></div>}
          {foot}
        </div>
      </>,
    )
  }

  if (data.kind === 'fact') {
    const n = data.fact.length
    return root(
      <>
        {shot && <img className="photo-full" src={shot.photo} alt="" />}
        <div className="photo-shade" style={{ background: `linear-gradient(180deg, ${ink.navy}00 45%, ${ink.navy} 100%)` }} />
        <div className="graphic-frame" style={{ borderColor: accent, borderWidth: 14 }} />
        {top}
        <div className="photo-bottom">
          <div className="photo-label photo-ask" style={tag}>Did you know?</div>
          <p className="photo-fact-text" style={{ ...solid, fontSize: n <= 60 ? 72 : n <= 120 ? 58 : 46 }}>{data.fact.trim()}</p>
          {foot}
        </div>
      </>,
    )
  }
  if (data.kind === 'scorers') {
    const all = data.d.scorers
    const rows = all.slice(0, SCORERS)
    // Players level with the last row who did not fit are counted, never dropped in silence.
    const level = all.slice(SCORERS).filter((s) => s.goals === rows.at(-1)?.goals)
    return root(
      <>
        {shot && <img className="photo-scorer-img" src={shot.photo} alt="" />}
        <div className="photo-shade" style={{ background: `linear-gradient(180deg, ${ink.navy}00 30%, ${ink.navy} 54%)` }} />
        {top}
        <div className="photo-bottom">
          <div className="photo-label" style={tag}>Top scorers</div>
          <div className="photo-table" style={solid}>
            {rows.map((s) => {
              const kit = inkFor([s.kit ?? ink.navy], 40, ink)
              return (
                <div key={`${s.name}${s.code}`} className="photo-row">
                  <b>{s.rank}</b>
                  <span className="photo-crest photo-crest-s" style={s.logo ? { background: ink.white } : { background: kit.fill ?? s.kit ?? ink.navy, color: kit.text }}>{s.logo ? <img src={s.logo} alt="" crossOrigin="anonymous" /> : s.code}</span>
                  <div className="photo-who"><Fit className="photo-team" text={s.name} max={46} /><Fit className="photo-of" text={s.team} max={30} /></div>
                  <b className="photo-tally">{s.goals}</b>
                </div>)
            })}
            {level.length > 0 && <p className="photo-level">and {level.length} more on {rows.at(-1)!.goals} {rows.at(-1)!.goals === 1 ? 'goal' : 'goals'}</p>}
          </div>
          {foot}
        </div>
      </>,
    )
  }

  const p = data.player
  return root(
    <>
      {shot && <img className="photo-full" src={shot.photo} alt="" />}
      <div className="photo-shade" style={{ background: `${darken(primary, 0.35)}b0` }} />
      {p && <div className="photo-word"><Fit className="photo-surname" text={bigWord(p)} max={380} /></div>}
      {shot?.cut && <img className="photo-full" src={shot.cut} alt="" />}
      <div className="photo-shade" style={{ background: `linear-gradient(180deg, ${ink.navy}00 60%, ${ink.navy}d0 100%)` }} />
      {top}
      {p && (
        <div className="photo-bottom">
          {p.mom && <div className="photo-label" style={tag}>Man of the Match</div>}
          <div className="photo-panel" style={solid}>
            {crest(p.side)}
            <div className="photo-who"><Fit className="photo-team" text={p.name} max={64} /><span>{base.home.code} {base.home.score}–{base.away.score} {base.away.code} · {base.round}</span></div>
            {p.stats.map((s) => <div key={s.label} className="photo-stat"><b>{s.value}</b><span>{s.label}</span></div>)}
          </div>
          {foot}
        </div>
      )}
    </>,
  )
})
