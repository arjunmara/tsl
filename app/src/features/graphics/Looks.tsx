import { forwardRef, type CSSProperties, type ReactNode } from 'react'
import type { PlayerData, ResultData, Side } from '../../domain/graphics'
import type { ListData } from '../../domain/listGraphics'
import { brandDefaults, contrast, darken, inkFor, lighten, mix, readable, textColours, token } from '../../ui/brand'
import { PhotoArt } from './LookArt'
import { Fit, GoalList, leader, MadeWith, useGoalFit } from './shared'
import './graphics.css'
import './looks.css'

/**
 * The looks: Templates that share one markup per kind (Result, Player, list) and differ in fonts, palette, artwork and layout, all in looks.css.
 * To add one: a line in LOOKS, a `.look-<key>` block in looks.css, its fonts in index.html, its value in TEMPLATES, and a migration widening `set_template`.
 * Text always sits on a solid colour chosen here (4.5:1 whatever its size, as Fit shrinks type); artwork stays clear of it.
 */
type Sizes = { /** Largest px of the score, a Team name, a Player's name and the big word; each shrinks to fit its box. */ num: number; team: number; name: number; word: number; /** Fit's `tall` for the display font. */ tall: number }
type Colours = { bg: string; fg?: string; ac?: string; pn?: string }
type Look = Sizes & { colours: (primary: string, secondary: string) => Colours; /** One of the drawn Gulmi scenes: they share the .look-scene layout. */ scene?: true; /** A printed photo of a Gulmi landmark (LookArt.tsx) and the credit its licence asks for, printed on the Graphic. */ photo?: string }

/** The cloth of the Dhaka look: deeper than the brand colour, unless that is so light that deepening only muddies it. */
const dyed = (p: string) => {
  const r = readable(p, textColours())
  return r.text === textColours().white ? mix(r.panel, token('--look-night'), 0.25) : r.panel
}

/** A colour deepened until white reads on it at min:1. At 10 it is the one ink the photo looks print with. */
const printInk = (p: string, min = 10) => {
  const { white } = textColours()
  let c = p
  for (let t = 0.05; t < 1 && contrast(white, c) < min; t += 0.05) c = mix(p, token('--look-night'), t)
  return c
}
/** The second colour, paled until the ink reads on it (4.5:1): the photo looks' sky and accent. */
const sky = (s: string, ink: string) => {
  let c = s
  for (let t = 0.05; t < 1 && contrast(ink, c) < 4.5; t += 0.05) c = mix(s, token('--look-card'), t)
  return c
}
const printed = (p: string, s: string) => ({ bg: printInk(p), fg: token('--look-card'), ac: sky(s, printInk(p)) })

const scene = { num: 300, team: 76, name: 132, word: 380, tall: 1.2, scene: true } as const
const LOOKS: Record<string, Look> = {
  floodlight: { num: 450, team: 72, name: 150, word: 430, tall: 0.95, colours: (p) => ({ bg: mix(p, token('--look-night'), 0.8) }) },
  blocks: { num: 470, team: 84, name: 104, word: 300, tall: 1.2, colours: (p) => ({ bg: readable(p, textColours()).panel }) },
  retro: { num: 330, team: 84, name: 120, word: 300, tall: 1.2, colours: () => ({ bg: token('--look-cream') }) },
  frontpage: { num: 250, team: 56, name: 124, word: 330, tall: 1.2, colours: (p) => ({ bg: token('--look-paper'), pn: p }) },
  scoreboard: { num: 440, team: 72, name: 120, word: 400, tall: 1.2, colours: (_, s) => ({ bg: token('--look-night'), pn: token('--look-board'), ac: lighten(s, 0.15) }) },
  dhaka: { num: 370, team: 80, name: 150, word: 420, tall: 1.2, colours: (p) => ({ bg: dyed(p) }) },
  gulmi: { ...scene, colours: (p) => ({ bg: mix(p, token('--look-night'), 0.65) }) },
  resunga: { ...scene, colours: (p) => ({ bg: mix(p, token('--look-night'), 0.65) }) },
  sunrise: { ...scene, colours: (p) => ({ bg: printInk(mix(p, token('--look-night'), 0.38), 7) }) },
  ridi: { ...scene, colours: (p) => ({ bg: mix(token('--look-river'), p, 0.18) }) },
  postcard: { ...scene, colours: (p) => ({ bg: token('--look-cream'), ac: p }) },
  salai: { num: 130, team: 46, name: 68, word: 230, tall: 1.05, colours: printed, photo: 'Gkpanthi, CC BY-SA 4.0' },
  mandir: { num: 230, team: 48, name: 68, word: 250, tall: 1.05, colours: printed, photo: 'Siddhant2057, CC BY-SA 4.0' },
  chhaya: { num: 150, team: 44, name: 60, word: 170, tall: 1.2, photo: 'Krish Dulal, CC BY-SA 3.0', colours: (p, s) => {
    const ink = printInk(p)
    return { bg: mix(sky(s, ink), token('--look-card'), 0.15), fg: ink, ac: ink }
  } },
}
export const isLook = (template: string) => Object.hasOwn(LOOKS, template)

