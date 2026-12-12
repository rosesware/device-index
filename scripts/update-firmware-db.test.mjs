// firmware-db schema, resolver and updater tests: the committed database validates, every live version is strict, every
// destination is a typed https link, the 4-tier resolver picks the most specific one, a vendor outage keeps last-known-good
// entries, and nothing in the pipeline touches Windows Update. no network: the updater's fetch is replaced by a stub that
// fails like an unreachable vendor.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { validatedb, entryfor, applymanifest } = require('./lib/firmware-manifest.cjs')
const { newer } = require('./lib/firmware-check.cjs')
const dburl = new URL('../firmware-db/firmware-db.json', import.meta.url)
const db = JSON.parse(readFileSync(dburl, 'utf8'))
const cats = ['motherboards', 'storage', 'graphics', 'network', 'chipsets', 'lighting', 'peripherals']
const all = cats.flatMap((k) => db[k])
const kinds = ['web-hub', 'model-page', 'brand-tool', 'brand-support']
// no real waiting between retries in tests
const upd = await import('./update-firmware-db.mjs')
// the previous state for the Gigabyte tests: the committed catalog (generated, it follows sources.json by one run) with the one Gigabyte board that has a live release,
// as the collection run of 2026-12-11 produced it. the model-level B650 AORUS ELITE AX row is retired: two PCB revisions list different BIOS releases
const GBID = 'gigabyte-b650-aorus-elite-ax-v2'
const GBDL = 'https://download.gigabyte.com/FileList/BIOS/mb_bios_b650-a-elite-ax-v2_8arpl233_f42.zip?v=ab'
const prior = (() => { const c = structuredClone(db); c.motherboards = c.motherboards.filter((e) => e.id !== GBID && e.id !== 'gigabyte-b650-aorus-elite-ax'); c.motherboards.push({ id: GBID, vendor: 'Gigabyte', model: 'B650 AORUS ELITE AX V2', match: { board: 'B650 AORUS ELITE AX V2' }, actionKind: 'model-page', actionLabel: 'B650 AORUS ELITE AX V2 BIOS', url: 'https://www.gigabyte.com/Motherboard/B650-AORUS-ELITE-AX-V2/support#support-dl-bios', versionCheck: 'live', latestVersion: 'F42', releaseDate: '2026-10-19', directDownloadUrl: GBDL, source: 'FirmWatch (tracks the Gigabyte release)' }); return c })()
upd.tuning.delay = 0
for (const h of Object.keys(upd.spacing)) upd.spacing[h] = 0 // the polite per-host spacing would only slow the stubs

test('the committed database is schemaVersion 3 and every entry and brand rule survives validation', () => {
  assert.equal(db.schemaVersion, 3)
  const v = validatedb(db)
  assert.ok(v)
  assert.equal(v.entries.length, all.length)
  assert.equal(v.rules.length, db.brandRules.length)
  assert.match(db.generatedAt, /^\d{4}-\d{2}-\d{2}$/)
})

