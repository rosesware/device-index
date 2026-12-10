// read-only Pages Functions: /api/health and /api/lookup, against an in-memory mock of the D1 binding
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as health from '../functions/api/health.js'
import * as lookup from '../functions/api/lookup.js'

// a mock D1: tables maps a table name to rows; a query on a name that is not in it throws D1's "no such table" error.
// every statement is recorded so the tests can assert it is a SELECT with bound values only
function mockdb(tables, { fail = false } = {}) {
  const log = []
  return {
    log,
    prepare(sql) {
      return {
        bind(...params) {
          return {
            async all() {
              log.push({ sql, params })
              if (fail) throw new Error('D1_ERROR: internal secret detail')
              if (/^SELECT 1 AS ok$/.test(sql)) return { results: [{ ok: 1 }] }
              if (/FROM sqlite_master/.test(sql)) return { results: params.filter((n) => n in tables).map((name) => ({ name })) }
              const t = /FROM (\w+)/.exec(sql)[1]
              if (!(t in tables)) throw new Error(`D1_ERROR: no such table: ${t}: SQLITE_ERROR`)
              return { results: tables[t] }
            },
          }
        },
      }
    },
  }
}
const call = (fn, path, db, method = 'GET') => fn.onRequest({ request: new Request('https://device-index.pages.dev' + path, { method }), env: db ? { DB: db } : {} })
const feed = [{ source: 'asus:PRIME X870-P', item: 'BIOS:1', verified_at: '2026-12-10T04:30:00Z', payload: JSON.stringify({ model: 'PRIME X870-P', vendor: 'ASUS', type: 'BIOS', version: '1234', release_date: '2026-11-01', source_url: 'https://www.asus.com/x', artifact_url: 'javascript:alert(1)', description_html: '<b>secret</b>' }) }]
const all = { kore_public_updates: feed, routes: [{ category: 'Motherboard/GPU', brand_or_source: 'ASUS', method: 'm', landing_url: 'https://www.asus.com/' }], hardware_ids: [{ bus: 'pci', vendor_id: '10DE', product_id: '2684', subvendor_id: '', subproduct_or_interface: '', label: 'AD102' }], asus_publications: [], catalog_observations: [] }

const SECURITY = (r) => { assert.equal(r.headers.get('content-type'), 'application/json; charset=utf-8'); assert.equal(r.headers.get('x-content-type-options'), 'nosniff') }

test('api: only GET is accepted, with Allow and no caching of the refusal', async () => {
  for (const fn of [health, lookup]) for (const m of ['POST', 'PUT', 'DELETE', 'PATCH', 'HEAD']) {
    const db = mockdb(all)
    const r = await call(fn, '/api/x?q=asus', db, m)
    assert.equal(r.status, 405, m); assert.equal(r.headers.get('allow'), 'GET'); assert.equal(r.headers.get('cache-control'), 'no-store'); SECURITY(r)
    assert.equal(db.log.length, 0, 'a refused request never reaches D1')
  }
})

test('lookup: missing, ambiguous, malformed and overlong parameters are 400 and never reach D1', async () => {
  const bad = ['/api/lookup', '/api/lookup?q=', '/api/lookup?q=a', `/api/lookup?q=${'a'.repeat(65)}`, "/api/lookup?q=x'%20OR%201=1", '/api/lookup?q=a%00b', '/api/lookup?q=asus&brand=asus',
    '/api/lookup?bus=isa&vid=10DE', '/api/lookup?bus=pci', '/api/lookup?bus=pci&vid=10D', '/api/lookup?bus=pci&vid=10DG', '/api/lookup?bus=pci&vid=10DE&pid=26', '/api/lookup?vid=10DE',
    `/api/lookup?brand=${'b'.repeat(49)}`, '/api/lookup?brand=%25', '/api/lookup?q=asus&limit=0', '/api/lookup?q=asus&limit=51', '/api/lookup?q=asus&limit=abc', '/api/lookup?q=asus&limit=-1']
  for (const p of bad) {
    const db = mockdb(all)
    const r = await call(lookup, p, db)
    assert.equal(r.status, 400, p); assert.equal((await r.json()).ok, false); assert.equal(r.headers.get('cache-control'), 'no-store'); SECURITY(r)
    assert.equal(db.log.length, 0, p)
  }
})

test('lookup q: prepared SELECTs with bound, escaped values and a bounded limit; headers and shaped feed rows', async () => {
  const db = mockdb(all)
  const r = await call(lookup, '/api/lookup?q=PRIME%20X870_P%25&limit=500', db)
  assert.equal(r.status, 400, 'limit above 50 is refused, not clamped')
  const ok = await call(lookup, '/api/lookup?q=PRIME%20X870-P', db)
  assert.equal(ok.status, 200); SECURITY(ok); assert.equal(ok.headers.get('cache-control'), 'public, max-age=300')
  const body = await ok.json()
  assert.deepEqual([body.ok, body.mode, body.limit, body.snapshotReady, body.liveReady], [true, 'q', 20, true, true])
  assert.deepEqual(body.results.updates[0], { source: 'asus:PRIME X870-P', item: 'BIOS:1', verifiedAt: '2026-12-10T04:30:00Z', model: 'PRIME X870-P', vendor: 'ASUS', type: 'BIOS', version: '1234', releaseDate: '2026-11-01', sourceUrl: 'https://www.asus.com/x', artifactUrl: null })
  assert.ok(!JSON.stringify(body).includes('secret'), 'payload text outside the shaped fields never leaves')
  assert.ok(db.log.length >= 3)
  for (const { sql, params } of db.log) {
    assert.match(sql, /^SELECT /); assert.ok(!/\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|PRAGMA|ATTACH)\b/i.test(sql), sql)
    assert.ok(!sql.includes('PRIME') && !sql.includes('X870'), 'user text is never in the SQL')
    assert.ok(params.includes(20), 'limit is bound')
  }
  const wild = mockdb(all); await call(lookup, '/api/lookup?q=100%25_x', wild)
  assert.ok(wild.log.every((l) => l.params[0] === '%100%25_x%'.replace('%25', '\\%').replace('_', '\\_') || String(l.params[0]).startsWith('100\\%\\_x') || l.params[0] === '%100\\%\\_x%'), 'LIKE wildcards in the term are escaped')
})