/** A woven Dhaka band: stepped diamonds as one repeating tile. */
function weave(a: string, b: string, c: string) {
  const steps = [1, 3, 5, 7, 5, 3, 1]
  const diamond = (cx: number, fill: string, cut: number) => steps.map((w, y) => (w - cut > 0 ? `<rect x="${cx - (w - cut) / 2}" y="${y + 0.5}" width="${w - cut}" height="1" fill="${fill}"/>` : '')).join('')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 8" shape-rendering="crispEdges"><rect width="16" height="8" fill="${c}"/>${diamond(4, a, 0)}${diamond(4, c, 2)}${diamond(4, b, 4)}${diamond(12, b, 0)}${diamond(12, c, 2)}${diamond(12, a, 4)}</svg>`
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`
}

type Base = Pick<ResultData, 'template' | 'primary' | 'secondary'>
/** Every colour a look's CSS uses, as custom properties on its root. */
function paint(d: Base, sides?: { home: Side; away: Side }): CSSProperties {
  const ink = textColours()
  const def = brandDefaults()
  const p = d.primary ?? def.primary
  const s = d.secondary ?? def.secondary
  const c = LOOKS[d.template]!.colours(p, s)
  const fg = c.fg ?? inkFor([c.bg], 0, ink).text
  const pair = (fill: string, own?: string) => {
    const r = inkFor([fill], 0, ink, own)
    return [r.fill ?? fill, r.text] as const
  }
  const ac = c.ac ?? s
  const [tag, onTag] = pair(ac)
  const [pn, onPn] = pair(c.pn ?? p)
  const [h, onH] = pair(sides?.home.kit ?? p)
  const [a, onA] = pair(sides?.away.kit ?? s)
  return {
    '--bg': c.bg, '--fg': fg, '--ac': ac, '--act': inkFor([c.bg], 0, ink, ac).text, '--tag': tag, '--on-tag': onTag, '--pn': pn, '--on-pn': onPn, '--pn-ac': inkFor([pn], 0, ink, ac).text,
    /* a kit colour as large type on the ground, or the ground's own ink */ '--h-ink': inkFor([c.bg], 0, ink, h).text, '--a-ink': inkFor([c.bg], 0, ink, a).text, '--h': h, '--on-h': onH, '--a': a, '--on-a': onA, '--row': mix(c.bg, fg, 0.09), '--line': mix(c.bg, fg, 0.3), '--p': p, '--p2': lighten(p, 0.35), '--s2': darken(s, 0.3),
    '--sky1': mix(c.bg, token('--look-card'), 0.24), '--sky2': mix(c.bg, token('--look-card'), 0.5), '--sky3': mix(c.bg, token('--look-card'), 0.78), '--r1': mix(c.bg, ac, 0.22), '--r2': mix(c.bg, ac, 0.45), '--r3': mix(c.bg, ac, 0.72), '--ray': mix(ac, token('--look-card'), 0.55),
    ...(d.template === 'dhaka' ? { '--weave': weave(s, ink.white, darken(p, 0.45)) } : {}),
  } as CSSProperties
}

/** A long Team name breaks at the space nearest its middle, so it stays about twice as large as on one line. */
function twoLines(name: string) {
  if (name.length <= 16) return name
  const at = [...name.matchAll(/\s+/g)].map((m) => m.index).sort((a, b) => Math.abs(a - name.length / 2) - Math.abs(b - name.length / 2))[0]
  return at ? `${name.slice(0, at)}\n${name.slice(at).trim()}` : name
}

/** The classes every kind of one look shares. */
const classOf = (t: string) => `look-${t}${LOOKS[t]!.scene ? ' look-scene' : ''}${LOOKS[t]!.photo ? ' look-photo' : ''}`
const Art = ({ t }: { t: string }) => (LOOKS[t]!.photo ? <PhotoArt look={t} /> : <div className="look-art" />)

const Head = ({ d, title }: { d: { logo: string | null; tournament: string }; title: string }) => (
  <header className="look-head">
    {d.logo && <img className="graphic-logo" src={d.logo} alt="" crossOrigin="anonymous" />}
    <p className="look-event">{d.tournament}</p>
    <p className="look-title">{title}</p>
  </header>
)
const Scenery = ({ t }: { t: string }) => LOOKS[t]!.scene && <div className="look-scenery" />
const Foot = ({ d, lines, bare, art, scenery = true }: { d: Pick<ResultData, 'sponsors' | 'paid' | 'template' | 'design'>; lines: string[]; /** No picture, so no credit. */ bare?: boolean; art?: ReactNode; /** false when the block above the foot carries the scene. */ scenery?: boolean }) => (
  <footer className="look-foot">
    {art}
    {scenery && <Scenery t={d.template} />}
    {lines.length > 0 && <p className="graphic-when">{lines.join('\n')}</p>}
    {d.sponsors.length > 0 && (
      <div className="graphic-sponsors">
        {d.sponsors.map((x, i) => <div key={i} className="graphic-plate"><img src={x.logo} alt="" crossOrigin="anonymous" /><span>{x.name}</span></div>)}
      </div>
    )}
    {LOOKS[d.template]!.photo && !bare
      ? <div className="look-marks"><p className="look-credit">Photo: {LOOKS[d.template]!.photo}, edited</p><MadeWith paid={d.paid} template={d.template} design={d.design} /></div>
      : <MadeWith paid={d.paid} template={d.template} design={d.design} />}
  </footer>
)

/** What happened, in words: the Front page's headline; the other looks show it as a tag. */
function headline(d: ResultData) {
  const win = leader(d)
  if (!win) return `${d.home.name} and ${d.away.name} draw`
  const [w, l] = win === 'home' ? [d.home.name, d.away.name] : [d.away.name, d.home.name]
  return d.walkover ? `${w} win by walkover` : d.pens ? `${w} beat ${l} on penalties` : `${w} beat ${l}`
}

export const LookResult = forwardRef<HTMLDivElement, { data: ResultData }>(function LookResult({ data: d }, ref) {
  const { area, limit } = useGoalFit(Math.max(d.home.goals.length, d.away.goals.length), [d.template, d.sponsors.length, d.date, d.venue, d.pens])
  const look = LOOKS[d.template]!
  const news = headline(d)
  const win = look.photo && leader(d)
  const status = d.walkover ? 'Walkover' : d.pens ? `${d.pens.home}–${d.pens.away} on penalties` : 'Full time'
  const side = (k: 'home' | 'away') => (
    <section className={`look-side look-${k}`}>
      <p className="look-crest"><span>{d[k].code}</span></p>
      {look.photo && <p className="look-kit"><i />{win === k && <svg viewBox="-10 -10 20 20" role="img" aria-label="Winner"><path d="M0-10 2.5-3.4 9.5-3.1 4 1.3 5.9 8.1 0 4.2-5.9 8.1-4 1.3-9.5-3.1-2.5-3.4Z" /></svg>}</p>}
      <Fit className="look-team" text={twoLines(d[k].name)} max={look.team} />
      <Fit className="look-num" text={String(d[k].score)} max={look.num} />
      <div ref={k === 'home' ? area : undefined} className="look-goals"><GoalList side={d[k]} limit={limit} /></div>
    </section>
  )
  return (
    <div ref={ref} className={`graphic-classic look look-result ${classOf(d.template)}`} data-template={d.template} style={paint(d, d)}>
      <Art t={d.template} />
      <Head d={d} title={d.template === 'salai' ? `${d.round} · ${status}` : d.round} />
      {d.template === 'frontpage' && <p className="look-news" style={{ fontSize: news.length <= 28 ? 120 : news.length <= 48 ? 92 : 64 }}>{news}</p>}
      <div className="look-sides">
        {side('home')}
        <p className="look-tag">{status}</p>
        {side('away')}
      </div>
      <Foot d={d} lines={[d.date, d.venue].filter(Boolean)} />
    </div>
  )
})

export const LookPlayer = forwardRef<HTMLDivElement, { data: PlayerData }>(function LookPlayer({ data }, ref) {
  const b = data.base
  const look = LOOKS[b.template]!
  // With no cut-out the minute takes the Player's place; with no minute either, the word has the stage to itself.
  const alone = !data.cutout || !!look.photo
  return (
    <div ref={ref} className={`graphic-player look look-player ${classOf(b.template)}${alone ? ' look-alone' : ''}`} data-template={b.template} style={paint(b, b)}>
      <Art t={b.template} />
      <Head d={b} title={b.round} />
      {look.photo && data.cutout && <img className="graphic-cutout" src={data.cutout} alt="" crossOrigin="anonymous" />}
      <div className="look-stage">
        <Fit className="look-word" text={data.word} max={look.word} tall={alone ? look.tall : undefined} />
        {data.cutout && !look.photo ? <img className="graphic-cutout" src={data.cutout} alt="" crossOrigin="anonymous" /> : data.minute != null && <Fit className="look-minute" text={`${data.minute}′`} max={look.num} tall={look.tall} />}
      </div>
      <div className="look-info">
        <Scenery t={b.template} />
        <p className="look-tag">{data.label}{data.minute != null && !alone && ` ${data.minute}′`}</p>
        <Fit className="look-name" text={look.photo ? twoLines(data.name) : data.name} max={look.name} />
        <p className="look-facts">
          {[data.team, data.assist && `Assist: ${data.assist}`, data.kind !== 'award' && `${b.home.code} ${b.home.score}–${b.away.score} ${b.away.code}`].filter(Boolean).join(' · ')}
        </p>
      </div>
      <Foot d={b} lines={[b.date, b.venue].filter(Boolean)} scenery={false} />
    </div>
  )
})

/** children: the list itself, drawn by List.tsx for every Template. */
export const LookList = forwardRef<HTMLDivElement, { data: ListData; children: ReactNode }>(function LookList({ data, children }, ref) {
  return (
    <div ref={ref} className={`graphic-classic graphic-list look look-list ${classOf(data.template)}${data.dense ? ' graphic-dense' : ''}`} data-template={data.template} style={paint(data)}>
      {!LOOKS[data.template]!.photo && <div className="look-art" />}
      <Head d={data} title={data.title} />
      <p className="graphic-when graphic-sub">{data.sub}</p>
      <div className="graphic-listbody">{children}</div>
      <Foot d={data} lines={data.foot} bare={data.dense} art={LOOKS[data.template]!.photo && !data.dense && <PhotoArt look={data.template} />} />
    </div>
  )
})