test('every entry and rule has a typed https destination; live entries carry a strict version, manual ones none', () => {
  for (const e of [...all, ...db.brandRules]) {
    assert.ok(kinds.includes(e.actionKind), e.id)
    assert.ok(e.actionLabel && e.actionLabel.length <= 80, e.id)
    assert.match(e.url, /^https:\/\//, e.id)
    assert.equal(e.supportUrl, undefined, e.id)
    assert.equal(e.downloadUrl, undefined, e.id)
  }
  for (const e of all) {
    if (e.versionCheck === 'live') { assert.match(e.latestVersion, /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/, e.id); assert.ok(e.source, e.id) }
    else { assert.equal(e.latestVersion, undefined, e.id); assert.equal(e.directDownloadUrl, undefined, e.id) }
    if (e.directDownloadUrl) assert.match(e.directDownloadUrl, /^https:\/\/(download\.msi\.com|download\.gigabyte\.com|dlcdnets\.asus\.com|fwupd\.org|cdn\.fwupd\.org)\//, e.id)
  }
  assert.equal(new Set(all.map((e) => e.id)).size, all.length)
})

test('the published files carry no product or repository branding', () => {
  for (const f of ['firmware-db.json', 'firmware-db.schema.json', '_headers', 'robots.txt']) {
    const s = readFileSync(new URL(`../firmware-db/${f}`, import.meta.url), 'utf8')
    assert.ok(!/zurus|rosesware|github/i.test(s), f)
  }
})

test('matching: board by name, drive by model at a word boundary, USB by VID:PID, adapters by whole words', () => {
  const v = validatedb(db)
  assert.equal(entryfor(v, { target: 'board', name: 'PRO B650M-A WIFI' })?.id, 'msi-pro-b650m-a-wifi')
  assert.equal(entryfor(v, { target: 'storage', key: 'WD_BLACK SN850X 2000GB' })?.id, 'wd-black-sn850x')
  assert.equal(entryfor(v, { target: 'storage', key: 'WD_BLACK SN850 1TB' })?.id, 'wd-black-sn850')
  assert.equal(entryfor(v, { target: 'storage', key: 'CT2000T700SSD3' })?.id, 'crucial-t700')
  assert.equal(entryfor(v, { target: 'peripheral', vid: '0FD9', pid: '0070', name: 'Elgato Wave:3' })?.id, 'elgato-wave-3')
  assert.equal(entryfor(v, { target: 'gpu', name: 'AMD Radeon RX 7800 XT' })?.id, 'amd-radeon-rx-7800-xt')
  assert.equal(entryfor(v, { target: 'gpu', name: 'AMD Radeon RX 7900 XTX' })?.id, 'amd-radeon-rx-7900-xtx', 'XT never shadows XTX')
  assert.equal(entryfor(v, { target: 'network', name: 'Realtek Gaming 2.5GbE Family Controller' })?.id, 'realtek-2-5gbe')
  assert.equal(entryfor(v, { target: 'peripheral', vid: '1462', pid: '7D77', name: 'MYSTIC LIGHT' })?.id, 'msi-mystic-light')
})

test('resolver tiers: VID:PID entry, model entry, brand rule, onboard radio, then the vendor page', () => {
  const v = validatedb(db)
  const m = (o) => ({ status: 'manual', url: null, source: null, ...o })
  const [b, mouse, x9, kb, gpu, nic, light, bt, wooting, nv, other] = applymanifest([
    { target: 'board', key: 'board', type: 'BIOS', name: 'PRO B650M-A WIFI', installed: '1.T3', latest: '1.T3', status: 'current', source: 'MSI support', url: 'https://www.msi.com/support/download' },
    m({ target: 'peripheral', vid: '5253', pid: '1020', name: 'MCHOSE A7 Ultra' }),
    m({ target: 'peripheral', vid: '3837', pid: '6045', name: 'MCHOSE X9' }),
    m({ target: 'peripheral', vid: '05AC', pid: '024F', name: 'Galaxy70' }),
    m({ target: 'gpu', key: 'g', name: 'AMD Radeon RX 7800 XT', linkOnly: true }),
    m({ target: 'network', key: 'n', name: 'Realtek Gaming 2.5GbE Family Controller', linkOnly: true }),
    m({ target: 'peripheral', vid: '1462', pid: '7D77', name: 'MYSTIC LIGHT' }),
    m({ target: 'peripheral', vid: '0E8D', pid: '0616', name: 'MediaTek Bluetooth radio' }),
    m({ target: 'peripheral', vid: '31E3', pid: '1312', name: 'Wooting 60HE+' }),
    m({ target: 'gpu', key: 'g2', name: 'NVIDIA GeForce RTX 3060', linkOnly: true }),
    m({ target: 'peripheral', vid: '2516', pid: '0051', name: 'AMD SR4 lamplight Control', url: 'https://www.amd.com/en/support/download/drivers.html', source: 'AMD support' }),
  ], v, newer)
  assert.deepEqual([b.action.kind, b.action.url], ['model-page', 'https://www.msi.com/Motherboard/PRO-B650M-A-WIFI/support#bios'])
  assert.equal(b.source, 'MSI support', 'a live result keeps its own source')
  assert.deepEqual([mouse.action.kind, mouse.action.label, mouse.source], ['web-hub', 'MCHOSE Web Hub', 'MCHOSE Web Hub'])
  assert.equal(x9.action.kind, 'web-hub')
  assert.equal(kb.action.label, 'Epomaker Galaxy70 downloads')
  assert.match(gpu.action.url, /amd-radeon-rx-7800-xt\.html$/)
  assert.equal(nic.action.label, 'Realtek 2.5GbE drivers')
  assert.equal(light.action.label, 'MSI Mystic Light')
  assert.deepEqual([bt.action.kind, bt.action.url], ['model-page', 'https://www.msi.com/Motherboard/PRO-B650M-A-WIFI/support#driver'])
  assert.deepEqual([wooting.action.kind, wooting.action.url], ['web-hub', 'https://wootility.io/'])
  assert.equal(nv.action.label, 'NVIDIA GeForce drivers')
  assert.equal(other.action.kind, 'brand-support')
})

test('a direct download is attached only to a real update from a vendor download host', () => {
  const v = validatedb(db)
  const base = { target: 'board', key: 'board', type: 'BIOS', name: 'PRO B650M-A WIFI', installed: '1.S0', latest: '1.T3', source: 'MSI support' }
  const [up] = applymanifest([{ ...base, status: 'update', url: 'https://download.msi.com/bos_exe/mb/7D77v1T3.zip' }], v, newer)
  assert.deepEqual([up.action.kind, up.action.url, up.action.page], ['direct-download', 'https://download.msi.com/bos_exe/mb/7D77v1T3.zip', 'https://www.msi.com/Motherboard/PRO-B650M-A-WIFI/support#bios'])
  const [cur] = applymanifest([{ ...base, installed: '1.T3', status: 'current', url: 'https://download.msi.com/bos_exe/mb/7D77v1T3.zip' }], v, newer)
  assert.equal(cur.action.kind, 'model-page')
  const [odd] = applymanifest([{ ...base, latest: '1.U0', status: 'update', url: 'https://example.com/bios.zip' }], v, newer)
  assert.equal(odd.action.kind, 'model-page', 'never a download from an unknown host')
})

test('a manual database entry only supplies the official page; it never invents an update', () => {
  const v = validatedb(db)
  const [c] = applymanifest([{ target: 'peripheral', vid: '5253', pid: '1020', name: 'MCHOSE A7 Ultra', installed: '14.18', status: 'manual', url: null, source: null }], v, newer)
  assert.equal(c.status, 'manual'); assert.match(c.url, /^https:\/\//)
})

test('a schemaVersion 2 document is still read', () => {
  const v = validatedb({ schemaVersion: 2, generatedAt: '2026-01-01', motherboards: [{ id: 'x', vendor: 'MSI', model: 'X', match: { board: 'X' }, supportUrl: 'https://www.msi.com/', versionCheck: 'manual', source: 'MSI support' }], storage: [], peripherals: [] })
  assert.equal(v.entries[0].action.kind, 'brand-support')
})

test('a vendor outage keeps the last-known-good entries and rules and still validates', async () => {
  globalThis.__zurusfetch = async () => ({ ok: false, status: 503, json: async () => null, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) })
  const { build } = await import('./update-firmware-db.mjs')
  const { out } = await build(prior)
  for (const cat of cats) {
    for (const e of prior[cat].filter((x) => x.versionCheck === 'live')) {
      const kept = out[cat].find((x) => x.id === e.id)
      assert.equal(kept?.latestVersion, e.latestVersion, e.id)
    }
  }
  assert.equal(out.brandRules.length, prior.brandRules.length, 'rules survive an outage')
  assert.ok(validatedb({ schemaVersion: 3, generatedAt: '2026-01-01', ...out }))
})

test('no Windows Update anywhere in the firmware database pipeline', () => {
  for (const f of ['./update-firmware-db.mjs', './lib/firmware-manifest.cjs']) {
    const s = readFileSync(new URL(f, import.meta.url), 'utf8')
    assert.ok(!/Microsoft\.Update|windowsupdate|wuapi|UpdateSession|catalog\.update\.microsoft/i.test(s), f)
  }
})

test('GPU feeds: AMD page and NVIDIA lookup parse only their exact official shapes', async () => {
  const { amdversion, nvids, nvversion } = await import('./update-firmware-db.mjs')
  const page = '<div>AMD Software: Adrenalin Edition</div><span>Revision Number</span> <b>Adrenalin 26.11.2 WHQL (Recommended)</b> File Size 887 MB Release Date 2026-11-18'
  assert.deepEqual(amdversion(page), { version: '26.11.2', date: '2026-11-18' })
  assert.equal(amdversion('Adrenalin 26.11.2 Optional'), null)
  const xml = '<LookupValue ParentID="131">\n<Name>NVIDIA GeForce RTX 5080</Name>\n<Value>1065</Value>\n</LookupValue>'
  assert.deepEqual(nvids(xml, 'NVIDIA GeForce RTX 5080'), { psid: '131', pfid: '1065' })
  assert.equal(nvids(xml, 'NVIDIA GeForce RTX 5070'), null)
  assert.equal(nvversion({ Success: '1', IDS: [{ downloadInfo: { Version: '621.47', IsWHQL: '1', IsBeta: '0', ReleaseDateTime: 'Tue Dec 01, 2026' } }] }).version, '621.47')
  assert.equal(nvversion({ Success: '1', IDS: [{ downloadInfo: { Version: '621.47', IsWHQL: '0', IsBeta: '0' } }] }), null, 'never a non-WHQL driver')
})

test('GPU drivers: installed versions normalize and compare; a Ti card never takes the non-Ti entry', () => {
  const v = validatedb(db)
  const { gpudriver } = require('./lib/firmware-check.cjs')
  assert.equal(gpudriver('AMD Radeon RX 7800 XT', 'Adrenalin 26.11.2', '32.0.32029.2010'), '26.11.2')
  assert.equal(gpudriver('NVIDIA GeForce RTX 4070', null, '32.0.15.7247'), '572.47')
  const amd = db.graphics.find((e) => e.id === 'amd-radeon-rx-7800-xt')
  const [cur] = applymanifest([{ target: 'gpu', key: 'g', name: 'AMD Radeon RX 7800 XT', installed: amd.latestVersion, status: 'manual', linkOnly: true, url: null, source: null }], v, newer)
  assert.equal(cur.status, 'current')
  const [old] = applymanifest([{ target: 'gpu', key: 'g', name: 'NVIDIA GeForce RTX 4070', installed: '572.47', status: 'manual', linkOnly: true, url: null, source: null }], v, newer)
  assert.equal(old.status, 'update'); assert.equal(old.action.kind, 'model-page', 'no direct download for a driver page')
  assert.equal(entryfor(v, { target: 'gpu', name: 'NVIDIA GeForce RTX 5070 Ti' })?.id, 'nvidia-geforce-rtx-5070-ti')
  assert.equal(entryfor(v, { target: 'gpu', name: 'NVIDIA GeForce RTX 5070' })?.id, 'nvidia-geforce-rtx-5070')
})

test('--check-links classifies ok, challenged and dead links', async () => {
  const { linkstatus } = await import('./update-firmware-db.mjs')
  const prev = globalThis.__zurusfetch
  try {
    globalThis.__zurusfetch = async (u) => ({ ok: /ok\.test/.test(u), status: /ok\.test/.test(u) ? 200 : /msi/.test(u) ? 403 : 404, body: null })
    assert.equal((await linkstatus('https://ok.test/')).state, 'ok')
    assert.equal((await linkstatus('https://www.msi.com/x')).state, 'challenged')
    assert.equal((await linkstatus('https://gone.test/')).state, 'dead')
    assert.equal((await linkstatus('not a url')).state, 'dead')
  } finally { globalThis.__zurusfetch = prev }
})

// --- fallback cascade: a vendor wall (403) or a timeout on the primary feed falls through to the next source, then to the kept entry
const page = (name, version, date, dl = 'https://download.gigabyte.com/FileList/BIOS/x.zip') => '<html><script type="application/ld+json">' + JSON.stringify({ '@context': 'https://schema.org', '@type': 'SoftwareApplication', name: name + ' Firmware ' + version, softwareVersion: version, datePublished: date, about: { '@type': 'Thing', name }, downloadUrl: dl }) + '</script></html>'
const reply = (status, body = '') => ({ ok: status >= 200 && status < 300, status, text: async () => body, json: async () => JSON.parse(body || 'null'), arrayBuffer: async () => new ArrayBuffer(0), body: null })
async function withfetch(fn, run) {
  const prev = globalThis.__zurusfetch
  const calls = []
  upd.resetrun()
  globalThis.__zurusfetch = async (u, o) => { calls.push(String(u)); return fn(String(u), o) }
  try { return await run(calls) } finally { globalThis.__zurusfetch = prev }
}
const msiboard = { id: 'msi-x', vendor: 'MSI', model: 'PRO B650M-A WIFI', match: { board: 'PRO B650M-A WIFI', code: '7D77' }, feed: 'msi', fallbacks: ['firmwatch'], firmwatch: 'msi-pro-b650m-a-wifi', slug: 'PRO-B650M-A-WIFI' }
const gigaboard = { id: 'gigabyte-x', vendor: 'Gigabyte', model: 'B650 AORUS ELITE AX', match: { board: 'B650 AORUS ELITE AX' }, feed: 'firmwatch', firmwatch: 'gigabyte-b650-aorus-elite-ax' }

test('firmwatch pages are accepted only for the same board, with a strict version and date', () => {
  const { firmwatchrelease } = upd
  assert.deepEqual(firmwatchrelease(page('MSI PRO B650M-A WiFi', '7D77v1T3', '2026-09-11'), msiboard), { version: '1.T3', date: '2026-09-11' }, 'MSI vendor format is normalised')
  assert.deepEqual(firmwatchrelease(page('Gigabyte B650 AORUS Elite AX', 'F42', '2026-10-19'), gigaboard), { version: 'F42', date: '2026-10-19', download: 'https://download.gigabyte.com/FileList/BIOS/x.zip' }, 'the official Gigabyte archive link is carried')
  assert.equal(firmwatchrelease(page('Gigabyte B650 AORUS Elite AX Ice', 'F42', '2026-10-19'), gigaboard), null, 'a sibling board is never taken')
  assert.equal(firmwatchrelease(page('MSI PRO B650M-A WiFi', '7E51v1T3', '2026-09-11'), msiboard), null, 'the MSI board code must match')
  assert.equal(firmwatchrelease(page('Gigabyte B650 AORUS Elite AX', 'F42', '10/19/2026'), gigaboard), null)
  assert.equal(firmwatchrelease(page('Gigabyte B650 AORUS Elite AX', 'F 42 e', '2026-10-19'), gigaboard), null)
  assert.equal(firmwatchrelease('<html>no data</html>', gigaboard), null)
})

test('cascade: a 403 on the MSI primary falls through to FirmWatch and records which source answered', async () => {
  await withfetch((u) => (u.includes('msi.com') ? reply(403, 'Access Denied') : reply(200, page('MSI PRO B650M-A WiFi', '7D77v1T3', '2026-09-11'))), async (calls) => {
    const r = await upd.cascade(msiboard, null)
    assert.equal(r.used, 'firmwatch')
    assert.deepEqual([r.latestVersion, r.releaseDate], ['1.T3', '2026-09-11'])
    assert.deepEqual(r.attempts.map((a) => a.feed), ['msi', 'firmwatch'])
    assert.match(r.attempts[0].outcome, /403/)
    assert.equal(r.download, undefined, 'no download link is taken from the tracker')
    assert.equal(calls.filter((u) => u.includes('msi.com')).length, 1, 'a 403 is an answer and is not retried')
  })
})

test('cascade: a timeout is retried a bounded number of times, then the fallback answers', async () => {
  const boardwithwall = { ...gigaboard, feed: 'msi', fallbacks: ['firmwatch'], vendor: 'Gigabyte' }
  await withfetch((u) => { if (u.includes('msi.com')) throw Object.assign(new Error('aborted'), { name: 'AbortError' }); return reply(200, page('Gigabyte B650 AORUS Elite AX', 'F42', '2026-10-19')) }, async (calls) => {
    const r = await upd.cascade(boardwithwall, null)
    assert.equal(r.used, 'firmwatch')
    assert.equal(calls.filter((u) => u.includes('msi.com')).length, 1 + upd.tuning.retries, 'initial try plus the bounded retries')
  })
})

test('retry: a 5xx is retried and can succeed; a 404 is not retried', async () => {
  let n = 0
  await withfetch(() => (++n < 3 ? reply(503) : reply(200, page('Gigabyte B650 AORUS Elite AX', 'F42', '2026-10-19'))), async () => {
    const r = await upd.cascade(gigaboard, null)
    assert.equal(r.latestVersion, 'F42'); assert.equal(n, 3)
  })
  n = 0
  await withfetch(() => { n++; return reply(404) }, async () => {
    const r = await upd.cascade(gigaboard, null)
    assert.ok(r.error); assert.equal(n, 1)
  })
})

test('cascade: when every source fails the previous valid entry is kept unchanged', async () => {
  const old = db.motherboards.find((e) => e.id === 'msi-pro-b650m-a-wifi')
  await withfetch(() => reply(403, 'Access Denied'), async () => {
    const r = await upd.cascade(msiboard, old)
    assert.ok(r.error && !r.latestVersion)
    assert.match(r.error, /msi: .*403/); assert.match(r.error, /firmwatch: FirmWatch unreachable \(403\)/)
    const { out } = await upd.build(prior)
    assert.deepEqual(out.motherboards.find((e) => e.id === 'msi-pro-b650m-a-wifi'), old)
    assert.deepEqual(out.motherboards.find((e) => e.id === GBID), prior.motherboards.find((e) => e.id === GBID))
    assert.ok(validatedb({ schemaVersion: 3, generatedAt: '2026-01-01', ...out }))
  })
})

test('cascade: a lagging fallback never replaces a newer release already published', async () => {
  const old = { ...db.motherboards.find((e) => e.id === 'msi-pro-b650m-a-wifi'), releaseDate: '2026-12-07', latestVersion: '1.T4' }
  await withfetch((u) => (u.includes('msi.com') ? reply(403) : reply(200, page('MSI PRO B650M-A WiFi', '7D77v1T3', '2026-09-11'))), async () => {
    const r = await upd.cascade(msiboard, old)
    assert.ok(r.error && /older than the kept entry/.test(r.error))
  })
})

test('a direct download is emitted only from the official hosts kore accepts, never a mirror or http', () => {
  const { downloadhosts } = upd
  assert.ok(downloadhosts.test('https://download.msi.com/bos_exe/mb/7D77v1T3.zip'))
  assert.ok(downloadhosts.test('https://dlcdnets.asus.com/pub/ASUS/mb/BIOS/x.zip'))
  assert.ok(downloadhosts.test('https://download.gigabyte.com/FileList/BIOS/mb_bios_b650-aorus-elite-ax_8arpl105_f42.zip?v=71f0'))
  for (const bad of ['https://download.gigabyte.com.evil.test/x.zip', 'https://download.gigabyte.com@evil.test/x.zip', 'https://download.gigabyte.com:8443/x.zip', 'http://download.gigabyte.com/x.zip', 'https://gigabyte.com/x.zip', 'https://download.msi.com.evil.test/x.zip', 'https://mirror.example.com/download.msi.com/x.zip', 'http://download.msi.com/x.zip', 'https://firmwatch.io/x.zip']) assert.ok(!downloadhosts.test(bad), bad)
})

test('build: a FirmWatch release whose download is on a non-official host is not taken, so the verified version is kept and no mirror link is emitted', async () => {
  await withfetch((u) => (u.includes('firmwatch.io') ? reply(200, page('Gigabyte B650 AORUS Elite AX V2', 'F42', '2026-10-19', 'https://mirror.example.com/bios.zip')) : reply(200, 'ok')), async () => {
    const fresh = structuredClone(prior); for (const x of fresh.motherboards) if (x.id === GBID) delete x.directDownloadUrl
    const { out } = await upd.build(fresh)
    const e = out.motherboards.find((x) => x.id === GBID)
    assert.deepEqual([e.versionCheck, e.latestVersion, e.releaseDate], ['live', 'F42', '2026-10-19'])
    assert.equal(e.directDownloadUrl, undefined)
    assert.match(e.source, /FirmWatch/)
    assert.ok(validatedb({ schemaVersion: 3, generatedAt: '2026-01-01', ...out }))
    for (const k of Object.keys(e)) assert.ok(['id', 'vendor', 'model', 'match', 'actionKind', 'actionLabel', 'url', 'versionCheck', 'latestVersion', 'releaseDate', 'directDownloadUrl', 'source', 'note'].includes(k), k)
  })
})

test('sources.json: msi boards fall back to FirmWatch, gigabyte boards read it, a bad fallback is refused', async () => {
  const { expand } = await import('./lib/sources.mjs')
  const src = JSON.parse(readFileSync(new URL('../sources.json', import.meta.url), 'utf8'))
  const t = expand(src).targets.motherboards
  const m = t.find((x) => x.id === 'msi-pro-b650m-a-wifi'), g = t.find((x) => x.id === GBID)
  assert.deepEqual([m.feed, m.fallbacks, m.firmwatch, m.flashmyboard], ['msi', ['firmwatch', 'flashmyboard'], 'msi-pro-b650m-a-wifi', 'MSI_PRO_B650M-A_WIFI'])
  assert.deepEqual([g.feed, g.firmwatch, g.archive], ['firmwatch', GBID, '8arpl233'])
  const bad = { ...src, motherboards: { msi: [{ model: 'X', fallbacks: ['nope'] }] } }
  assert.throws(() => expand(bad), /unknown fallback/)
})

test('gigabyte download links: only https on the exact official host, from a Gigabyte board', () => {
  const { gigabytelink, firmwatchrelease } = upd
  assert.equal(gigabytelink('https://download.gigabyte.com/FileList/BIOS/x.zip?v=ab'), 'https://download.gigabyte.com/FileList/BIOS/x.zip?v=ab')
  for (const bad of ['http://download.gigabyte.com/x.zip', 'https://download.gigabyte.com.evil.test/x.zip', 'https://download.gigabyte.com@evil.test/x.zip', 'https://u:p@download.gigabyte.com/x.zip', 'https://download.gigabyte.com:444/x.zip', 'https://www.gigabyte.com/x.zip', 'https://download.gigabyte.com', 'ftp://download.gigabyte.com/x.zip', '', null, undefined, 'not a url']) assert.equal(gigabytelink(bad), null, String(bad))
  assert.equal(firmwatchrelease(page('Gigabyte B650 AORUS Elite AX', 'F42', '2026-10-19', 'http://download.gigabyte.com/x.zip'), gigaboard).download, undefined, 'http is dropped')
  assert.equal(firmwatchrelease(page('MSI PRO B650M-A WiFi', '7D77v1T3', '2026-09-11', 'https://download.gigabyte.com/x.zip'), msiboard).download, undefined, 'an MSI board never takes a download from FirmWatch')
})

test('build: an official Gigabyte archive link from FirmWatch is emitted as directDownloadUrl', async () => {
  const dl = 'https://download.gigabyte.com/FileList/BIOS/mb_bios_b650-a-elite-ax-v2_8arpl233_f43.zip?v=71f0'
  await withfetch((u) => (u.includes('firmwatch.io') ? reply(200, page('Gigabyte B650 AORUS Elite AX V2', 'F43', '2026-12-20', dl)) : reply(200, 'ok')), async () => {
    const { out } = await upd.build(prior)
    const e = out.motherboards.find((x) => x.id === GBID)
    assert.deepEqual([e.latestVersion, e.directDownloadUrl], ['F43', dl])
    assert.ok(validatedb({ schemaVersion: 3, generatedAt: '2026-01-01', ...out }))
  })
})

test('msi revisions: three-character values (7E51v1A93) normalise and order without string-sort bugs', () => {
  const { msiversion, msinewer } = require('./lib/firmware-check.cjs')
  assert.equal(msiversion('7E51v1A93'), '1.A93')
  assert.equal(msiversion('1.a90'), '1.A90')
  assert.equal(msiversion('7D77v1T3'), '1.T3')
  assert.equal(msiversion('1.T3'), '1.T3')
  for (const bad of ['7E51v1A9333', '1.A', '7E5v1A93', '1.A9_', '', null]) assert.equal(msiversion(bad), null, String(bad))
  assert.ok(msinewer('1.A93', '1.A90'))
  assert.ok(!msinewer('1.A90', '1.A93'))
  assert.ok(!msinewer('1.A93', '1.A93'))
  assert.ok(msinewer('2.A00', '1.A93'))
  assert.ok(msinewer('7E51v1A93', '7E51v1A90'))
  assert.ok(msinewer('1.T3', '1.R3') && msinewer('1.R3', '1.L3') && !msinewer('1.L3', '1.T3'))
  assert.ok(msinewer('1.B10', '1.A99'), 'letter first, then digits')
  assert.ok(!msinewer('1.A93', '1.T3') && !msinewer('1.T3', '1.A93'), 'different lengths are not comparable: fail closed')
})

test('firmwatch: MAG X870 TOMAHAWK WIFI 7E51v1A93 resolves', () => {
  const t = { id: 'msi-mag-x870-tomahawk-wifi', vendor: 'MSI', model: 'MAG X870 TOMAHAWK WIFI', match: { board: 'MAG X870 TOMAHAWK WIFI' }, feed: 'msi', fallbacks: ['firmwatch'] }
  assert.deepEqual(upd.firmwatchrelease(page('MSI MAG X870 Tomahawk WiFi', '7E51v1A93', '2026-09-03', 'https://www.msi.com/Motherboard/MAG-X870-TOMAHAWK-WIFI/support'), t), { version: '1.A93', date: '2026-09-03' })
})

test('status keeps the last successful observation through a failed attempt and records an unchanged success', async () => {
  const { build, lastobserved } = await import('./update-firmware-db.mjs')
  const id = db.motherboards.find((e) => e.versionCheck === 'live').id
  const seen = { version: db.motherboards.find((e) => e.id === id).latestVersion, releaseDate: '2026-09-11', via: 'firmwatch', official: false }
  const before = { entries: { [id]: { verifiedAt: '2026-12-05T04:00:00Z', ...seen } } }
  // a total outage: nothing answers, the earlier entry is kept and the earlier observation and date are untouched
  globalThis.__zurusfetch = async () => ({ ok: false, status: 503, json: async () => null, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) })
  const { status } = await build(db, before)
  assert.equal(status[id].verifiedAt, '2026-12-05T04:00:00Z')
  assert.deepEqual({ version: status[id].version, releaseDate: status[id].releaseDate, via: status[id].via, official: status[id].official }, seen)
  assert.match(status[id].state, /^(kept|failed)$/)
  assert.deepEqual(lastobserved(undefined), {})
  assert.deepEqual(lastobserved({ via: 'msi' }), {}, 'an entry without a recorded version carries nothing')
  assert.equal(lastobserved({ version: '1.T3', via: 'msi' }).official, false, 'official must be recorded as true, never assumed')
})

// FlashMyBoard: captured structured data of the real pages (2026-12-10), then the cascade with a lagging FirmWatch
const fmb = (name) => readFileSync(new URL(`./fixtures/${name}.html`, import.meta.url), 'utf8')
const msiboard2 = { ...msiboard, fallbacks: ['firmwatch', 'flashmyboard'], flashmyboard: 'MSI_PRO_B650M-A_WIFI' }

test('flashmyboard pages are accepted only for the exact MSI board and code, with a strict version and date', () => {
  const { flashmyboardrelease } = upd
  assert.deepEqual(flashmyboardrelease(fmb('flashmyboard-msi-pro-b650m-a-wifi'), msiboard2), { version: '1.T4', date: '2026-12-07' })
  assert.equal(flashmyboardrelease(fmb('flashmyboard-msi-pro-b650m-a'), msiboard2), null, 'the sibling PRO B650M-A is another board name')
  assert.equal(flashmyboardrelease(fmb('flashmyboard-msi-pro-b650m-a-wifi'), { ...msiboard2, match: { board: 'PRO B650M-A WIFI' } }), null, 'no MSI code, no match')
  assert.equal(flashmyboardrelease(fmb('flashmyboard-msi-pro-b650m-a-wifi'), { ...msiboard2, match: { board: 'x', code: '7E51' } }), null, 'the code must match')
  assert.equal(flashmyboardrelease(fmb('flashmyboard-msi-pro-b650m-a-wifi'), { ...msiboard2, vendor: 'Gigabyte' }), null, 'MSI boards only')
  assert.equal(flashmyboardrelease(fmb('flashmyboard-msi-pro-b650m-a-wifi').replace('2026-12-07', '12/07/2026'), msiboard2), null)
  assert.equal(flashmyboardrelease('<html>no data</html>', msiboard2), null)
})

test('cascade: the newest valid tracker answer wins for an MSI board, and a tracker is never official', async () => {
  const site = (fw) => (u) => (u.includes('msi.com') ? reply(403, 'Access Denied') : u.includes('flashmyboard.com') ? reply(200, fmb('flashmyboard-msi-pro-b650m-a-wifi')) : reply(200, fw))
  // FirmWatch lags at 1.T3: FlashMyBoard's 1.T4 is discovered from the page, nothing is hardcoded
  await withfetch(site(page('MSI PRO B650M-A WiFi', '7D77v1T3', '2026-09-11')), async (calls) => {
    const r = await upd.cascade(msiboard2, null)
    assert.equal(r.used, 'flashmyboard')
    assert.deepEqual([r.latestVersion, r.releaseDate], ['1.T4', '2026-12-07'])
    assert.deepEqual(r.attempts.map((a) => a.feed), ['msi', 'firmwatch', 'flashmyboard'])
    assert.equal(r.download, undefined)
    assert.equal(upd.SECONDARY.has(r.used), true)
    assert.equal(calls.filter((u) => u.includes('flashmyboard.com/mb/')).length, 1)
    assert.ok(calls.some((u) => u === 'https://flashmyboard.com/mb/MSI_PRO_B650M-A_WIFI'))
  })
  // FirmWatch ahead or equal keeps FirmWatch; an unreachable or unparseable FlashMyBoard changes nothing
  await withfetch(site(page('MSI PRO B650M-A WiFi', '7D77v1T5', '2026-12-09')), async () => assert.equal((await upd.cascade(msiboard2, null)).latestVersion, '1.T5'))
  await withfetch(site(page('MSI PRO B650M-A WiFi', '7D77v1T4', '2026-12-07')), async () => assert.equal((await upd.cascade(msiboard2, null)).used, 'firmwatch'))
  await withfetch((u) => (u.includes('msi.com') ? reply(403) : u.includes('flashmyboard.com') ? reply(503) : reply(200, page('MSI PRO B650M-A WiFi', '7D77v1T3', '2026-09-11'))), async () => {
    const r = await upd.cascade(msiboard2, null)
    assert.deepEqual([r.used, r.latestVersion], ['firmwatch', '1.T3'])
    assert.match(r.attempts[2].outcome, /FlashMyBoard unreachable \(503\)/)
  })
  // a tracker older than the entry already published never turns it back
  await withfetch(site(page('MSI PRO B650M-A WiFi', '7D77v1T3', '2026-09-11')), async () => {
    const r = await upd.cascade(msiboard2, { versionCheck: 'live', releaseDate: '2026-12-08', latestVersion: '1.T5' })
    assert.ok(r.error, 'both trackers are older than the kept entry')
  })
})

// one run, mixed outcomes: a board that answers is a successful check even when its version did not change; a board that fails keeps its
// last known version and its last successful time, and is never recorded as checked
test('build: in one run a failed board keeps its last observation while its neighbours record fresh successful checks', async () => {
  const { build } = await import('./update-firmware-db.mjs')
  const upd2 = await import('./update-firmware-db.mjs')
  const prevdelay = upd2.tuning.delay; upd2.tuning.delay = 0
  const ok = db.motherboards.find((e) => e.id === 'msi-mag-b650-tomahawk-wifi')
  const bad = db.motherboards.find((e) => e.id === 'msi-mpg-b650-carbon-wifi')
  const before = { entries: {
    [ok.id]: { verifiedAt: '2026-12-01T04:00:00Z', version: ok.latestVersion, releaseDate: ok.releaseDate, via: 'firmwatch', official: false },
    [bad.id]: { verifiedAt: '2026-12-01T04:00:00Z', version: bad.latestVersion, releaseDate: bad.releaseDate, via: 'firmwatch', official: false },
  } }
  try {
    await withfetch((u) => {
      if (u.includes('firmwatch.io/motherboards/msi/msi-mag-b650-tomahawk-wifi')) return reply(200, page('MSI MAG B650 TOMAHAWK WIFI', `7D75v${ok.latestVersion.replace('.', '')}`, ok.releaseDate) /* the published version, whatever the daily run last stored */)
      if (u.includes('www.msi.com/api') || /msi\.com\/Motherboard/.test(u)) return reply(403, 'Access Denied')
      return u.includes('firmwatch.io') || u.includes('flashmyboard') ? reply(503) : reply(200, '<html></html>')
    }, async () => {
      const { status, counts } = await build(db, before)
      const a = status[ok.id], b = status[bad.id]
      assert.equal(a.state, 'unchanged', 'an unchanged version after a successful check')
      assert.equal(a.verifiedAt, a.checkedAt, 'is a successful check made now')
      assert.equal(b.state, 'kept')
      assert.equal(b.verifiedAt, '2026-12-01T04:00:00Z', 'a failure never counts as a check')
      assert.notEqual(b.checkedAt, b.verifiedAt)
      assert.equal(b.version, bad.latestVersion, 'the last known version is kept')
      assert.ok(counts.failed >= 1)
    })
  } finally { upd2.tuning.delay = prevdelay }
})

test('flashmyboard: the sitemap tells which boards exist before any page is requested, and failing to read it changes nothing', async () => {
  const sm = '<urlset><url><loc>https://flashmyboard.com/mb/MSI_PRO_B650M-A_WIFI</loc></url><url><loc>https://flashmyboard.com/mb/MSI_PRO_B650M-A</loc></url></urlset>'
  assert.deepEqual([...upd.sitemapslugs(sm)], ['MSI_PRO_B650M-A_WIFI', 'MSI_PRO_B650M-A'])
  assert.equal(upd.sitemapslugs('<html>blocked</html>'), null)
  const board = { ...msiboard2, feed: 'flashmyboard', fallbacks: [], flashmyboard: 'MSI_PRO_B650M-A_WIFI' }
  upd.resetfmb()
  await withfetch((u) => (u.endsWith('sitemap.xml') ? reply(200, sm) : reply(200, fmb('flashmyboard-msi-pro-b650m-a-wifi'))), async (calls) => {
    assert.equal((await upd.cascade(board, null)).latestVersion, '1.T4')
    const missing = await upd.cascade({ ...board, flashmyboard: 'MSI_PRO_B650M-A_WIFI_II' }, null)
    assert.match(missing.error, /does not list this board/)
    assert.equal(calls.filter((u) => u.endsWith('sitemap.xml')).length, 1, 'read once per run')
    assert.equal(calls.filter((u) => u.includes('/mb/')).length, 1, 'no page is requested for a board the sitemap does not list')
  })
  upd.resetfmb()
  await withfetch((u) => (u.endsWith('sitemap.xml') ? reply(503) : reply(200, fmb('flashmyboard-msi-pro-b650m-a-wifi'))), async () => {
    assert.equal((await upd.cascade(board, null)).latestVersion, '1.T4')
  })
  upd.resetfmb()
})

test('run-level limits: one MSI wall is not hit again per board, and a 429 host is left alone for the rest of the run', async () => {
  const board2 = { ...msiboard2, id: 'msi-y', model: 'MAG B650M MORTAR WIFI', match: { board: 'MAG B650M MORTAR WIFI', code: '7D76' }, flashmyboard: 'MSI_MAG_B650M_MORTAR_WIFI', firmwatch: 'msi-mag-b650m-mortar-wifi', slug: 'MAG-B650M-MORTAR-WIFI' }
  await withfetch((u) => (u.includes('msi.com') ? reply(403, 'Access Denied') : u.endsWith('sitemap.xml') ? reply(503) : reply(429)), async (calls) => {
    const a = await upd.cascade({ ...msiboard2, slug: 'PRO-B650M-A-WIFI' }, null)
    const b = await upd.cascade(board2, null)
    assert.ok(a.error && b.error)
    assert.equal(calls.filter((u) => u.includes('www.msi.com')).length, 1, 'the MSI route is asked once, not once per board')
    assert.equal(calls.filter((u) => u.includes('firmwatch.io')).length, 1, 'a 429 host is not asked again')
    assert.equal(calls.filter((u) => u.includes('/mb/')).length, 1)
    assert.match(b.attempts.find((x) => x.feed === 'firmwatch').outcome, /429/)
  })
})

test('a tracker that redirects to its rate-limit page is treated as rate limiting: it is cooled for the run, never read as a page', async () => {
  const rl = { ok: true, status: 200, url: 'https://flashmyboard.com/?rate-limit=true', text: async () => '<html>home</html>', json: async () => null, arrayBuffer: async () => new ArrayBuffer(0), body: null }
  assert.equal(upd.limited(rl), true); assert.equal(upd.limited({ status: 200, url: 'https://flashmyboard.com/mb/X' }), false)
  const board = { ...msiboard2, feed: 'flashmyboard', fallbacks: [] }
  await withfetch((u) => (u.endsWith('sitemap.xml') ? reply(503) : rl), async (calls) => {
    const a = await upd.cascade(board, null)
    const b = await upd.cascade({ ...board, flashmyboard: 'MSI_OTHER' }, null)
    assert.match(a.error, /rate limited|429/); assert.match(b.error, /429/)
    assert.equal(calls.filter((u) => u.includes('/mb/')).length, 1, 'no second request after the rate limit')
  })
})

test('tracker requests are spaced per host', async () => {
  upd.spacing['flashmyboard.com'] = 60
  try {
    await withfetch(() => reply(200, '<html></html>'), async () => {
      const t0 = Date.now()
      await upd.cascade({ ...msiboard2, feed: 'flashmyboard', fallbacks: [], flashmyboard: 'MSI_A' }, null)
      await upd.cascade({ ...msiboard2, feed: 'flashmyboard', fallbacks: [], flashmyboard: 'MSI_B' }, null)
      assert.ok(Date.now() - t0 >= 110, 'three requests (sitemap and two pages) are at least two gaps apart')
    })
  } finally { upd.spacing['flashmyboard.com'] = 0 }
})

test('the MSI configuration: nine boards, unique exact names, no board code shared by two marketed names, and only a board with a code is tracked by a tracker', async () => {
  const msiboards = upd.targets.motherboards.filter((t) => t.vendor === 'MSI')
  assert.equal(msiboards.length, 9)
  assert.equal(new Set(msiboards.map((t) => t.model)).size, 9)
  const codes = msiboards.map((t) => t.match.code).filter(Boolean)
  assert.equal(codes.length, 8, 'MPG B650 CARBON WIFI has no verified code and stays untracked')
  assert.equal(new Set(codes).size, codes.length, 'a shared code is not proof two variants share a release')
  for (const t of msiboards) assert.match(t.action.url, new RegExp(`/Motherboard/${t.model.trim().replace(/\s+/g, "-")}/support#bios$`), t.id)
  // the published match carries the code, which kore pins the board identity to
  const e = msiboards.find((t) => t.match.code)
  assert.equal(typeof e.match.code, 'string')
})

// the installed legacy client picks, among the entries whose board name is contained in the probe, the one with the longest name. a configured board
// whose name is inside another configured (or known ASUS) model name would hand its release to that model unless the longer name has its own row
const legacywinner = (rows, probe, maker) => {
  const compact = (x) => String(x).toLowerCase().replace(/[^a-z0-9]/g, '')
  let best = null, score = 0
  for (const e of rows) {
    if (compact(e.vendor) !== compact(maker)) continue
    const want = compact(e.match.board)
    if (want && compact(probe).includes(want) && e.match.board.length > score) { best = e; score = e.match.board.length }
  }
  return best
}

test('legacy matching: every configured board resolves to itself in any order, and known look-alikes have their own rows', () => {
  const rows = upd.targets.motherboards
  for (const order of [rows, [...rows].reverse()]) {
    for (const t of rows) assert.equal(legacywinner(order, t.match.board, t.vendor)?.id, t.id, t.id)
  }
  // ASUS lists these as separate models whose names contain a configured base model: they must be configured, so they win for themselves
  const known = [['ROG STRIX Z790-E GAMING WIFI', 'ROG STRIX Z790-E GAMING WIFI II'], ['ROG STRIX X870E-E GAMING WIFI', 'ROG STRIX X870E-E GAMING WIFI7 NEO']]
  for (const [base, alike] of known) {
    assert.ok(rows.some((t) => t.model === base) && rows.some((t) => t.model === alike), `${alike} needs its own row next to ${base}`)
    assert.equal(legacywinner(rows, alike, 'ASUS')?.model, alike)
    assert.equal(legacywinner(rows, base, 'ASUS')?.model, base)
  }
  // a configured model contained in another configured model of the same maker is a risk the longer row has to cover: here both exist
  for (const a of rows) for (const b of rows) {
    if (a.id !== b.id && a.vendor === b.vendor && b.model.toLowerCase().replace(/[^a-z0-9]/g, '').includes(a.model.toLowerCase().replace(/[^a-z0-9]/g, ''))) assert.equal(legacywinner(rows, b.model, b.vendor).id, b.id)
  }
})

// --- Gigabyte revisions: the maker lists one BIOS per PCB revision, the tracker lists a board once and without a revision
const revtarget = (r, archive) => ({ ...gigaboard, id: 'gigabyte-t', model: `B650 AORUS ELITE AX (Rev. ${r})`, match: { board: `B650 AORUS ELITE AX (Rev. ${r})` }, archive })
const archived = (code, version = 'F42') => `https://download.gigabyte.com/FileList/BIOS/mb_bios_b650-aorus-elite-ax_${code}_${version.toLowerCase()}.zip?v=ab`

test('gigabyte revisions: a release is taken for a revision only when its archive carries that revision\'s file code', () => {
  const { firmwatchrelease, archivematches } = upd
  const p = (code) => page('Gigabyte B650 AORUS Elite AX', 'F42', '2026-10-19', archived(code))
  assert.deepEqual(firmwatchrelease(p('8arpl105'), revtarget('1.0/1.1', '8arpl105')), { version: 'F42', date: '2026-10-19', download: archived('8arpl105') })
  assert.equal(firmwatchrelease(p('8arpl105'), revtarget('1.2', '8arpl211')), null, 'another revision\'s archive is never used for this revision')
  assert.equal(firmwatchrelease(page('Gigabyte B650 AORUS Elite AX', 'F42', '2026-10-19', 'https://example.test/x.zip'), revtarget('1.0/1.1', '8arpl105')), null, 'no official archive, no proof')
  assert.equal(firmwatchrelease(page('Gigabyte B650 AORUS Elite AX', 'F42', '2026-10-19', 'https://download.gigabyte.com/FileList/BIOS/mb_bios_x_8arpl1055_f42.zip'), revtarget('1.0/1.1', '8arpl105')), null, 'the code is a whole part of the file name, not a prefix')
  assert.equal(firmwatchrelease(p('8arpl105'), { ...revtarget('1.0/1.1', '8arpl105'), model: 'B650 AORUS ELITE AX V2 (Rev. 1.0)' }), null, 'a sibling board is still another board')
  assert.equal(firmwatchrelease(p('8arpl105'), { ...gigaboard }) !== null, true, 'a target without a pin keeps the earlier behaviour')
  assert.equal(archivematches('not a url', '8arpl105'), false)
})

test('gigabyte: the published targets are the two single-revision look-alikes, each resolving to its own row in any order, and the base model is not a target', () => {
  const t = upd.targets.motherboards.filter((x) => x.vendor === 'Gigabyte')
  assert.ok(!t.some((x) => x.model === 'B650 AORUS ELITE AX'), 'two PCB revisions list different releases for this model and Windows does not report the revision')
  assert.deepEqual(t.map((x) => [x.id, x.feed, x.archive ?? null]), [
    ['gigabyte-b650-aorus-elite-ax-v2', 'firmwatch', '8arpl233'],
    ['gigabyte-b650-aorus-elite-ax-ice', 'firmwatch', '8arpl245'],
  ])
  for (const x of t) assert.match(x.action.url, /^https:\/\/www\.gigabyte\.com\/Motherboard\/B650-AORUS-ELITE-AX[A-Za-z0-9-]*\/support#support-dl-bios$/, x.id)
  for (const order of [t, [...t].reverse()]) {
    for (const x of t) assert.equal(legacywinner(order, x.model, 'Gigabyte')?.id, x.id, x.id)
    assert.equal(legacywinner(order, 'B650 AORUS ELITE AX', 'Gigabyte'), null, 'the base model matches neither look-alike row')
  }
})

test('gigabyte: a failed check keeps the previous entry and its last verified time, and a refused destination names the step that failed', async () => {
  const before = prior.motherboards.find((e) => e.id === GBID)
  const stamp = { feed: 'firmwatch', checkedAt: '2026-12-10T01:00:00Z', verifiedAt: '2026-12-10T01:00:00Z', version: 'F42', releaseDate: '2026-10-19', via: 'firmwatch', official: false, state: 'unchanged', channel: 'stable' }
  const ok = page('Gigabyte B650 AORUS Elite AX V2', 'F42', '2026-10-19', GBDL)
  await withfetch((u) => (u.includes('firmwatch.io') ? reply(503) : reply(200, 'ok')), async () => {
    const { out, status } = await upd.build(prior, { entries: { [GBID]: stamp } })
    assert.deepEqual(out.motherboards.find((e) => e.id === GBID), before, 'the earlier release stays exactly as published')
    assert.equal(status[GBID].verifiedAt, stamp.verifiedAt, 'a failed check is not a fresh verification')
    assert.notEqual(status[GBID].checkedAt, stamp.checkedAt, 'the attempt is recorded')
    assert.equal(status[GBID].state, 'kept')
    assert.match(status[GBID].message, /FirmWatch unreachable \(503\)/, 'the release step is named when it is the one that failed')
    assert.deepEqual([status[GBID].version, status[GBID].official], ['F42', false])
  })
  await withfetch((u) => (u.includes('firmwatch.io') ? reply(200, ok) : reply(200, 'ok')), async () => {
    const { status, out } = await upd.build(prior, { entries: { [GBID]: stamp } })
    assert.equal(status[GBID].state, 'unchanged')
    assert.notEqual(status[GBID].verifiedAt, stamp.verifiedAt, 'an unchanged successful answer refreshes the evidence')
    assert.equal(out.motherboards.find((e) => e.id === GBID).latestVersion, 'F42')
  })
  await withfetch((u) => (u.includes('firmwatch.io') ? reply(200, ok) : u.includes('www.gigabyte.com') ? reply(503) : reply(200, 'ok')), async () => {
    const { out, status } = await upd.build(prior, { entries: { [GBID]: stamp } })
    assert.deepEqual(out.motherboards.find((e) => e.id === GBID), before)
    assert.equal(status[GBID].state, 'kept')
    assert.equal(status[GBID].message, 'destination did not answer (HTTP 503)', 'the failing step is the destination check, with what it saw')
    assert.equal(status[GBID].verifiedAt, stamp.verifiedAt)
  })
})

test('gigabyte: a lettered build from a tracker is never published as the stable release', async () => {
  const { lettered, firmwatchrelease } = await import('./update-firmware-db.mjs')
  for (const v of ['F42e', 'F34a', 'F32f', 'FC4e']) assert.ok(lettered(v), v)
  for (const v of ['F42', 'F9', 'FC4', 'F42E3', '', null]) assert.ok(!lettered(v), String(v))
  const mk = (version) => page('Gigabyte B650 AORUS Elite AX V2', version, '2026-10-19', archived('8arpl233', version))
  const t = { ...revtarget('1.0', '8arpl233'), model: 'B650 AORUS ELITE AX V2', match: { board: 'B650 AORUS ELITE AX V2' } }
  assert.equal(firmwatchrelease(mk('F42e'), t), null, 'a lettered build is not a stable release')
  assert.equal(firmwatchrelease(mk('F42'), t)?.version, 'F42')
  // the rule belongs to the Gigabyte scheme: another vendor's target is not judged by it
  assert.equal(firmwatchrelease(mk('F42e'), { ...t, vendor: 'ASUS', archive: undefined })?.version, 'F42e')
})

// one MSI ordering for the collector and the app: the vectors are the msi group of the app's shared table (kore/src-tauri/testdata/version-vectors.json)
test('msi comparator: the collector gives the verdict the app gives for every shared vector', () => {
  const { msicmp, msinewer } = require('./lib/firmware-check.cjs')
  const vectors = JSON.parse(readFileSync(new URL('./fixtures/msi-vectors.json', import.meta.url), 'utf8'))
  assert.ok(vectors.length >= 14)
  for (const v of vectors) {
    if (v.installed === 'vA6') { assert.equal(msicmp(v.installed, v.published), null, 'a lone tag is not an MSI BIOS version: the collector never publishes it'); continue }
    assert.equal(msicmp(v.installed, v.published), v.order, `${v.installed} against ${v.published}`)
    assert.equal(msicmp(v.published, v.installed), v.order === null || v.order === 0 ? v.order : -v.order, `${v.published} against ${v.installed}`)
    assert.equal(msinewer(v.published, v.installed), v.order === -1, `newer: ${v.published} over ${v.installed}`)
  }
  assert.equal(msicmp('1.T3', '1.T4'), -1, 'MS-7D77 1.T3 to 1.T4 stays an update')
  // the app's copy of the table, when this checkout sits next to it, must not drift from the fixture
  const app = new URL('../../kore/kore/src-tauri/testdata/version-vectors.json', import.meta.url)
  if (existsSync(app)) assert.deepEqual(JSON.parse(readFileSync(app, 'utf8')).filter((x) => x.group === 'msi'), vectors, 'the shared msi vectors drifted from the app')
})

test('msi comparator: a stable pick is made only among releases that can be ordered', () => {
  const { msireleases } = require('./lib/firmware-check.cjs')
  const panel = (...vs) => ({ result: { downloads: { Bios: vs.map((v) => ({ download_version: v, download_release: '2026-01-01', download_url: 'https://download.msi.com/x.zip' })) } } })
  const pick = (...vs) => msireleases(panel(...vs), '7D77')
  assert.equal(pick('7D77v1T3', '7D77v1T9', '7D77v1T10').stable?.version, '1.T10', 'T10 is above T9')
  assert.equal(pick('7D77v1A94', '7D77v1AAA').stable, null, 'digits against letters: nothing is chosen')
  assert.equal(pick('7D77v1A94', '7D77v1T3').stable, null, 'two revision schemes: nothing is chosen')
})

test('cascade: two tracker answers that cannot be ordered choose nothing and keep the last valid entry unverified', async () => {
  const board = { ...msiboard, fallbacks: ['firmwatch', 'firmwatch'] }
  const twice = (a, b) => { let n = 0; return (u) => (u.includes('msi.com') ? reply(403, 'Access Denied') : reply(200, page('MSI PRO B650M-A WiFi', n++ === 0 ? a : b, '2026-09-11'))) }
  await withfetch(twice('7D77v1AAA', '7D77v1AAB'), async () => {
    const r = await upd.cascade(board, null)
    assert.equal(r.latestVersion, undefined, 'no release is chosen')
    assert.match(r.error, /cannot be ordered/)
    assert.match(r.attempts.at(-1).outcome, /1\.AAA, 1\.AAB/)
  })
  await withfetch(twice('7D77v1T9', '7D77v1T10'), async () => assert.equal((await upd.cascade(board, null)).latestVersion, '1.T10', 'ordered answers: the newer one wins'))
  await withfetch(twice('7D77v1T10', '7D77v1T9'), async () => assert.equal((await upd.cascade(board, null)).latestVersion, '1.T10', 'whichever tracker answers first'))
  await withfetch(twice('7D77v1T3', '7D77v1T3'), async () => assert.equal((await upd.cascade(board, null)).latestVersion, '1.T3'))
  await withfetch(twice('7D77v1T3', '7D77v1T4'), async () => assert.equal((await upd.cascade(board, null)).latestVersion, '1.T4', 'a lagging tracker never hides a release'))
})
