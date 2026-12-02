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

/** The design delivered to a Tournament (null when it has none, the answer isn't a valid layout, or it couldn't be read: the Graphic then falls back as a Template with no design does). */
export async function templateDesignFor(tournamentId: string): Promise<TemplateDesign | null> {
  try {
    const { data, error } = await supabase.schema('app').rpc('template_design_for', { p_tournament_id: tournamentId })
    if (error) return null
    const d = data as { layout?: unknown; background_path?: unknown } | null
    return d && validLayout(d.layout) ? { layout: d.layout, backgroundPath: typeof d.background_path === 'string' ? d.background_path : null } : null
  } catch {
    return null
  }
}

/** The design to attach to a Graphic: read only for a Tournament with a delivered custom Template (`delivered` is its key), so the picker can show it before it is chosen. */
export const designOf = (delivered: string | null, tournamentId: string) => (delivered ? templateDesignFor(tournamentId) : Promise.resolve(null))

/** The public URL of a design's background image (the asset bucket). */
export const backgroundUrl = (path: string) => logoUrl(path)
