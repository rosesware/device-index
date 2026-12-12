// sources.json expansion, the publish gate and fail-closed merging. no network: fetch is stubbed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { expand, load } from './lib/sources.mjs'
import { validate, LIMIT } from './validate-db.mjs'

const dbfile = new URL('../firmware-db/firmware-db.json', import.meta.url)
const bytes = readFileSync(dbfile)
const published = JSON.parse(bytes)
// the previous state for the byte-for-byte test: the committed catalog (it follows sources.json by one run) with the one Gigabyte board that has a live release
const db = structuredClone(published)
// the model-level B650 AORUS ELITE AX row is retired: two PCB revisions list different BIOS releases and Windows does not report the revision
db.motherboards = db.motherboards.filter((e) => e.id !== 'gigabyte-b650-aorus-elite-ax-v2' && e.id !== 'gigabyte-b650-aorus-elite-ax')
db.motherboards.push({ id: 'gigabyte-b650-aorus-elite-ax-v2', vendor: 'Gigabyte', model: 'B650 AORUS ELITE AX V2', match: { board: 'B650 AORUS ELITE AX V2' }, actionKind: 'model-page', actionLabel: 'B650 AORUS ELITE AX V2 BIOS', url: 'https://www.gigabyte.com/Motherboard/B650-AORUS-ELITE-AX-V2/support#support-dl-bios', versionCheck: 'live', latestVersion: 'F42e', releaseDate: '2026-10-19', source: 'FirmWatch (tracks the Gigabyte release)' })
const base = JSON.parse(readFileSync(new URL('../sources.json', import.meta.url), 'utf8'))

