import { useEffect, useId, useRef, useState } from 'react'
import { removeBackground } from '../../domain/cutout'
import { cropOf, encodeImage, toCanvas, type Framing } from '../../domain/image'
import { messages } from '../../domain/messages'
import type { Shot } from '../../domain/photoGraphics'
import { Problem } from '../auth/Screen'

// People stand with their head near the top of a tall photo.
const startOf = (w: number, h: number): Framing => ({ x: 0.5, y: w > h ? 0.2 : 0.35, zoom: 1 })
const LIMIT = 4 * 1024 * 1024
const clamp = (v: number) => Math.min(1, Math.max(0, v))
// A replaced picture may still be on its way into a PNG: let that finish first.
const drop = (s: Shot | null) => s && setTimeout(() => [s.photo, s.cut].forEach((u) => u && URL.revokeObjectURL(u)), 15000)

/**
 * One photo for a Graphic: take or choose it, drag and zoom it in its frame. The framed part (and only that) then has its background removed:
 * the model is made for a person who fills the picture, so framing first is what makes match photos work. Nothing leaves the phone.
 */
export function PhotoFramer({ label, w, h, cutout = true, onShot }: { label: string; w: number; h: number; /** Offer to remove the background (default). */ cutout?: boolean; onShot: (s: Shot | null) => void }) {
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null)
  const [f, setF] = useState(() => startOf(w, h))
  const [cutting, setCutting] = useState(cutout)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const view = useRef<HTMLCanvasElement>(null)
  const drag = useRef<{ x: number; y: number } | null>(null)
  const last = useRef<Shot | null>(null)
  const tell = useRef(onShot)
  useEffect(() => void (tell.current = onShot))
  useEffect(() => () => void drop(last.current), [])
  const id = useId()

  async function pick(file: File | undefined) {
    if (!file) return
    setProblem(null)
    try {
      setCanvas(await toCanvas(file, 2400))
      setF(startOf(w, h))
    } catch {
      setProblem(messages.photo_unreadable)
    }
  }

  // The frame on screen follows the finger at once.
  useEffect(() => {
    const el = view.current
    if (!el || !canvas) return
    const c = cropOf(canvas.width, canvas.height, w, h, f)
    el.getContext('2d')!.drawImage(canvas, c.sx, c.sy, c.sw, c.sh, 0, 0, el.width, el.height)
  }, [canvas, f, w, h])

  // The Graphic follows once the photo has been still for a moment.
  useEffect(() => {
    if (!canvas) return
    let live = true
    const timer = setTimeout(async () => {
      setBusy(true)
      try {
        const out = Object.assign(document.createElement('canvas'), { width: w, height: h })
        const c = cropOf(canvas.width, canvas.height, w, h, f)
        out.getContext('2d')!.drawImage(canvas, c.sx, c.sy, c.sw, c.sh, 0, 0, w, h)
        const photo = await encodeImage(out, LIMIT)
        let cut: Blob | null = null
        let why: string | null = null
        if (cutting) {
          try {
            cut = await removeBackground(out, LIMIT)
          } catch (e) {
            why = e instanceof Error && e.message === 'No clear person' ? messages.cutout_unclear : messages.cutout_unavailable
          }
        }
        if (!live) return
        drop(last.current)
        last.current = { photo: URL.createObjectURL(photo), cut: cut && URL.createObjectURL(cut) }
        setProblem(why)
        tell.current(last.current)
      } catch {
        if (live) setProblem(messages.graphic_failed)
      } finally {
        if (live) setBusy(false)
      }
    }, 500)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [canvas, f, cutting, w, h])

  const move = (dx: number, dy: number) => setF((o) => {
    if (!canvas) return o
    // From where the photo really is: a framing past the edge would eat the first part of the next drag.
    const c = cropOf(canvas.width, canvas.height, w, h, o)
    return { ...o, x: clamp((c.sx + c.sw / 2 - dx * c.sw) / canvas.width), y: clamp((c.sy + c.sh / 2 - dy * c.sh) / canvas.height) }
  })

  return (
    <div className="photo-framer">
      <p className="body-strong">{label}</p>
      <input id={`${id}f`} className="ui-visually-hidden file-input" type="file" accept="image/*" onChange={(e) => (void pick(e.target.files?.[0]), (e.target.value = ''))} />
      <label htmlFor={`${id}f`} className="ui-button ui-secondary file-button">
        {canvas ? 'Replace this photo' : 'Take or choose a photo'}<span className="ui-visually-hidden">: {label}</span>
      </label>
      {canvas && (
        <>
          <canvas ref={view} width={w / 2} height={h / 2} className="photo-frame" tabIndex={0} role="application" aria-label={`${label}: drag to move it, or use the arrow keys`}
            onPointerDown={(e) => (e.currentTarget.setPointerCapture(e.pointerId), (drag.current = { x: e.clientX, y: e.clientY }))}
            onPointerMove={(e) => {
              if (!drag.current) return
              const box = e.currentTarget.getBoundingClientRect()
              move((e.clientX - drag.current.x) / box.width, (e.clientY - drag.current.y) / box.height)
              drag.current = { x: e.clientX, y: e.clientY }
            }}
            onPointerUp={() => (drag.current = null)} onPointerCancel={() => (drag.current = null)}
            onKeyDown={(e) => {
              const d = ({ ArrowLeft: [-0.05, 0], ArrowRight: [0.05, 0], ArrowUp: [0, -0.05], ArrowDown: [0, 0.05] } as Record<string, [number, number]>)[e.key]
              if (!d) return
              e.preventDefault()
              move(...d)
            }} />
          <label htmlFor={`${id}z`} className="body-strong">Zoom</label>
          <input id={`${id}z`} type="range" min={1} max={6} step={0.05} value={f.zoom} onChange={(e) => setF((o) => ({ ...o, zoom: Number(e.target.value) }))} />
          {cutout && <label className="choice"><input type="checkbox" checked={cutting} onChange={(e) => setCutting(e.target.checked)} /> <span>Remove the background</span></label>}
          {cutout && <p className="meta">Zoom in until one person fills the frame.</p>}
          <p role="status" className="meta">{busy ? 'Preparing the photo…' : ''}</p>
        </>
      )}
      <Problem text={problem} />
    </div>
  )
}
