import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { Navigate, useLocation, useNavigate, useParams } from 'react-router'
import { forgetRefused, noteVersion, send } from '../../domain/commands'
import { formatDate } from '../../domain/format'
import type { ResultData } from '../../domain/graphics'
import { resizeImage } from '../../domain/image'
import { messageFor, messages } from '../../domain/messages'
import {
  ALIGNS, BLOCK_NAMES, BLOCKS, DEFAULT_LAYOUT, fitBlock, isTextBlock, moveBlock, overlaps, resizeBlock, sameDesign, validKey,
  type Align, type BlockKey, type Fill, type Layout, type StoredDesign, type TextBlock,
} from '../../domain/templateDesign'
import { assetBucket } from '../../domain/tournaments'
import { brandDefaults, textColours, token } from '../../ui/brand'
import { backIcon, IconButton, PrimaryButton, SecondaryButton } from '../../ui/Button'
import { ConfirmSheet } from '../../ui/ConfirmSheet'
import { Problem } from '../auth/Screen'
import { Designed } from '../graphics/custom/Designed'
import { Unavailable } from '../setup/Setup'
import { useDesigns } from './TemplateDesigns'
import '../graphics/graphics.css'
import './templates.css'

const W = 1080
const H = 1350
const FILL_NAMES: Record<Fill, string> = { primary: 'Main colour', secondary: 'Second colour', navy: 'Navy', white: 'White' }
const ALIGN_NAMES: Record<Align, string> = { left: 'left', center: 'centre', right: 'right' }
const cap = (s: string) => s.replace(/^./, (c) => c.toUpperCase())
const lower = (k: BlockKey) => BLOCK_NAMES[k].toLowerCase()
const pct = (n: number) => `${Math.round(n)}%`

