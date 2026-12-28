// Squad progress check: counts and the document rule match submit_team. `npm run check:progress`, no browser.
import assert from 'node:assert/strict'
import { squadProgress } from '../src/domain/squadProgress.ts'

const doc = (o) => ({ documentType: 'citizenship', documentNumber: '12', scanName: 'a.webp', verified: false, ...o })
const players = [
  { id: 'a', eligibility: doc(), photo: {} },
  { id: 'b', eligibility: doc({ scanName: null }), photo: null },
  { id: 'c', eligibility: doc({ scanName: null, verified: true }), photo: null },
  { id: 'd', eligibility: null, photo: null },
]
const p = squadProgress(players, 5, 8)
assert.deepEqual([p.count, p.short, p.over, p.documents, p.photos], [4, 1, 0, 2, 1])
assert.deepEqual(p.noDocument.map((x) => x.id), ['b', 'd'])
assert.equal(squadProgress(players, 5, 8, true).documents, 3) // a paper entry needs no scan
assert.equal(squadProgress(players, 1, 3).over, 1)
assert.equal(squadProgress(players, null, null).short, 0)
// An EMIS number needs no scan, but still its number (0086).
const emis = (o) => squadProgress([{ id: 'e', eligibility: doc({ documentType: 'emis', scanName: null, ...o }), photo: null }], 1, 1).documents
assert.deepEqual([emis(), emis({ documentNumber: '' })], [1, 0])
console.log('ok')