test('lookup ids: bus, vid and pid are normalised to upper-case hex and bound; limit up to 50', async () => {
  const db = mockdb(all)
  const r = await call(lookup, '/api/lookup?bus=pci&vid=10de&pid=2684&limit=50', db)
  const body = await r.json()
  assert.equal(r.status, 200); assert.equal(body.mode, 'id'); assert.equal(body.results.hardwareIds[0].label, 'AD102')
  assert.deepEqual(db.log[0].params, ['pci', '10DE', '2684', 50])
  const vend = mockdb(all); await call(lookup, '/api/lookup?bus=usb&vid=046d', vend)
  assert.deepEqual(vend.log[0].params, ['usb', '046D', null, 20])
})

test('lookup brand: routes and feed rows', async () => {
  const db = mockdb(all)
  const body = await (await call(lookup, '/api/lookup?brand=ASUS', db)).json()
  assert.equal(body.results.routes[0].brand_or_source, 'ASUS'); assert.equal(body.results.updates.length, 1)
})

test('lookup degrades cleanly while snapshot tables are not imported, and while the feed view is not created', async () => {
  const live = mockdb({ kore_public_updates: feed })
  const r = await call(lookup, '/api/lookup?q=asus', live)
  assert.equal(r.status, 200)
  const b = await r.json()
  assert.deepEqual([b.snapshotReady, b.liveReady, b.results.updates.length, b.results.asus.length, b.results.catalog.length], [false, true, 1, 0, 0])
  const none = await (await call(lookup, '/api/lookup?bus=pci&vid=10DE', mockdb({}))).json()
  assert.deepEqual([none.snapshotReady, none.liveReady, none.results.hardwareIds], [false, true, []])
  const nolive = await (await call(lookup, '/api/lookup?brand=ASUS', mockdb({ routes: all.routes }))).json()
  assert.deepEqual([nolive.snapshotReady, nolive.liveReady, nolive.results.routes.length], [true, false, 1])
})

test('lookup: a database error is a generic 500 and a missing binding a 503, never a stack trace', async () => {
  const r = await call(lookup, '/api/lookup?q=asus', mockdb(all, { fail: true }))
  assert.equal(r.status, 500); const t = await r.text(); assert.ok(!/secret|D1_ERROR|stack/i.test(t)); assert.equal(r.headers.get('cache-control'), 'no-store'); SECURITY(r)
  assert.equal((await call(lookup, '/api/lookup?q=asus', null)).status, 503)
})

test('health: connectivity, per-table presence, no leaks', async () => {
  const r = await call(health, '/api/health', mockdb({ kore_feed: [], kore_feed_row: [], kore_public_updates: [], routes: [], hardware_ids: [] }))
  assert.equal(r.status, 200); SECURITY(r); assert.equal(r.headers.get('cache-control'), 'public, max-age=300')
  const b = await r.json()
  assert.equal(b.ok, true); assert.equal(b.d1, true); assert.equal(b.liveReady, true); assert.equal(b.snapshotReady, false)
  assert.equal(b.tables.kore_public_updates, true); assert.equal(b.tables.routes, true); assert.equal(b.tables.asus_publications, false)
  const full = await (await call(health, '/api/health', mockdb(Object.fromEntries([...health.LIVE, ...health.SNAPSHOT].map((n) => [n, []]))))).json()
  assert.deepEqual([full.liveReady, full.snapshotReady], [true, true])
  const db = mockdb(all); await call(health, '/api/health', db)
  assert.ok(db.log.every((l) => /^SELECT /.test(l.sql)))
  const down = await call(health, '/api/health', mockdb(all, { fail: true }))
  assert.equal(down.status, 503); assert.ok(!/secret|D1_ERROR/i.test(await down.text()))
  assert.equal((await call(health, '/api/health', null)).status, 503)
})

test('layout: wrangler.jsonc binds DB to kore-firmware and serves firmware-db as the static output; functions stay outside it', () => {
  const cfg = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '')
  const j = JSON.parse(cfg)
  assert.deepEqual([j.name, j.pages_build_output_dir], ['device-index', 'firmware-db'])
  assert.deepEqual(j.d1_databases, [{ binding: 'DB', database_name: 'kore-firmware', database_id: 'b23c4ebd-1287-4161-80f8-0d5b736b1247' }])
  assert.match(j.compatibility_date, /^\d{4}-\d{2}-\d{2}$/)
  const wf = readFileSync(new URL('../.github/workflows/kore-firmware.yml', import.meta.url), 'utf8')
  assert.match(wf, /cron: '30 4 \* \* \*'/); assert.ok(!/timezone/.test(wf)); assert.match(wf, /python3 sincronizacao\/tools\/sync\.py --publish/)
  assert.match(wf, /wrangler@4\.64\.0/); assert.match(wf, /checkout@v5/); assert.match(wf, /setup-node@v5/)
})
