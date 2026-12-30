import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { useNavigate, useParams } from 'react-router'
import { serverNow } from '../../domain/clock'
import { forgetRefused, noteVersion, queuedFor, send, useOutbox } from '../../domain/commands'
import { fullLayout, moved, resized, resizedFrom, sameLayout, SAFE, snapped, type Corner } from '../../domain/layout'
import { messageFor } from '../../domain/messages'
import {
  DEFAULT_LAYOUT, DESIGNS, fullScreen, LAYER_NAMES, LAYERS, overlayLink, readLayout, readOverlay, type Design, type LayerKey, type Layout, type LineupSide, type OverlayState,
} from '../../domain/overlay'
import { backIcon, IconButton, PrimaryButton, SecondaryButton } from '../../ui/Button'
import { ConfirmSheet } from '../../ui/ConfirmSheet'
import { Problem } from '../auth/Screen'
import { Designed, newsNow } from '../overlay/designs'
import { LayerBox, layerNode, sceneLayers } from '../overlay/Overlay'
import { Unavailable, UUID } from '../setup/Setup'
import './layout.css'

type Scene = NonNullable<OverlayState['scene']>
const SCENE_LAYERS: LayerKey[] = ['score_bug', 'break', 'starting_soon']
const cap = (s: string) => s.replace(/^./, (c) => c.toUpperCase())
const versionKey = (tournamentId: string) => `layout:${tournamentId}`
const CORNERS: Corner[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right']

type Extra = 'lineups' | 'goal' | 'card' | 'sub'
const EXTRAS = { goal: 'a goal', card: 'a card', sub: 'a substitution' } as const
const sampleSide = (code: string, name: string, kit: string | null): LineupSide => ({ code, name, kit, formation: '4-3-3',
  starters: Array.from({ length: 11 }, (_, i) => ({ number: i + 1, name: `Player ${i + 1}` })), bench: Array.from({ length: 5 }, (_, i) => ({ number: i + 12, name: `Player ${i + 12}` })) })
/** What the canvas shows where the Tournament has no On-air Match, Sponsors or branding yet. */
const SAMPLE: OverlayState = {
  match: {
    id: 'sample', status: 'live', periods: 2, rules: { foul_warning: 5, timeouts_per_period: 1, power_play_minutes: 2 },
    home: { code: 'HOM', kit: null }, away: { code: 'AWY', kit: null }, score: { home: 2, away: 1 },
    clock: { running: false, anchor_at: null, elapsed_ms: 754_000, period: 1 }, period: 1, fouls: { home: 2, away: 5 }, timeouts: { home: 1, away: 0 },
  },
  next_fixture: { home: 'HOM', away: 'AWY', home_name: 'Home FC', away_name: 'Away FC', kickoff_at: null },
  sponsors: [{ caption: 'Your sponsor', logo_path: '' }],
  ads: [],
  scene: 'score_bug',
}
/** The canvas state with the made-up line-ups of its two Teams, or a goal, card or substitution of the moment `at`. */
const withExtra = (s: OverlayState, extra: Extra | null, at: string): OverlayState => {
  const m = s.match!
  if (extra === 'goal') return { ...s, match: { ...m, goals: [{ side: 'home', name: 'Player 9', number: 9, minute: 12, own_goal: false, at }] } }
  if (extra === 'card' || extra === 'sub') return { ...s, match: { ...m, goals: [], moments: [{ kind: extra, side: 'home', name: 'Player 7', number: 7, minute: 12, card: extra === 'card' ? 'yellow' : null, on_name: 'Player 14', on_number: 14, at }] } }
  return extra ? { ...s, lineups: { home: sampleSide(m.home.code, m.home.name ?? m.home.code, m.home.kit), away: sampleSide(m.away.code, m.away.name ?? m.away.code, m.away.kit) } } : s
}
/** The real state's Match, Teams, branding and Sponsors, with the sample where it has none. */
const canvasState = (real: OverlayState | null): OverlayState => ({
  ...SAMPLE,
  ...(real?.match ? { match: real.match } : {}),
  ...(real?.next_fixture ? { next_fixture: real.next_fixture } : {}),
  ...(real?.branding ? { branding: real.branding } : {}),
  ...(real?.sponsors?.length ? { sponsors: real.sponsors } : {}),
  ...(real?.ads?.length ? { ads: real.ads } : {}),
})

/** /t/:tournamentId/settings/overlay/layout: move, resize and hide the Overlay's Layers on a 16:9 stage. */
export function LayoutEditor() {
  const { tournamentId = '' } = useParams()
  if (!UUID.test(tournamentId)) return <Unavailable />
  return <Editor key={tournamentId} tournamentId={tournamentId} />
}

function Editor({ tournamentId }: { tournamentId: string }) {
  const navigate = useNavigate()
  const pending = useOutbox().entries.length
  const [paid, setPaid] = useState<boolean | 'offline' | 'missing' | null>(null)
  const [real, setReal] = useState<OverlayState | null>(null)
  const [saved, setSaved] = useState<Layout | null>(null)
  const [draft, setDraft] = useState<Layout>(fullLayout(null))
  const [sel, setSel] = useState<LayerKey>('score_bug')
  const [scene, setScene] = useState<Scene>('score_bug')
  // The line-ups or some news, shown on the canvas with made-up Players; the news goes after its 10 seconds, as on the stream.
  const [extra, setExtra] = useState<Extra | null>(null)
  const [newsAt, setNewsAt] = useState('')
  const [notice, setNotice] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [leaving, setLeaving] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [, tick] = useState(0)
  const stage = useRef<HTMLDivElement>(null)
  const dirty = !!saved && !sameLayout(saved, draft)
  const latest = useRef({ saved })
  useEffect(() => {
    latest.current = { saved }
  }, [saved])

  // The link says whether the Season is Paid and holds the key for the real state.
  useEffect(() => {
    let live = true
    void overlayLink(tournamentId).then(async (l) => {
      if (!live) return
      if (l === 'missing' || l === 'offline') return setPaid(l)
      setPaid(l.paid)
      if (l.paid) {
        const s = await readOverlay(l.key)
        if (live) setReal(s)
      }
    })
    return () => {
      live = false
    }
  }, [tournamentId])

  // The saved Layout, with this user's queued save laid over it; read again as the queue empties. An unedited draft follows what was read.
  const [offline, setOffline] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    void (async () => {
      const r = await readLayout(tournamentId)
      const queued = (await queuedFor(tournamentId)).filter((e) => e.name === 'save_layout').at(-1)
      if (!live) return
      if (r === 'offline' && !queued) return setOffline(true)
      setOffline(false)
      if (r !== 'offline') void noteVersion(versionKey(tournamentId), r.version)
      const now = fullLayout(queued ? (queued.args.layout as Layout | null) : r === 'offline' ? null : r.layout)
      setDraft((d) => (latest.current.saved === null || sameLayout(latest.current.saved, d) ? now : d))
      setSaved(now)
    })()
    return () => {
      live = false
    }
  }, [tournamentId, pending, attempt])

  // The clock on a real running Match moves.
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [])
  // The browser asks before the tab closes with unsaved changes.
  useEffect(() => {
    if (!dirty) return
    const ask = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', ask)
    return () => window.removeEventListener('beforeunload', ask)
  }, [dirty])

  const place = useCallback((k: LayerKey, p: Layout['layers'][LayerKey]) => setDraft((d) => ({ ...d, layers: { ...d.layers, [k]: p } })), [])
  const name = LAYER_NAMES[sel]
  const p = draft.layers[sel]
  const fixed = fullScreen(draft, sel)

  function choose(k: LayerKey) {
    setSel(k)
    setExtra(null)
    if (!sceneLayers(scene).includes(k)) setScene(k === 'ticker' ? 'score_bug' : (k as Scene))
  }
  function preview(k: LayerKey) {
    setSel(k)
    setExtra(null)
    setScene(k as Scene)
    setNotice(`Showing the ${LAYER_NAMES[k]} on the canvas only. The stream is not changed.`)
  }
  function previewExtra(x: Extra) {
    setExtra(x)
    setSel('score_bug')
    setScene('score_bug')
    setNewsAt(serverNow().toISOString())
    setNotice(x !== 'lineups' ? `Showing ${EXTRAS[x]}, made up, on the canvas for 10 seconds. The stream is not changed.` : 'Showing made-up line-ups on the canvas only. The stream is not changed.')
  }
  function pickDesign(value: string) {
    setDraft((d) => ({ layers: d.layers, ...(value ? { design: value as Design } : {}) }))
    setNotice('Save the layout to use this design on the stream.')
  }
  const step = (k: LayerKey, dx: number, dy: number) => place(k, moved(k, draft.layers[k], dx, dy))
  const resize = (k: LayerKey, by: number) => place(k, resized(k, draft.layers[k], by))

  // --- Pointer: drag a Layer, or one of its corners. Window listeners follow the pointer off the Layer; the stage's size is read at the start.
  const stopDrag = useRef<() => void>(() => {})
  useEffect(() => () => stopDrag.current(), [])
  function begin(e: PointerEvent, k: LayerKey, corner?: Corner) {
    if (e.button !== 0 || !e.isPrimary || !stage.current) return
    stopDrag.current()
    e.preventDefault()
    e.stopPropagation()
    choose(k)
    e.currentTarget.closest<HTMLElement>('[data-layer]')?.focus()
    if (fullScreen(draft, k)) return
    const box = stage.current.getBoundingClientRect()
    const start = draft.layers[k]
    const x0 = e.clientX
    const y0 = e.clientY
    const id = e.pointerId
    const move = (m: globalThis.PointerEvent) => {
      if (m.pointerId !== id) return
      const dx = ((m.clientX - x0) / box.width) * 100
      const dy = ((m.clientY - y0) / box.height) * 100
      place(k, corner ? resizedFrom(k, start, corner, dx) : snapped(k, { ...start, x: start.x + dx, y: start.y + dy }))
    }
    const end = (m?: globalThis.PointerEvent) => {
      if (m && m.pointerId !== id) return
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
    stopDrag.current = () => end()
  }
  function keys(e: KeyboardEvent, k: LayerKey) {
    if (e.ctrlKey || e.altKey || e.metaKey || fullScreen(draft, k)) return
    const by = e.shiftKey ? 5 : 1
    const d = ({ ArrowLeft: [-by, 0], ArrowRight: [by, 0], ArrowUp: [0, -by], ArrowDown: [0, by] } as Record<string, [number, number]>)[e.key]
    if (!d) return
    e.preventDefault()
    step(k, d[0], d[1])
  }

  /** Sends the Layout; false when it was refused (not ok and not queued), so the caller can put the screen back. */
  async function save(layout: Layout | null, said: string): Promise<boolean> {
    setProblem(null)
    const r = await send('save_layout', { tournament_id: tournamentId, layout }, { scope: tournamentId, versionOf: versionKey(tournamentId) })
    if (r.ok) setNotice(said)
    else if (r.code === 'queued') setNotice('Saved on this phone. It sends when the signal is back.')
    // A conflict waits in the hand-back sheet (Keep their version / Send my version); any other refusal is said here and dropped.
    else if (r.code === 'version_conflict') setNotice('Someone else changed the layout first. Review it in the Save status.')
    else {
      if (r.commandId) void forgetRefused(r.commandId)
      setProblem(messageFor(r.code))
      return false
    }
    return true
  }
  function saveDraft() {
    const before = saved
    setSaved(draft)
    void save(draft, 'Layout saved. The stream follows within 2 seconds.').then((ok) => ok || setSaved(before))
  }
  function reset() {
    const d = fullLayout(null)
    const before = { saved, draft }
    setSaved(d)
    setDraft(d)
    void save(null, 'Layout reset to the default.').then((ok) => {
      if (ok) return
      setSaved(before.saved)
      setDraft(before.draft)
    })
  }
  const back = () => (dirty ? setLeaving(true) : navigate(`/t/${tournamentId}/settings/overlay`))

  if (paid === 'missing') return <Unavailable />
  const unreadable = offline && saved === null
  const state = withExtra(canvasState(real), extra, newsAt)
  const news = draft.design ? newsNow({ ...state, layout: draft }) : null
  const all = sceneLayers(scene)
  const status = `${cap(name)}: ${!p.visible ? 'hidden' : fixed ? 'fills the frame' : `${Math.round(p.x)}% across, ${Math.round(p.y)}% down, ${Math.round(p.w)}% wide`}.`
  const sameAsDefault = saved && sameLayout(saved, DEFAULT_LAYOUT) && !dirty

  return (
    <main className="home layout-editor">
      <header className="home-bar">
        <IconButton label="Back to the Overlay settings" onClick={back}>{backIcon}</IconButton>
        <h1 className="title home-title">Overlay design and layout</h1>
      </header>
      {paid === null ? <p role="status" className="body">Loading the layout.</p>
        : paid === 'offline' ? <Problem text="Can't reach the server. The layout editor needs a signal." />
        : paid === false ? <p className="body">The Overlay is part of the Paid tier.</p>
        : <>
          {saved === null && !offline ? <p role="status" className="body">Loading the layout.</p> : unreadable ? <><Problem text="The layout needs a signal to load." /><SecondaryButton label="Load the layout again" onClick={() => setAttempt((n) => n + 1)} /></> : <>
          <section className="card" aria-label="Design">
            <label className="ui-field"><span className="body-strong">Design of the Overlay</span>
              <select className="ui-input" value={draft.design ?? ''} onChange={(e) => pickDesign(e.target.value)}>
                <option value="">Simple</option>
                {Object.entries(DESIGNS).map(([k, n]) => <option key={k} value={k}>{n}</option>)}
              </select>
            </label>
            <SecondaryButton label="Preview line-ups" aria-pressed={extra === 'lineups'} onClick={() => previewExtra('lineups')} />
            {draft.design ? (['goal', 'card', 'sub'] as const).map((x) => <SecondaryButton key={x} label={`Preview ${EXTRAS[x]}`} onClick={() => previewExtra(x)} />)
              : <p className="meta">The simple design does not announce goals, cards or substitutions.</p>}
          </section>
          <p className="body">Drag a Layer to move it and its corners to resize it, or use the arrow keys and the buttons below. Layers stay inside the gold safe area.</p>
          <div className="layout-stage" ref={stage} data-testid="stage">
            <div className="layout-safe" aria-hidden="true" style={{ inset: `${SAFE}%` }} />
            {extra === 'lineups' && <LayerBox layer="break" layout={draft}>{layerNode('lineups', state, draft)}</LayerBox>}
            {extra !== 'lineups' && LAYERS.filter((k) => all.includes(k)).map((k) => {
              const q = draft.layers[k]
              const on = k === sel
              return (
                <LayerBox key={k} layer={k} layout={draft} className="layout-layer" data-selected={on} data-hidden={!q.visible}
                  tabIndex={0} role="group"
                  aria-label={`${cap(LAYER_NAMES[k])}${q.visible ? '' : ', hidden'}, ${fullScreen(draft, k) ? 'fills the frame' : `${Math.round(q.x)}% across, ${Math.round(q.y)}% down, ${Math.round(q.w)}% wide`}`}
                  onPointerDown={(e) => begin(e, k)} onFocus={() => setSel(k)} onKeyDown={(e) => keys(e, k)}>
                  {q.visible ? layerNode(k, state, draft, true) : <span className="layout-ghost">{cap(LAYER_NAMES[k])} is hidden</span>}
                  {on && !fullScreen(draft, k) && CORNERS.map((c) => (
                    <button key={c} type="button" tabIndex={-1} className={`layout-handle layout-handle-${c}`} aria-label={`Resize the ${LAYER_NAMES[k]} from its ${c.replace('-', ' ')} corner`}
                      onPointerDown={(e) => begin(e, k, c)} />
                  ))}
                </LayerBox>
              )
            })}
            {news && <Designed part="news" state={{ ...state, layout: draft }} news={news} />}
          </div>
          <p role="status" aria-live="polite" className="body-strong">{status}</p>
          <p role="status" aria-live="polite" className="body">{notice}</p>
          <Problem text={problem} />

          <section className="card" aria-label="Layers">
            <h2 className="body-strong">Layers</h2>
            <ul className="layout-list">
              {LAYERS.map((k) => (
                <li key={k} className="layout-row" data-selected={k === sel}>
                  <span className="body-strong">{cap(LAYER_NAMES[k])}{draft.layers[k].visible ? '' : ' (hidden)'}</span>
                  <SecondaryButton label={`Select ${LAYER_NAMES[k]}`} aria-pressed={k === sel} onClick={() => choose(k)} />
                  <SecondaryButton label={`${draft.layers[k].visible ? 'Hide' : 'Show'} ${LAYER_NAMES[k]}`}
                    onClick={() => place(k, { ...draft.layers[k], visible: !draft.layers[k].visible })} />
                  {SCENE_LAYERS.includes(k) && <SecondaryButton label={`Preview ${LAYER_NAMES[k]}`} aria-pressed={scene === k} onClick={() => preview(k)} />}
                </li>
              ))}
            </ul>
          </section>

          <section className="card" aria-label={`Move and resize the ${name}`}>
            <h2 className="body-strong">{cap(name)}</h2>
            {fixed ? <p className="body">This design fills the frame with the {name}, so it can't be moved or resized. You can still hide it.</p> : <><div className="layout-pad">
              <SecondaryButton label={`Move ${name} up`} onClick={() => step(sel, 0, -1)} />
              <SecondaryButton label={`Move ${name} left`} onClick={() => step(sel, -1, 0)} />
              <SecondaryButton label={`Move ${name} right`} onClick={() => step(sel, 1, 0)} />
              <SecondaryButton label={`Move ${name} down`} onClick={() => step(sel, 0, 1)} />
              <SecondaryButton label={`Make ${name} bigger`} onClick={() => resize(sel, 2)} />
              <SecondaryButton label={`Make ${name} smaller`} onClick={() => resize(sel, -2)} />
            </div>
            <p className="meta">Arrow keys move the selected Layer 1%; hold Shift for 5%.</p></>}
          </section>

          <section className="card" aria-label="Save the layout">
            {dirty ? <PrimaryButton label="Save layout" onClick={saveDraft} />
              : <PrimaryButton label="Save layout" disabled disabledReason="Choose a design, or move, resize or hide a Layer first." />}
            {sameAsDefault ? <p className="meta">This is the default layout.</p> : <SecondaryButton label="Reset to default" onClick={() => setResetting(true)} />}
          </section>
        </>}</>}
      <ConfirmSheet open={resetting} title="Reset the layout?" before="Your layout" after="The default layout" actionLabel="Reset to the default layout"
        note="The stream follows within 2 seconds. This is logged." destructive onConfirm={reset} onClose={() => setResetting(false)} />
      <ConfirmSheet open={leaving} title="Leave without saving?" before="Your unsaved changes" after="Discarded" actionLabel="Leave without saving" destructive
        onConfirm={() => navigate(`/t/${tournamentId}/settings/overlay`)} onClose={() => setLeaving(false)} />
    </main>
  )
}