/** A flat picture as a data URL, so the sample logo and Sponsor plates need no network. */
const swatch = (colour: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="30" fill="${colour}"/></svg>`)}`

/** The preview's Match: two sample Teams, 3-1 with four goals (one in added time), a BS/AD date, a venue and two Sponsors. Never saved. */
function sampleData(primary: string, secondary: string): ResultData {
  const side = (code: string, name: string, kit: string, score: number, goals: { who: string; minute: string }[]) => ({ code, name, kit, score, goals })
  const g = (minute: string) => ({ who: 'Sample Player', minute })
  return {
    paid: true, template: 'classic', tournament: 'Sample Cup', logo: swatch(secondary), primary, secondary, round: 'Group A', pens: null,
    date: formatDate('2026-10-31'), venue: 'Sample Ground',
    home: side('RTM', 'Red Tigers', token('--live'), 3, [g('12'), g('31'), g('45+2')]), away: side('BLE', 'Blue Eagles', token('--surface-dark'), 1, [g('58')]),
    sponsors: [{ name: 'Sample Sponsor', logo: swatch(primary) }, { name: 'Another Sponsor', logo: swatch(token('--live')) }],
  }
}

function useOnline() {
  const [on, setOn] = useState(navigator.onLine)
  useEffect(() => {
    const up = () => setOn(true)
    const down = () => setOn(false)
    window.addEventListener('online', up)
    window.addEventListener('offline', down)
    return () => (window.removeEventListener('online', up), window.removeEventListener('offline', down))
  }, [])
  return on
}

/** /admin/templates/:key: edit one design (or start a new one: the list passes its name in the router state). */
export function TemplateEditor() {
  const { key = '' } = useParams()
  const named = (useLocation().state as { name?: string } | null)?.name
  const designs = useDesigns()
  if (designs === null) return <main className="screen"><p role="status" className="body">Loading the design.</p></main>
  if (designs === 'unavailable' || !validKey(key)) return <Unavailable />
  const found = designs.find((d) => d.key === key)
  if (!found && !named) return <Navigate to="/admin/templates" replace state={{ notice: 'Start a new design from the list.' }} />
  const design: StoredDesign = found ?? { key, name: named!, layout: DEFAULT_LAYOUT, backgroundPath: null, version: 0 }
  return <Editor key={key} design={design} />
}

type Heights = Partial<Record<BlockKey, number>>

function Editor({ design }: { design: StoredDesign }) {
  const navigate = useNavigate()
  const online = useOnline()
  const [saved, setSaved] = useState({ layout: design.layout, path: design.backgroundPath })
  const [version, setVersion] = useState(design.version)
  const [layout, setLayout] = useState<Layout>(design.layout)
  const [path, setPath] = useState<string | null>(design.backgroundPath)
  const latest = useRef({ layout: design.layout, path: design.backgroundPath, picked: null as unknown })
  const [picked, setPicked] = useState<{ blob: Blob; url: string } | null>(null)
  const [sel, setSel] = useState<BlockKey>('score')
  const [brand, setBrand] = useState<'default' | 'custom'>('default')
  const [custom, setCustom] = useState({ primary: textColours().navy, secondary: brandDefaults().secondary })
  const [heights, setHeights] = useState<Heights>({})
  const [notice, setNotice] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [imageProblem, setImageProblem] = useState<string | null>(null)
  const [leaving, setLeaving] = useState(false)
  const [saving, setSaving] = useState(false)
  const pickN = useRef(0)
  const [scale, setScale] = useState(0.3)
  const box = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const fileId = useId()
  useEffect(() => {
    latest.current = { layout, path, picked }
  })
  // An unreadable stored design opens on the default layout and stays saveable until a save repairs it.
  const dirty = !sameDesign(layout, saved.layout) || path !== saved.path || !!picked || (!!design.unreadable && version === design.version)

  useEffect(() => {
    void noteVersion(`design:${design.key}`, design.version)
  }, [design.key, design.version])
  useEffect(() => {
    if (!dirty) return
    const ask = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', ask)
    return () => window.removeEventListener('beforeunload', ask)
  }, [dirty])
  useEffect(() => () => { if (picked) URL.revokeObjectURL(picked.url) }, [picked])

  // The canvas is 1080x1350, scaled to the width of its box.
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const fit = () => el.clientWidth && setScale(el.clientWidth / W)
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const colours = brand === 'default' ? { primary: textColours().navy, secondary: brandDefaults().secondary } : custom
  const data = useMemo(() => sampleData(colours.primary, colours.secondary), [colours.primary, colours.secondary])
  const shown = { layout: { ...layout, background: { ...layout.background, image: !!(picked?.url ?? path) } }, backgroundPath: picked?.url ?? path }

  // Each block's rendered height in % of the canvas, read from the drawing itself.
  useLayoutEffect(() => {
    const el = stage.current
    if (!el) return
    const measure = () => {
      const next: Heights = {}
      for (const k of BLOCKS) {
        const n = el.querySelector<HTMLElement>(`.graphic-block-${k}`)
        if (n) next[k] = Math.round((n.offsetHeight / H) * 10000) / 100
      }
      setHeights((prev) => (BLOCKS.every((k) => prev[k] === next[k]) ? prev : next))
      // A block never leaves the canvas: once its height is known, put its corner back inside (the saved baseline too, so opening a design isn't a change).
      const fit = (l: Layout) => {
        const blocks = { ...l.blocks }
        let changed = false
        for (const k of BLOCKS) {
          const b = blocks[k]
          const h = next[k]
          if (!b.visible || h == null) continue
          const f = fitBlock(b, k === 'goals' ? Math.max(h, 10) : h)
          if (f.x !== b.x || f.y !== b.y || f.w !== b.w) {
            ;(blocks as Record<BlockKey, typeof b>)[k] = f
            changed = true
          }
        }
        return changed ? { ...l, blocks } : l
      }
      setLayout(fit)
      setSaved((v) => { const f = fit(v.layout); return f === v.layout ? v : { ...v, layout: f } })
    }
    measure()
    const ro = new ResizeObserver(measure)
    el.querySelectorAll('.graphic-block').forEach((n) => ro.observe(n))
    void document.fonts?.ready.then(measure)
    return () => ro.disconnect()
  }, [layout, data, picked, path])
  const hOf = (k: BlockKey) => (k === 'goals' ? Math.max(heights[k] ?? 0, 10) : heights[k] ?? 0)
  const change = (k: BlockKey, f: (b: Layout['blocks'][BlockKey]) => Layout['blocks'][BlockKey]) =>
    setLayout((l) => ({ ...l, blocks: { ...l.blocks, [k]: f(l.blocks[k]) } }))
  const step = (k: BlockKey, dx: number, dy: number) => change(k, (b) => moveBlock(b, dx, dy, hOf(k)))
  const size = (k: BlockKey, by: number) => change(k, (b) => resizeBlock(b, by, hOf(k)))
  const setBackground = (patch: Partial<Layout['background']>) => setLayout((l) => ({ ...l, background: { ...l.background, ...patch } }))

  // --- Pointer: drag a block, or its corner handle. Window listeners follow the pointer off the block.
  const stop = useRef<() => void>(() => {})
  useEffect(() => () => stop.current(), [])
  function begin(e: PointerEvent, k: BlockKey, resize = false) {
    if (e.button !== 0 || !e.isPrimary || !box.current) return
    stop.current()
    e.preventDefault()
    e.stopPropagation()
    setSel(k)
    e.currentTarget.closest<HTMLElement>('[data-block]')?.focus()
    const rect = box.current.getBoundingClientRect()
    const start = layout.blocks[k]
    const x0 = e.clientX
    const y0 = e.clientY
    const id = e.pointerId
    const move = (m: globalThis.PointerEvent) => {
      if (m.pointerId !== id) return
      const dx = ((m.clientX - x0) / rect.width) * 100
      const dy = ((m.clientY - y0) / rect.height) * 100
      change(k, () => (resize ? resizeBlock(start, dx, hOf(k)) : moveBlock(start, dx, dy, hOf(k))))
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
    stop.current = () => end()
  }
  function keys(e: KeyboardEvent, k: BlockKey) {
    if (e.ctrlKey || e.altKey || e.metaKey) return
    const by = e.shiftKey ? 5 : 1
    const d = ({ ArrowLeft: [-by, 0], ArrowRight: [by, 0], ArrowUp: [0, -by], ArrowDown: [0, by] } as Record<string, [number, number]>)[e.key]
    if (!d) return
    e.preventDefault()
    step(k, d[0], d[1])
  }

  async function pickImage(file: File | undefined) {
    if (!file) return
    setImageProblem(null)
    const n = ++pickN.current
    try {
      const blob = await resizeImage(file, 1600)
      if (n !== pickN.current) return
      setPicked({ blob, url: URL.createObjectURL(blob) })
      setBackground({ image: true })
    } catch (e) {
      if (n !== pickN.current) return
      setImageProblem(e instanceof RangeError ? messages.image_too_large : messages.logo_unreadable)
    }
  }
  function removeImage() {
    pickN.current++
    setPicked(null)
    setPath(null)
    setBackground({ image: false })
  }

  async function save() {
    if (saving) return
    setSaving(true)
    try {
      await doSave()
    } finally {
      setSaving(false)
    }
  }
  async function doSave() {
    setProblem(null)
    setNotice('')
    const uploaded = picked ? `platform/backgrounds/${crypto.randomUUID()}.webp` : path
    const body: Layout = { ...layout, background: { ...layout.background, image: !!uploaded } }
    const r = await send('save_template_design', { key: design.key, name: design.name, layout: body, background_path: uploaded }, {
      scope: 'global', versionOf: `design:${design.key}`,
      ...(picked && uploaded ? { upload: { bucket: assetBucket, path: uploaded, blob: picked.blob, contentType: picked.blob.type || 'image/webp' } } : {}),
    })
    if (r.ok || r.code === 'queued') {
      // The baseline is what was sent; edits made while it was in flight stay on screen and stay unsaved.
      setSaved({ layout: body, path: uploaded })
      if (latest.current.layout === layout) setLayout(body)
      if (latest.current.picked === picked) {
        setPath(uploaded)
        setPicked(null)
      }
      if (r.ok) setVersion(r.version ?? version + 1)
      setNotice(r.ok ? 'Design saved.' : 'Saved on this phone. It sends when the signal is back.')
    } else if (r.code === 'version_conflict' && version === 0) {
      if (r.commandId) void forgetRefused(r.commandId)
      setProblem('That key was taken meanwhile. Go back and choose another key.')
    } else if (r.code === 'version_conflict') {
      // The hand-back sheet (Save status) offers Keep their version / Send my version.
      setNotice('Someone else changed this design first. Review it in the Save status.')
    } else {
      if (r.commandId) void forgetRefused(r.commandId)
      setProblem(r.uploadFailed ? messages.design_image_failed : messageFor(r.code))
    }
  }

  const b = layout.blocks[sel]
  const name = lower(sel)
  const clashes = overlaps(layout, heights)
  const back = () => (dirty ? setLeaving(true) : navigate('/admin/templates'))
  const status = `${cap(name)}: ${b.visible ? `${pct(b.x)} across, ${pct(b.y)} down, ${pct(b.w)} wide` : 'hidden'}.`
  const hasImage = !!(picked || path)

  return (
    <main className="home td-editor">
      <header className="home-bar">
        <IconButton label="Back to the designs" onClick={back}>{backIcon}</IconButton>
        <h1 className="title home-title">{design.name}</h1>
      </header>
      <p className="body">Drag a block to move it and its corner to resize it, or use the arrow keys and the buttons. The sample Match below is never saved.</p>
      <div className="td-grid">
        <div>
          <div ref={box} className="graphic-thumb td-canvas" data-testid="canvas">
            <div ref={stage} className="graphic-stage" style={{ transform: `scale(${scale})`, width: W, height: H }}>
              <Designed data={data} design={shown} />
            </div>
            <div className="td-overlay">
              {BLOCKS.filter((k) => layout.blocks[k].visible && heights[k] != null).map((k) => {
                const q = layout.blocks[k]
                const on = k === sel
                return (
                  <div key={k} className="td-block" data-block={k} data-selected={on} tabIndex={0} role="group"
                    aria-label={`${BLOCK_NAMES[k]}, ${pct(q.x)} across, ${pct(q.y)} down, ${pct(q.w)} wide`}
                    style={{ left: `${q.x}%`, top: `${q.y}%`, width: `${q.w}%`, height: `${heights[k]}%` }}
                    onPointerDown={(e) => begin(e, k)} onFocus={() => setSel(k)} onKeyDown={(e) => keys(e, k)}>
                    {on && <button type="button" tabIndex={-1} className="td-handle" aria-label={`Resize the ${lower(k)} from its corner`} onPointerDown={(e) => begin(e, k, true)} />}
                  </div>
                )
              })}
            </div>
          </div>
          <p role="status" aria-live="polite" className="body-strong">{status}</p>
          {clashes.length > 0 && (
            <ul className="td-warn" role="status" aria-live="polite">
              {clashes.map(([a, c]) => <li key={a + c} className="body">{BLOCK_NAMES[a]} overlaps {BLOCK_NAMES[c]}.</li>)}
            </ul>
          )}
        </div>

        <div className="td-controls">
          <section className="card" aria-label="Blocks">
            <h2 className="body-strong">Blocks</h2>
            <ul className="td-list">
              {BLOCKS.map((k) => (
                <li key={k} className="td-row" data-selected={k === sel}>
                  <span className="body-strong">{BLOCK_NAMES[k]}{layout.blocks[k].visible ? '' : ' (hidden)'}</span>
                  <SecondaryButton label={`Select ${lower(k)}`} aria-pressed={k === sel} onClick={() => setSel(k)} />
                  <SecondaryButton label={`${layout.blocks[k].visible ? 'Hide' : 'Show'} ${lower(k)}`}
                    onClick={() => change(k, (x) => ({ ...x, visible: !x.visible }))} />
                </li>
              ))}
            </ul>
          </section>

          <section className="card" aria-label={`Move and resize the ${name}`}>
            <h2 className="body-strong">{BLOCK_NAMES[sel]}</h2>
            <div className="td-pad">
              <SecondaryButton label={`Move ${name} up`} onClick={() => step(sel, 0, -1)} />
              <SecondaryButton label={`Move ${name} left`} onClick={() => step(sel, -1, 0)} />
              <SecondaryButton label={`Move ${name} right`} onClick={() => step(sel, 1, 0)} />
              <SecondaryButton label={`Move ${name} down`} onClick={() => step(sel, 0, 1)} />
              <SecondaryButton label={`Make ${name} bigger`} onClick={() => size(sel, 2)} />
              <SecondaryButton label={`Make ${name} smaller`} onClick={() => size(sel, -2)} />
            </div>
            {isTextBlock(sel) && (
              <div className="td-pad">
                {ALIGNS.map((a) => (
                  <SecondaryButton key={a} label={`Align ${name} ${ALIGN_NAMES[a]}`} aria-pressed={(b as TextBlock).align === a}
                    onClick={() => change(sel, (x) => ({ ...x, align: a }))} />
                ))}
              </div>
            )}
            <p className="meta">Arrow keys move the selected block 1%; hold Shift for 5%.</p>
          </section>

          <section className="card" aria-label="Background">
            <h2 className="body-strong">Background</h2>
            <fieldset className="td-field">
              <legend className="body-strong">Fill</legend>
              {(Object.keys(FILL_NAMES) as Fill[]).map((f) => (
                <label key={f} className="td-choice body">
                  <input type="radio" name="fill" checked={layout.background.fill === f} onChange={() => setBackground({ fill: f })} />{FILL_NAMES[f]}
                </label>
              ))}
            </fieldset>
            <input id={fileId} className="ui-visually-hidden file-input" type="file" accept="image/*"
              onChange={(e) => (void pickImage(e.target.files?.[0]), (e.target.value = ''))} />
            <label htmlFor={fileId} className="ui-button ui-secondary file-button">Choose a background image</label>
            {hasImage && <SecondaryButton label="Remove background image" onClick={removeImage} />}
            <Problem text={imageProblem} />
            <label className="td-field body-strong">Dim: {layout.background.dim}%
              <input type="range" min={0} max={80} step={5} value={layout.background.dim} disabled={!hasImage}
                onChange={(e) => setBackground({ dim: Number(e.target.value) })} />
            </label>
          </section>

          <section className="card" aria-label="Preview colours">
            <h2 className="body-strong">Preview colours</h2>
            <p className="meta">Only for this preview; it is never saved.</p>
            <label className="td-field body-strong">Sample brand
              <select className="ui-input" value={brand} onChange={(e) => setBrand(e.target.value as 'default' | 'custom')}>
                <option value="default">Navy and orange</option>
                <option value="custom">Choose colours</option>
              </select>
            </label>
            {brand === 'custom' && (
              <>
                <label className="td-field body-strong">Sample main colour
                  <input type="color" value={custom.primary} onChange={(e) => setCustom((c) => ({ ...c, primary: e.target.value }))} />
                </label>
                <label className="td-field body-strong">Sample second colour
                  <input type="color" value={custom.secondary} onChange={(e) => setCustom((c) => ({ ...c, secondary: e.target.value }))} />
                </label>
              </>
            )}
          </section>

          <section className="card" aria-label="Save the design">
            <p role="status" aria-live="polite" className="body">{notice}</p>
            <Problem text={problem} />
            {saving ? <PrimaryButton label="Save design" disabled disabledReason="Saving…" />
              : !online ? <PrimaryButton label="Save design" disabled disabledReason="Saving needs a signal." />
              : dirty ? <PrimaryButton label="Save design" onClick={() => void save()} />
                : <PrimaryButton label="Save design" disabled disabledReason="Move, resize, hide or restyle a block first." />}
          </section>
        </div>
      </div>
      <ConfirmSheet open={leaving} title="Leave without saving?" before="Your unsaved changes" after="Discarded" actionLabel="Leave without saving" destructive
        onConfirm={() => navigate('/admin/templates')} onClose={() => setLeaving(false)} />
    </main>
  )
}
