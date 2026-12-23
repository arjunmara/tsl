import { logoUrl } from './tournaments'
import { supabase } from './supabase'

// A custom Template stored as data (TB-1, migration 0063): the layout the app renders with `Designed`. The server checks the same shape (`app.template_layout_valid`).

export const FILLS = ['primary', 'secondary', 'navy', 'white'] as const
export const ALIGNS = ['left', 'center', 'right'] as const
export type Fill = (typeof FILLS)[number]
export type Align = (typeof ALIGNS)[number]
/** Position and width in % of the 1080x1350 canvas; the height follows the content. Text blocks also carry their alignment. */
export type Block = { x: number; y: number; w: number; visible: boolean }
export type TextBlock = Block & { align: Align }
export const TEXT_BLOCKS = ['tournament', 'round', 'score', 'goals', 'when'] as const
export const PLAIN_BLOCKS = ['logo', 'home', 'away', 'sponsors'] as const
export type Layout = {
  version: 1
  background: { fill: Fill; image: boolean; dim: number }
  blocks: Record<(typeof TEXT_BLOCKS)[number], TextBlock> & Record<(typeof PLAIN_BLOCKS)[number], Block>
}
export type TemplateDesign = { layout: Layout; backgroundPath: string | null }

const text = (x: number, y: number, w: number, align: Align = 'center'): TextBlock => ({ x, y, w, visible: true, align })
const plain = (x: number, y: number, w: number): Block => ({ x, y, w, visible: true })
/** Where a new design starts: close to Classic. */
export const DEFAULT_LAYOUT: Layout = {
  version: 1,
  background: { fill: 'primary', image: false, dim: 0 },
  blocks: {
    logo: plain(45.5, 4, 9), tournament: text(10, 12, 80), round: text(8, 17.5, 84),
    home: plain(3, 27, 27), score: text(30, 30, 40), away: plain(70, 27, 27),
    goals: text(8, 52, 84), when: text(8, 82, 84), sponsors: plain(8, 89, 84),
  },
}

const num = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi
const obj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const sameKeys = (o: Record<string, unknown>, keys: readonly string[]) => Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k))

/** The exact shape and ranges of a layout, as the server checks them. */
export function validLayout(l: unknown): l is Layout {
  if (!obj(l) || !sameKeys(l, ['version', 'background', 'blocks']) || l.version !== 1) return false
  const bg = l.background
  if (!obj(bg) || !sameKeys(bg, ['fill', 'image', 'dim']) || !FILLS.includes(bg.fill as Fill) || typeof bg.image !== 'boolean' || !num(bg.dim, 0, 80)) return false
  const blocks = l.blocks
  if (!obj(blocks) || !sameKeys(blocks, [...TEXT_BLOCKS, ...PLAIN_BLOCKS])) return false
  return Object.entries(blocks).every(([k, b]) => {
    const isText = (TEXT_BLOCKS as readonly string[]).includes(k)
    return obj(b) && sameKeys(b, isText ? ['x', 'y', 'w', 'visible', 'align'] : ['x', 'y', 'w', 'visible']) && typeof b.visible === 'boolean'
      && (!isText || ALIGNS.includes(b.align as Align)) && num(b.x, 0, 100) && num(b.y, 0, 100) && num(b.w, 5, 100) && b.x + b.w <= 100
  })
}

/** A design as the server gives it ({ layout, background_path }); null when it is not a valid layout. */
export function parseDesign(data: unknown): TemplateDesign | null {
  const d = data as { layout?: unknown; background_path?: unknown } | null
  return d && validLayout(d.layout) ? { layout: d.layout, backgroundPath: typeof d.background_path === 'string' ? d.background_path : null } : null
}

/** The design delivered to a Tournament (null when it has none, the answer isn't a valid layout, or it couldn't be read: the Graphic then falls back as a Template with no design does). */
export async function templateDesignFor(tournamentId: string): Promise<TemplateDesign | null> {
  try {
    const { data, error } = await supabase.schema('app').rpc('template_design_for', { p_tournament_id: tournamentId })
    if (error) return null
    return parseDesign(data)
  } catch {
    return null
  }
}

/** The design to attach to a Graphic: read only for a Tournament with a delivered custom Template (`delivered` is its key), so the picker can show it before it is chosen. */
export const designOf = (delivered: string | null, tournamentId: string) => (delivered ? templateDesignFor(tournamentId) : Promise.resolve(null))

/** The public URL of a design's background image (the asset bucket); the editor previews a just-chosen picture from its local `blob:` URL. */
export const backgroundUrl = (path: string) => (path.startsWith('blob:') ? path : logoUrl(path))

// --- The founder's Template editor (TB-2, migration 0064) ---

