// Excel (.xlsx) import without a library (XL-1): an .xlsx file is a zip of XML parts. The first sheet becomes CSV text for planImport,
// so Excel and CSV files follow exactly the same rules. Dates typed as Excel dates (serial numbers) become YYYY-MM-DD.
// ponytail: first visible sheet only, formulas give their cached values, no ZIP64 (files over 4 GB); add when a real file needs them.

/** Files bigger than this once unpacked are refused: a phone must not run out of memory on a bad file. */
const MAX_UNPACKED = 20 * 1024 * 1024
const MAX_ROWS = 5000

/** The zip's files by name (stored or deflated entries; the browser inflates). */
async function unzip(buf: ArrayBuffer): Promise<Map<string, () => Promise<string>>> {
  const v = new DataView(buf)
  let end = -1
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) if (v.getUint32(i, true) === 0x06054b50) { end = i; break }
  if (end < 0) throw new Error('not a zip')
  const count = v.getUint16(end + 10, true)
  let p = v.getUint32(end + 16, true)
  const files = new Map<string, () => Promise<string>>()
  if (typeof DecompressionStream === 'undefined') throw new Error('no DecompressionStream')
  let total = 0
  for (let n = 0; n < count; n++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error('bad zip')
    if (v.getUint16(p + 8, true) & 1) throw new Error('encrypted')
    const method = v.getUint16(p + 10, true)
    const size = v.getUint32(p + 20, true)
    total += v.getUint32(p + 24, true)
    if (total > MAX_UNPACKED) throw new Error('too big')
    const nameLen = v.getUint16(p + 28, true)
    const skip = nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true)
    const local = v.getUint32(p + 42, true)
    const name = new TextDecoder().decode(new Uint8Array(buf, p + 46, nameLen))
    if (v.getUint32(local, true) !== 0x04034b50) throw new Error('bad zip')
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true)
    const raw = new Uint8Array(buf, start, size)
    files.set(name, async () => {
      if (method === 0) return new TextDecoder().decode(raw)
      if (method !== 8) throw new Error('unsupported zip method')
      const out = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
      return new Response(out).text()
    })
    p += 46 + skip
  }
  return files
}

const xml = (s: string) => new DOMParser().parseFromString(s, 'application/xml')
// A string's text: every <t> except phonetic readings (<rPh>), which Excel stores beside East Asian text.
const text = (el: Element) => [...el.getElementsByTagName('t')].filter((t) => t.parentElement?.localName !== 'rPh').map((t) => t.textContent ?? '').join('')
const colOf = (ref: string) => {
  const m = /^([A-Z]{1,3})\d+$/.exec(ref)
  const n = m ? [...m[1]!].reduce((x, ch) => x * 26 + ch.charCodeAt(0) - 64, 0) - 1 : -1
  if (n < 0 || n >= 16384) throw new Error('bad cell reference')
  return n
}
/** A cell's value as text: shared and inline strings, booleans, ISO dates (t="d"), error cells as empty, numbers without "7.0" or "1E+1". */
function cellText(c: Element, shared: string[]): string {
  const t = c.getAttribute('t')
  const val = c.getElementsByTagName('v')[0]?.textContent ?? ''
  if (t === 's') return shared[Number(val)] ?? ''
  if (t === 'inlineStr') return text(c)
  if (t === 'b') return val === '1' ? 'TRUE' : 'FALSE'
  if (t === 'e') return ''
  if (t === 'd') return val.slice(0, 10)
  if (t === 'str' || val === '') return val
  const num = Number(val)
  return Number.isFinite(num) ? String(num) : val
}

/** The first sheet's rows as cell text (empty cells ''). */
export async function readXlsx(buf: ArrayBuffer): Promise<string[][]> {
  const files = await unzip(buf)
  const get = async (name: string) => (files.has(name) ? xml(await files.get(name)!()) : null)
  const wb = await get('xl/workbook.xml')
  const rels = await get('xl/_rels/workbook.xml.rels')
  // The first sheet the Organiser can see (a hidden one is skipped).
  const first = [...(wb?.getElementsByTagName('sheet') ?? [])].find((s) => !/hidden/i.test(s.getAttribute('state') ?? ''))
  const rid = first?.getAttribute('r:id')
  const target = rid && rels ? [...rels.getElementsByTagName('Relationship')].find((r) => r.getAttribute('Id') === rid)?.getAttribute('Target') : null
  const path = target ? (target.startsWith('/') ? target.slice(1) : `xl/${target}`) : 'xl/worksheets/sheet1.xml'
  const sheet = await get(path)
  if (!sheet) throw new Error('no sheet')
  const shared = [...((await get('xl/sharedStrings.xml'))?.getElementsByTagName('si') ?? [])].map(text)
  const rows = [...sheet.getElementsByTagName('row')]
  if (rows.length > MAX_ROWS) throw new Error('too many rows')
  return rows.map((row) => {
    const cells: string[] = []
    for (const c of row.getElementsByTagName('c')) {
      const i = c.getAttribute('r') ? colOf(c.getAttribute('r')!) : cells.length
      while (cells.length < i) cells.push('')
      cells[i] = cellText(c, shared)
    }
    return cells
  })
}

/** Days to add to an Excel date serial: 0 in the usual 1900 system, 1462 for a workbook saved in the 1904 system (old Mac Excel). */
export async function dateShift(buf: ArrayBuffer): Promise<number> {
  const files = await unzip(buf)
  const wb = files.has('xl/workbook.xml') ? await files.get('xl/workbook.xml')!() : ''
  return /date1904="(1|true)"/.test(wb) ? 1462 : 0
}

/** An Excel date serial (days since 1899-12-30) as YYYY-MM-DD; other text unchanged. */
export const excelDate = (s: string, shift = 0) => (/^\d{4,5}(\.\d+)?$/.test(s) ? new Date(Date.UTC(1899, 11, 30) + (Math.floor(Number(s)) + shift) * 86400000).toISOString().slice(0, 10) : s)

/** The rows as CSV text; the date_of_birth column (found by its header) is turned from Excel dates into YYYY-MM-DD. */
export function rowsToCsv(rows: string[][], shift = 0): string {
  const dob = (rows[0] ?? []).findIndex((h) => h.trim().toLowerCase() === 'date_of_birth')
  const q = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)
  return rows.map((r, n) => r.map((c, i) => q(n > 0 && i === dob ? excelDate(c.trim(), shift) : c)).join(',')).join('\r\n') + '\r\n'
}
