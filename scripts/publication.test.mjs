// the numbered publication: ordering, byte pinning, and the gate. no network
import test from 'node:test'
import assert from 'node:assert/strict'
import { publication, validatepublication, sha256, encode } from './lib/publication.mjs'

const cat = (day, extra = '') => Buffer.from(JSON.stringify({ schemaVersion: 3, generatedAt: day, x: extra }, null, 2) + '\n')
const st = (n) => Buffer.from(JSON.stringify({ checkedAt: n }) + '\n')
const T = (h) => `2026-12-20T${String(h).padStart(2, '0')}:00:00Z`

test('the first publication is number 1 and a quiet run keeps the same document', () => {
  const a = publication(null, cat('2026-12-20'), st(1), T(9))
  assert.equal(a.sequence, 1)
  assert.deepEqual(validatepublication(a, cat('2026-12-20'), st(1)), [])
  assert.equal(publication(a, cat('2026-12-20'), st(1), T(10)), a, 'identical bytes: nothing new to publish, nothing for a client to fetch')
})

test('several publications on one day get increasing numbers, a correction and a withdrawal included', () => {
  let p = publication(null, cat('2026-12-20', 'a'), st(1), T(9))
  const seen = [p.sequence]
  for (const [h, body] of [[10, 'newer release'], [11, 'withdrawn'], [12, 'corrected']]) { p = publication(p, cat('2026-12-20', body), st(h), T(h)); seen.push(p.sequence) }
  assert.deepEqual(seen, [1, 2, 3, 4])
  assert.equal(p.catalog.generatedAt, '2026-12-20')
  assert.equal(publication(p, cat('2026-12-20', 'corrected'), st(13), T(13)).sequence, 5, 'a status change alone is a new publication: its evidence belongs to it')
})

test('the document pins the exact bytes and the gate refuses any other', () => {
  const c = cat('2026-12-20'), s = st(1)
  const p = publication(null, c, s, T(9))
  assert.equal(p.catalog.sha256, sha256(c))
  assert.match(validatepublication(p, cat('2026-12-20', 'other'), s).join(), /catalog does not match/)
  assert.match(validatepublication(p, c, st(2)).join(), /status does not match/)
  assert.match(validatepublication({ ...p, catalog: { ...p.catalog, generatedAt: '2026-12-21' } }, c, s).join(), /catalog day does not match/)
  for (const bad of [{ ...p, sequence: 0 }, { ...p, sequence: 1.5 }, { ...p, publishedAt: 'yesterday' }, { ...p, schemaVersion: 2 }, { ...p, catalog: { ...p.catalog, sha256: 'zz' } }, { ...p, status: { file: 'other.json', sha256: p.status.sha256, bytes: 3 } }]) {
    assert.ok(validatepublication(bad, c, s).length > 0, JSON.stringify(bad).slice(0, 60))
  }
})

test('the sequence never goes back and two publications never share one', () => {
  const c = cat('2026-12-20'), s = st(1)
  const p1 = publication(null, c, s, T(9)), p2 = publication(p1, cat('2026-12-20', 'b'), s, T(10))
  assert.deepEqual(validatepublication(p2, cat('2026-12-20', 'b'), s, p1), [])
  assert.match(validatepublication(p1, c, s, p2).join(), /went backwards/)
  const rival = { ...p2, publishedAt: T(11) }
  assert.match(validatepublication(rival, cat('2026-12-20', 'b'), s, p2).join(), /share one sequence/)
  assert.deepEqual(validatepublication(p2, cat('2026-12-20', 'b'), s, p2), [])
})

test('a document without a status section is valid, and the encoding is stable', () => {
  const p = publication(null, cat('2026-12-20'), null, T(9))
  assert.ok(!('status' in p))
  assert.deepEqual(validatepublication(p, cat('2026-12-20'), null), [])
  assert.equal(encode(p), encode(JSON.parse(encode(p))))
})