/** The nine blocks, in the order the editor lists them. */
export const BLOCKS = ['logo', 'tournament', 'round', 'home', 'away', 'score', 'goals', 'when', 'sponsors'] as const
export type BlockKey = (typeof BLOCKS)[number]
/** Each block's name in words (capitalised in warnings, lower-case in button labels). */
export const BLOCK_NAMES: Record<BlockKey, string> = {
  logo: 'Logo', tournament: 'Tournament name', round: 'Round', home: 'Home team', away: 'Away team', score: 'Score', goals: 'Goals', when: 'Date and venue', sponsors: 'Sponsors',
}
export const isTextBlock = (k: BlockKey) => (TEXT_BLOCKS as readonly string[]).includes(k)

/** A key for a new design: 1 to 40 characters, lower-case letters, digits, hyphens and underscores, not starting with a hyphen or underscore (as the server checks). */
export const validKey = (k: string) => /^[a-z0-9][a-z0-9_-]{0,39}$/.test(k)
export const KEY_RULE = 'Use 1 to 40 lower-case letters, numbers, hyphens or underscores, starting with a letter or number.'

export type StoredDesign = { key: string; name: string; layout: Layout; backgroundPath: string | null; version: number; /** The stored layout failed validation; the design opens on the default layout. */ unreadable?: true }

/** Whether the signed-in user is a platform admin; 'offline' when the answer couldn't be read (the page then shows Unavailable). */
export async function amPlatformAdmin(): Promise<boolean | 'offline'> {
  try {
    const { data, error } = await supabase.schema('app').rpc('am_platform_admin')
    return error ? 'offline' : data === true
  } catch {
    return 'offline'
  }
}

/** Every stored design (an admin's read; the server gives anyone else []). Designs with a layout this app can't read are left out. */
export async function storedDesigns(): Promise<StoredDesign[] | 'offline'> {
  try {
    const { data, error } = await supabase.schema('app').rpc('template_designs')
    if (error || !Array.isArray(data)) return 'offline'
    return (data as Record<string, unknown>[]).flatMap((d) => typeof d.key === 'string' && typeof d.name === 'string'
      ? [{ key: d.key, name: d.name, layout: validLayout(d.layout) ? d.layout : DEFAULT_LAYOUT, backgroundPath: typeof d.background_path === 'string' ? d.background_path : null,
        version: Number(d.version) || 1, ...(validLayout(d.layout) ? {} : { unreadable: true as const }) }] : [])
  } catch {
    return 'offline'
  }
}

export type TemplateRequest = { tournamentId: string; tournamentName: string; brief: string; delivered: boolean; templateKey: string | null; requestedAt: string; deliveredAt: string | null }

/** Every custom Template request (a platform admin's read; the server gives anyone else []), newest first; 'offline' when it couldn't be read. */
export async function templateRequests(): Promise<TemplateRequest[] | 'offline'> {
  try {
    const { data, error } = await supabase.schema('app').rpc('template_requests')
    if (error || !Array.isArray(data)) return 'offline'
    return (data as Record<string, unknown>[]).flatMap((r) => typeof r.tournament_id === 'string' && typeof r.requested_at === 'string'
      ? [{ tournamentId: r.tournament_id, tournamentName: String(r.tournament_name ?? ''), brief: String(r.brief ?? ''), delivered: r.status === 'delivered',
        templateKey: typeof r.template_key === 'string' ? r.template_key : null, requestedAt: r.requested_at, deliveredAt: typeof r.delivered_at === 'string' ? r.delivered_at : null }] : [])
  } catch {
    return 'offline'
  }
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const r2 = (v: number) => Math.round(v * 100) / 100
/** A block put back fully inside the canvas: its width 5 to 100, x + w at most 100, and its bottom (y + h, h = its rendered height in % of the canvas) at most 100. */
export function fitBlock<B extends Block>(b: B, h: number): B {
  const w = clamp(b.w, 5, 100)
  return { ...b, w: r2(w), x: r2(clamp(b.x, 0, 100 - w)), y: r2(clamp(b.y, 0, Math.max(0, 100 - h))) }
}
export const moveBlock = <B extends Block>(b: B, dx: number, dy: number, h: number): B => fitBlock({ ...b, x: b.x + dx, y: b.y + dy }, h)
/** Width changed by `by` % with the top-left corner fixed. */
export const resizeBlock = <B extends Block>(b: B, by: number, h: number): B => fitBlock({ ...b, w: b.w + by }, h)

/** Pairs of visible blocks whose boxes overlap (touching edges don't), in list order. `heights` are the rendered heights in % of the canvas. */
export function overlaps(l: Layout, heights: Partial<Record<BlockKey, number>>): [BlockKey, BlockKey][] {
  const shown = BLOCKS.filter((k) => l.blocks[k].visible && (heights[k] ?? 0) > 0)
  const out: [BlockKey, BlockKey][] = []
  shown.forEach((a, i) => shown.slice(i + 1).forEach((c) => {
    const p = l.blocks[a], q = l.blocks[c]
    const e = 0.05
    if (p.x < q.x + q.w - e && q.x < p.x + p.w - e && p.y < q.y + heights[c]! - e && q.y < p.y + heights[a]! - e) out.push([a, c])
  }))
  return out
}

export const sameDesign = (a: Layout, b: Layout) => JSON.stringify(a) === JSON.stringify(b)
