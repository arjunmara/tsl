// FT-4 Nepali dictionary check: every t('...') key has a Nepali entry, every entry is used, and its {placeholders} match the key's.
// `npm run check:lang`: reads src/ only, needs no browser.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const files = []
const walk = (dir) => {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f)
    if (statSync(p).isDirectory()) walk(p)
    else if (/\.tsx?$/.test(f) && f !== 'lang.ne.ts') files.push(p)
  }
}
walk('src')
const sources = files.map((f) => [f, readFileSync(f, 'utf8')])

// The dictionary file is plain data: evaluate it as an object literal.
const ne = new Function(readFileSync('src/lang.ne.ts', 'utf8').replace(/export const ne\s*:\s*Record<string,\s*string>\s*=/, 'return'))()
const literal = (src) => new Function(`return ${src}`)()

const errors = []
const used = new Set()
const lit = String.raw`('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*")`
for (const [file, text] of sources) {
  for (const m of text.matchAll(new RegExp(String.raw`(?<![\w.$])t\(\s*${lit}`, 'g'))) {
    const key = literal(m[1])
    used.add(key)
    if (!Object.hasOwn(ne, key)) errors.push(`missing in lang.ne.ts (${file}): ${JSON.stringify(key)}`)
  }
}

// t(messages.code): the text lives in messages.ts.
const messages = new Map()
for (const m of readFileSync('src/domain/messages.ts', 'utf8').matchAll(new RegExp(String.raw`^\s+(\w+): ${lit},?\s*$`, 'gm'))) messages.set(m[1], literal(m[2]))
for (const [file, text] of sources) {
  for (const m of text.matchAll(/(?<![\w.$])t\(\s*messages\.(\w+)/g)) {
    const key = messages.get(m[1])
    if (key === undefined) errors.push(`messages.${m[1]} is not a plain one-line message (${file})`)
    else {
      used.add(key)
      if (!Object.hasOwn(ne, key)) errors.push(`missing in lang.ne.ts (messages.${m[1]}): ${JSON.stringify(key)}`)
    }
  }
}

// Text a dictionary entry is looked up from by variable (t(label), messageFor, a table of labels) sits in the source as written.
const all = sources.map(([, text]) => text).join('\n')
const holes = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',')
for (const [key, value] of Object.entries(ne)) {
  if (!used.has(key) && !all.includes(key) && !all.includes(key.replaceAll("'", "\\'"))) errors.push(`unused entry: ${JSON.stringify(key)}`)
  if (holes(key) !== holes(value)) errors.push(`placeholders differ: ${JSON.stringify(key)} -> ${JSON.stringify(value)}`)
  if (typeof value !== 'string' || value.trim() === '') errors.push(`empty value: ${JSON.stringify(key)}`)
}
assert.equal(errors.length, 0, `\n${errors.join('\n')}`)
console.log(`ok: ${Object.keys(ne).length} Nepali entries, ${used.size} t() keys`)