test('sources.json expands to unique, fully formed targets', () => {
  const { targets, rules } = load(new URL('../sources.json', import.meta.url))
  const all = Object.values(targets).flat()
  assert.equal(new Set([...all.map((t) => t.id), ...rules.map((r) => r.id)]).size, all.length + rules.length)
  for (const t of all) { assert.ok(t.id && t.vendor && t.model && t.match && t.feed, t.id); assert.match(t.action.url, /^https:\/\//, t.id) }
  const b = targets.motherboards.find((t) => t.id === 'msi-pro-b650m-a-wifi')
  assert.deepEqual(b.match, { board: 'PRO B650M-A WIFI', code: '7D77' })
  assert.equal(b.action.url, 'https://www.msi.com/Motherboard/PRO-B650M-A-WIFI/support#bios')
})

test('adding a board is one entry in sources.json', () => {
  const src = structuredClone(base)
  src.motherboards.msi.push({ model: 'MAG B850 TOMAHAWK MAX WIFI', code: '7E62' })
  src.motherboards.asrock.push({ model: 'B650M Pro RS WiFi', url: 'https://www.asrock.com/mb/AMD/B650M%20Pro%20RS%20WiFi/index.asp#BIOS' })
  const { targets } = expand(src)
  assert.ok(targets.motherboards.some((t) => t.id === 'msi-mag-b850-tomahawk-max-wifi' && t.feed === 'msi' && t.match.code === '7E62'))
  assert.ok(targets.motherboards.some((t) => t.id === 'asrock-b650m-pro-rs-wifi' && t.vendor === 'ASRock' && t.feed === 'manual'))
})

test('sources.json typos are refused', () => {
  assert.throws(() => expand({ ...base, audio: {} }), /unknown section/)
  assert.throws(() => expand({ ...base, motherboards: { foxconn: [{ model: 'X' }] } }), /unknown vendor/)
  assert.throws(() => expand({ ...base, motherboards: { msi: [{ model: 'PRO B650M-A WIFI' }, { model: 'PRO B650M-A WIFI' }] } }), /duplicate id/)
  assert.throws(() => expand({ ...base, network: { intel: [{ id: 'x', model: 'X', feed: 'scrape', action: { kind: 'model-page', label: 'x', url: '@geforce' } }] } }), /unknown feed/)
})

test('the committed database passes the kore publish gate', () => {
  assert.deepEqual(validate(bytes, published), [])
  assert.ok(bytes.length < LIMIT)
})

test('the gate rejects fields kore does not know, malformed versions and dates, bad JSON and oversize files', () => {
  const bad = (f) => { const d = structuredClone(db); f(d); return validate(Buffer.from(JSON.stringify(d))) }
  assert.match(bad((d) => { d.motherboards[0].verifiedAt = '2026-12-10' }).join(), /unknown field verifiedAt/)
  assert.match(bad((d) => { d.extra = 1 }).join(), /unknown top-level key/)
  assert.match(bad((d) => { d.graphics.find((e) => e.versionCheck === 'live').latestVersion = '' }).join(), /latestVersion malformed/)
  assert.match(bad((d) => { d.graphics.find((e) => e.versionCheck === 'live').latestVersion = 'HTTP 403?' }).join(), /latestVersion malformed/)
  assert.match(bad((d) => { d.motherboards[0].releaseDate = '2026-13-01' }).join(), /releaseDate malformed/)
  assert.match(bad((d) => { d.generatedAt = '12/10/2026' }).join(), /generatedAt malformed/)
  assert.match(bad((d) => { d.schemaVersion = 4 }).join(), /schemaVersion/)
  assert.match(validate(Buffer.from('{"a":')).join(), /invalid JSON/)
  assert.match(validate(Buffer.alloc(LIMIT, 32)).join(), /cap/)
})

test('the gate refuses an unexpected shrink', () => {
  const d = structuredClone(db)
  const gone = d.graphics.pop()
  assert.match(validate(Buffer.from(JSON.stringify(d)), db, new Set([gone.id])).join(), /disappeared/)
  assert.deepEqual(validate(Buffer.from(JSON.stringify(d)), db, new Set()), [], 'a device removed from sources.json may go')
  const m = structuredClone(db)
  const live = m.graphics.find((e) => e.versionCheck === 'live')
  Object.assign(live, { versionCheck: 'manual', note: 'x' }); delete live.latestVersion; delete live.releaseDate
  assert.match(validate(Buffer.from(JSON.stringify(m)), db).join(), /lost its live version/)
})

test('every feed failing keeps every earlier entry byte for byte and reports failures in status only', async () => {
  globalThis.__zurusfetch = async (u) => (/nvidia\.com\/en-us|amd\.com|msi\.com\/Motherboard|asus\.com|gigabyte|sandisk|samsung|crucial|kingston|sabrent|realtek|intel\.com|elgato|mchose|epomaker|logi|razer|wootility|keychron|atk|pulsar|lamzu/.test(u) && !/api|services|lookup|lista_devices|firmware\.xml/.test(u)
    ? { ok: true, status: 200, json: async () => null, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0), body: null }
    : { ok: false, status: 403, json: async () => null, text: async () => 'Access Denied', arrayBuffer: async () => new ArrayBuffer(0), body: null })
  try {
    const { build } = await import('./update-firmware-db.mjs')
    const { out, status, counts } = await build(db, {})
    for (const cat of ['motherboards', 'graphics']) for (const e of db[cat]) if (e.versionCheck === 'live') { const k = out[cat].find((x) => x.id === e.id); const { match: m1, ...rest } = k; const { match: m0, ...before } = e; assert.deepEqual(rest, before, e.id); assert.equal(m1.board, m0.board, e.id) /* the match carries the board code sources.json names now */ }
    assert.ok(counts.failed > 0)
    assert.equal(status['msi-pro-b650m-a-wifi'].state, 'kept')
    assert.deepEqual(validate(Buffer.from(JSON.stringify({ ...db, ...out })), db), [])
    assert.ok(!JSON.stringify(out).includes('403') || JSON.stringify(db).includes('403'))
  } finally { delete globalThis.__zurusfetch }
})

test('the gate accepts download.gigabyte.com and rejects spoofed, http and port variants', () => {
  const withurl = (u) => { const d = structuredClone(db); const e = d.motherboards.find((x) => x.versionCheck === 'live'); e.directDownloadUrl = u; return validate(Buffer.from(JSON.stringify(d))) }
  assert.deepEqual(withurl('https://download.gigabyte.com/FileList/BIOS/x.zip?v=ab'), [])
  for (const bad of ['http://download.gigabyte.com/x.zip', 'https://download.gigabyte.com.evil.test/x.zip', 'https://download.gigabyte.com@evil.test/x.zip', 'https://download.gigabyte.com:8443/x.zip', 'https://www.gigabyte.com/x.zip']) assert.match(withurl(bad).join(), /directDownloadUrl host not allowed/, bad)
})

test('retiring the model-level Gigabyte row passes the publish gate, while degrading it in place would not', () => {
  const ids = new Set(Object.values(load(new URL('../sources.json', import.meta.url)).targets).flat().map((t) => t.id))
  const base = published.motherboards.find((e) => e.id === 'gigabyte-b650-aorus-elite-ax')
  if (!base) return // already retired from the published catalog
  const next = structuredClone(published); next.motherboards = next.motherboards.filter((e) => e.id !== base.id)
  assert.ok(!ids.has(base.id), 'no longer a target')
  assert.deepEqual(validate(Buffer.from(JSON.stringify(next)), published, ids), [])
  const degraded = structuredClone(published); const row = degraded.motherboards.find((e) => e.id === base.id)
  for (const k of ['latestVersion', 'releaseDate', 'directDownloadUrl']) delete row[k]
  Object.assign(row, { versionCheck: 'manual', source: 'Gigabyte support' })
  assert.match(validate(Buffer.from(JSON.stringify(degraded)), published, new Set()).join(), /lost its live version/)
})

test('a deliberate withdrawal is a tracked entry declared feed manual; a failed collection can never degrade a live row', () => {
  const live = published.motherboards.find((e) => e.versionCheck === 'live')
  const degraded = structuredClone(published); const row = degraded.motherboards.find((e) => e.id === live.id)
  for (const k of ['latestVersion', 'releaseDate', 'directDownloadUrl']) delete row[k]
  Object.assign(row, { versionCheck: 'manual', source: 'Vendor support', note: 'Check the official support page for the latest version' })
  const ids = new Set(Object.values(load(new URL('../sources.json', import.meta.url)).targets).flat().map((t) => t.id))
  const body = Buffer.from(JSON.stringify(degraded))
  // the collector failing, an empty answer or a partial run all arrive here as the same degraded row: refused
  assert.match(validate(body, published, ids).join(), /lost its live version/)
  assert.match(validate(body, published, ids, new Set()).join(), /lost its live version/)
  // only a target the maintainer declared as manual in sources.json may go from live to support-only
  assert.deepEqual(validate(body, published, ids, new Set([live.id])), [])
  // the declaration is per entry: it does not excuse another row
  const other = published.motherboards.find((e) => e.versionCheck === 'live' && e.id !== live.id)
  const both = structuredClone(degraded); const o = both.motherboards.find((e) => e.id === other.id)
  for (const k of ['latestVersion', 'releaseDate', 'directDownloadUrl']) delete o[k]
  Object.assign(o, { versionCheck: 'manual', source: 'Vendor support' })
  assert.match(validate(Buffer.from(JSON.stringify(both)), published, ids, new Set([live.id])).join(), new RegExp(`${other.id} lost its live version`))
})

test('withdrawnids lists exactly the targets declared feed manual', async () => {
  const { withdrawn } = await import('./validate-db.mjs')
  const src = structuredClone(base); src.motherboards.msi[0] = { ...src.motherboards.msi[0], feed: 'manual' }
  const t = expand(src).targets
  const id = Object.values(t).flat().find((x) => x.feed === 'manual' && x.vendor === 'MSI')?.id
  assert.ok(id)
  assert.ok(withdrawn(t).has(id))
  assert.ok(!withdrawn(load(new URL('../sources.json', import.meta.url)).targets).has('msi-pro-b650m-a-wifi'))
})
