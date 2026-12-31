/** The Overlay's Layout (supabase/migrations/0050): where each Layer sits on the 16:9 stage. No Supabase here, so the editor's geometry runs anywhere. */

/** The Overlay's Layers, in the order the editor lists them. */
export const LAYERS = ['score_bug', 'ticker', 'popup', 'break', 'starting_soon'] as const
export type LayerKey = (typeof LAYERS)[number]
/** Where a Layer sits, in % of the 16:9 stage: x, y its top-left corner (0 to 100), w its width (5 to 100); its height follows its aspect ratio. */
export type Place = { x: number; y: number; w: number; visible: boolean }
export type Layout = { layers: Record<LayerKey, Place>; design?: Design }
/** The Overlay's designs (0087; Maidan and Kuna 0090). None saved is the simple look. */
export const DESIGNS = { broadcast: 'Broadcast', light: 'Light', teams: 'Team colours', glass: 'Glass', maidan: 'Maidan', kuna: 'Kuna' } as const
export type Design = keyof typeof DESIGNS
/** A design draws these screens over the whole frame, so they are not moved or resized. */
export const fullScreen = (layout: Layout | null | undefined, k: LayerKey) => !!layout?.design && (k === 'break' || k === 'starting_soon')

/** Each Layer's name in words, as the editor's buttons use it. */
export const LAYER_NAMES: Record<LayerKey, string> = {
  score_bug: 'score bug', ticker: 'sponsor ticker', popup: 'ad pop-up', break: 'break screen', starting_soon: 'starting-soon screen',
}

/** The default Layout (where 7.2 to 7.4 put the Layers): the one place it lives. */
export const DEFAULT_LAYOUT: Layout = {
  layers: {
    score_bug: { x: 1.4, y: 2.5, w: 40, visible: true },
    ticker: { x: 1.4, y: 25.5, w: 34, visible: true },
    popup: { x: 58.6, y: 57.5, w: 40, visible: true },
    break: { x: 10, y: 10, w: 80, visible: true },
    starting_soon: { x: 10, y: 10, w: 80, visible: true },
  },
}
/** Each Layer's height as a share of its width, in % of the stage (so its aspect ratio never changes): the default size's h / w. */
const HEIGHT_AT_DEFAULT: Record<LayerKey, number> = { score_bug: 20, ticker: 7.5, popup: 40, break: 80, starting_soon: 80 }
/** A Layer's height in % of the stage height at width `w`. */
export const layerHeight = (k: LayerKey, w: number) => (w * HEIGHT_AT_DEFAULT[k]) / DEFAULT_LAYOUT.layers[k].w
/** The width, in % of the stage width, at which a Layer is `h` % of the stage height tall. */
export const layerWidth = (k: LayerKey, h: number) => (h * DEFAULT_LAYOUT.layers[k].w) / HEIGHT_AT_DEFAULT[k]

const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : d)
/** A Layer's place from a saved Layout, each bad or missing value falling back to the default. */
export function placeOf(layout: Layout | null | undefined, k: LayerKey): Place {
  const d = DEFAULT_LAYOUT.layers[k]
  const p = layout?.layers?.[k] as Partial<Place> | undefined
  if (!p || typeof p !== 'object') return d
  // Wholly inside the frame, height included, whatever was saved.
  const w = num(p.w, 5, 100, d.w)
  const x = Math.min(num(p.x, 0, 100, d.x), 100 - w)
  const y = Math.max(0, Math.min(num(p.y, 0, 100, d.y), 100 - layerHeight(k, w)))
  return { x, y, w, visible: typeof p.visible === 'boolean' ? p.visible : d.visible }
}
/** A whole Layout, with every Layer filled in. */
export const fullLayout = (layout: Layout | null | undefined): Layout => ({
  layers: Object.fromEntries(LAYERS.map((k) => [k, placeOf(layout, k)])) as Layout['layers'],
  ...(layout?.design && Object.hasOwn(DESIGNS, layout.design) ? { design: layout.design } : {}),
})


const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const round = (v: number) => Math.round(v * 100) / 100
/** Layers stay inside the safe area: this many % in from every edge. */
export const SAFE = 5

/** A Layer's height in % of the stage height. */
export const heightOf = (k: LayerKey, p: Place) => layerHeight(k, p.w)

/** Puts a Layer back inside the safe area: its width at most what the area holds (and at least 5), then its corner so the box fits. */
export function fit(k: LayerKey, p: Place): Place {
  const w = clamp(p.w, 5, Math.min(100 - 2 * SAFE, layerWidth(k, 100 - 2 * SAFE)))
  const h = layerHeight(k, w)
  return { ...p, w: round(w), x: round(clamp(p.x, SAFE, 100 - SAFE - w)), y: round(clamp(p.y, SAFE, 100 - SAFE - h)) }
}

/** The same Place moved by dx, dy (% of the stage) and kept inside the safe area. */
export const moved = (k: LayerKey, p: Place, dx: number, dy: number): Place => fit(k, { ...p, x: p.x + dx, y: p.y + dy })

/** A drag's place: moved, then snapped to the safe-area edges and the centre when within 1%. */
export function snapped(k: LayerKey, p: Place): Place {
  const f = fit(k, p)
  const h = layerHeight(k, f.w)
  const near = (v: number, to: number[]) => to.find((t) => Math.abs(v - t) <= 1) ?? v
  return fit(k, { ...f, x: near(f.x, [SAFE, 50 - f.w / 2, 100 - SAFE - f.w]), y: near(f.y, [SAFE, 50 - h / 2, 100 - SAFE - h]) })
}

export type Corner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
/** Dragging a corner by dx (% of the stage width) keeps the opposite corner fixed and the aspect ratio. */
export function resizedFrom(k: LayerKey, start: Place, corner: Corner, dx: number): Place {
  const right = corner.endsWith('right')
  const bottom = corner.startsWith('bottom')
  const h0 = layerHeight(k, start.w)
  // Most the safe area allows on the dragged sides, from the fixed corner.
  const room = Math.min(right ? 100 - SAFE - start.x : start.x + start.w - SAFE, layerWidth(k, bottom ? 100 - SAFE - start.y : start.y + h0 - SAFE))
  const w = clamp(start.w + (right ? dx : -dx), 5, Math.max(5, room))
  const h = layerHeight(k, w)
  return fit(k, { ...start, w, x: right ? start.x : start.x + start.w - w, y: bottom ? start.y : start.y + h0 - h })
}

/** "Make bigger" / "Make smaller": 2% of the stage width, from the top-left corner. */
export const resized = (k: LayerKey, p: Place, by: number): Place => fit(k, { ...p, w: p.w + by })

export const sameLayout = (a: Layout, b: Layout) => a.design === b.design && LAYERS.every((k) => {
  const p = a.layers[k], q = b.layers[k]
  return p.x === q.x && p.y === q.y && p.w === q.w && p.visible === q.visible
})
