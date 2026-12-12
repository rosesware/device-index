// builds firmware-db/firmware-db.json, the hardware firmware manifest kore reads (schemaVersion 3), from official vendor
// sources only: the MSI support API (read inside headless Chromium, as the MSI support page itself does), the ASUS
// support API, the AMD driver pages, the NVIDIA driver lookup, the SanDisk Dashboard catalog and LVFS metadata.
// the tracked devices live in sources.json; this file holds no device list.
//
// fail closed: a feed that fails (timeout, 403, layout change) keeps that entry's previous valid data and logs a
// warning. a version or date is written only when it parses strictly. firmware-db.json carries only the fields kore
// accepts; per-entry verification times and fetch diagnostics go to firmware-db/status.json.
//
//   node scripts/update-firmware-db.mjs              write firmware-db.json and status.json
//   node scripts/update-firmware-db.mjs --dry-run    fetch and print a summary, write nothing
//   node scripts/update-firmware-db.mjs --check      validate the existing file and exit
//   node scripts/update-firmware-db.mjs --check-links
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import zlib from 'node:zlib'
import { load } from './lib/sources.mjs'
import { publication, encode as encodepublication, PUBLICATION_FILE } from './lib/publication.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const fc = require('./lib/firmware-check.cjs')
const { validatedb } = require('./lib/firmware-manifest.cjs')
export const dbfile = join(here, "..", "firmware-db", "firmware-db.json")
export const statusfile = join(here, "..", "firmware-db", "status.json")
export const publicationfile = join(here, "..", "firmware-db", PUBLICATION_FILE)
export const sourcesfile = join(here, "..", "sources.json")
const args = new Set(process.argv.slice(2))
// an honest client name: no browser headers are forged anywhere, so a bot wall is answered by the fallback cascade, not evaded
const ua = 'device-index-updater/1.0 (firmware metadata check; read-only)'
// bounded retry for timeouts, network errors and 5xx answers; a 403 or 404 is an answer and is never retried
export const tuning = { retries: 2, delay: 1500 }
const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve())
// a host that answered 429 is left alone for the rest of the run: the limit is respected, not retried or worked around
const cooling = new Set()
export const resetrun = () => { cooling.clear(); walled.clear(); lastask.clear(); msiwall = null; fmbslugs = undefined }
// the two trackers are asked politely: at least this long between two requests to the same host
export const spacing = { 'flashmyboard.com': 1200, 'firmwatch.io': 1200 }
const lastask = new Map()
// FlashMyBoard answers a client it is rate limiting with a redirect to /?rate-limit=true, which a following fetch reads as a 200 home page
export const limited = (r) => r && (r.status === 429 || /[?&]rate-limit=true/.test(String(r.url || '')))
async function fetchtry(u, o, ms) {
  let host = null; try { host = new URL(u).host } catch { /* the request itself reports it */ }
  if (host && cooling.has(host)) return { ok: false, status: 429, error: 'HTTP 429 (rate limit respected earlier this run)' }
  if (host && spacing[host]) { const wait = Math.max(0, (lastask.get(host) || 0) + spacing[host] - Date.now()); if (wait) await sleep(wait); lastask.set(host, Date.now()) }
  let last = { ok: false, status: null, error: 'no attempt' }
  for (let i = 0; i <= tuning.retries; i++) {
    if (i) await sleep(tuning.delay * i)
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms)
    try {
      const r = await fx(u, { ...o, signal: ctl.signal })
      if (limited(r) && host) { cooling.add(host); return { r, ok: false, status: 429, error: 'rate limited' } }
      if (r.ok || r.status < 500) return { r, ok: !!r.ok, status: r.status, error: null }
      last = { ok: false, status: r.status, error: `HTTP ${r.status}` }
    } catch (e) { last = { ok: false, status: null, error: e && e.name === 'AbortError' ? 'timeout' : 'network error' } } finally { clearTimeout(t) }
  }
  return last
}
// a host (the Electron seeding wrapper) can supply a browser-grade fetch; plain Node is used otherwise
const fx = (u, o) => (globalThis.__zurusfetch || fetch)(u, o)
async function get(u, as = 'json', ms = 25000) {
  const a = await fetchtry(u, { headers: { 'user-agent': ua, accept: as === 'json' ? 'application/json, text/plain, */*' : '*/*' } }, ms)
  if (!a.ok) return null
  try { return as === 'json' ? await a.r.json() : as === 'buf' ? Buffer.from(await a.r.arrayBuffer()) : await a.r.text() } catch { return null }
}


export const { targets, rules, challenged } = load(sourcesfile)

// --- feeds
// MSI: www.msi.com answers plain HTTP clients with an Akamai 403. the support page loads its BIOS list from
// /api/v1/product/support/panel; the updater opens that official page in headless Chromium and reads the same reply.
// nothing disguises the browser: if MSI refuses it, the entry keeps its last valid data.
let msibrowser
async function msipanel(slug) {
  if (msiwall) { msistatus = msiwall; return null }
  if (globalThis.__zurusfetch) {
    const a = await fetchtry(`https://www.msi.com/api/v1/product/support/panel?product=${encodeURIComponent(slug)}&type=bios`, { headers: { 'user-agent': ua, accept: 'application/json' } }, 25000)
    if (!a.ok) { msistatus = a.status || a.error; if (a.status === 403 || a.status === 429) msiwall = a.status; return null }
    return a.r.json().catch(() => null)
  }
  if (msibrowser === undefined) {
    try { const { chromium } = await import('playwright'); msibrowser = await chromium.launch({ headless: true }) } catch (e) { console.warn(`warning: Playwright Chromium unavailable (${e.message.split('\n')[0]})`); msibrowser = null }
  }
  if (!msibrowser) return null
  const ctx = await msibrowser.newContext({ locale: 'en-US' })
  try {
    const page = await ctx.newPage()
    const reply = page.waitForResponse((r) => r.url().includes('/api/v1/product/support/panel') && r.url().includes('type=bios'), { timeout: 45000 }).catch(() => null)
    const nav = await page.goto(`https://www.msi.com/Motherboard/${encodeURIComponent(slug)}/support#bios`, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => null)
    if (!nav || !nav.ok()) { msistatus = nav ? nav.status() : 'timeout'; if (msistatus === 403 || msistatus === 429) msiwall = msistatus; return null }
    const r = await reply
    if (!r || !r.ok()) { msistatus = r ? r.status() : 'no panel reply'; return null }
    return await r.json()
  } catch { return null } finally { await ctx.close().catch(() => {}) }
}
let msistatus = null
// once MSI has refused this run (403 or 429) the same wall is not hit again for every board: the other sources answer instead
let msiwall = null
export async function closebrowser() { if (msibrowser) await msibrowser.close().catch(() => {}); msibrowser = undefined }
async function msi(t) {
  msistatus = null
  const rel = fc.msireleases(await msipanel(t.slug), t.match.code)
  if (!rel.stable) return { error: msistatus ? `MSI support refused the request (${msistatus})` : 'No stable BIOS in the MSI feed', beta: rel.beta }
  return { latestVersion: rel.stable.version, releaseDate: rel.stable.date, download: rel.stable.url, source: 'MSI support API', beta: rel.beta }
}
// FirmWatch (firmwatch.io): a public tracker that reads the vendor support pages and publishes each board's newest release as
// schema.org JSON-LD. it is the fallback when a vendor wall answers plain clients with 403. only an exact shape is accepted: the
// page must name the same board, and the version and date must parse strictly. the vendor-format MSI version (7D77v1T3) is
// normalised the way the MSI feed is (1.T3), and a download link is taken from it only for a Gigabyte board, from download.gigabyte.com
function ldapp(html) {
  for (const m of String(html || '').matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try { const j = JSON.parse(m[1]); if (j && j['@type'] === 'SoftwareApplication') return j } catch { /* next block */ }
  }
  return null
}
export const norm = (x) => String(x || '').toLowerCase().replace(/^(msi|gigabyte|asus|asrock)\s+/, '').replace(/[^a-z0-9]+/g, '')
export const lettered = (v) => /^F[A-Z]?\d+[a-z]$/.test(String(v || ''))
export function firmwatchrelease(html, t) {
  const app = ldapp(html)
  if (!app) return null
  // the page names the board without a revision: a target that names one is the same board, and its archive must carry the revision's file code
  if (norm(app.about && app.about.name) !== norm(String(t.model).replace(/\s*\(rev\.[^)]*\)\s*$/i, ''))) return null
  const rel = release(app, t)
  // a lettered Gigabyte build (F42e, F34a) is published before the plain release of its number and the vendor does not call it stable: a tracker
  // that lags on one is not a stable release to publish, so the entry stays as it was, or support-only when it never had a release
  if (rel && t.vendor === 'Gigabyte' && lettered(rel.version)) return null
  if (rel && t.archive && !archivematches(rel.download, t.archive)) return null
  return rel
}
// the file code of a Gigabyte BIOS archive is the part between underscores before the version: mb_bios_b650-aorus-elite-ax_8arpl105_f42e.zip
export function archivematches(link, code) {
  try { return new URL(String(link || '')).pathname.split('/').pop().toLowerCase().split('_').includes(String(code).toLowerCase()) } catch { return false }
}
// FlashMyBoard (flashmyboard.com): a second public tracker, only for MSI boards, read the same strict way. its page names the board
// "MSI <model> BIOS" and carries the newest release as the same structured data; the exact name must match, the version must carry the
// board's MSI code, and a link from it is never used. its robots.txt allows /mb/ and the site is read once per board per run
export function flashmyboardrelease(html, t) {
  const app = ldapp(html)
  if (!app || t.vendor !== 'MSI' || !t.match.code) return null
  if (norm(String(app.name || '').replace(/\s+BIOS$/i, '')) !== norm(t.model)) return null
  return release(app, t)
}
function release(app, t) {
  const raw = String(app.softwareVersion || '').trim()
  const version = t.vendor === 'MSI' ? (!t.match.code || raw.toUpperCase().startsWith(t.match.code) ? fc.msiversion(raw) : null) : raw
  if (!version || !strict.test(version) || !isodate.test(app.datePublished || '')) return null
  // only a Gigabyte board may carry a download, and only the vendor's own archive host over plain HTTPS (no port, no userinfo); an MSI link from FirmWatch is a support page and is never used
  const download = t.vendor === 'Gigabyte' ? gigabytelink(app.downloadUrl) : null
  return { version, date: app.datePublished, ...(download ? { download } : {}) }
}
export function gigabytelink(u) {
  try { const x = new URL(String(u || '')); return x.protocol === 'https:' && x.hostname === 'download.gigabyte.com' && !x.port && !x.username && !x.password && x.pathname.length > 1 ? x.href : null } catch { return null }
}
async function firmwatch(t) {
  if (!t.firmwatch) return { error: 'no FirmWatch page configured' }
  const a = await fetchtry(`https://firmwatch.io/motherboards/${t.vendor.toLowerCase()}/${t.firmwatch}`, { headers: { 'user-agent': ua, accept: 'text/html' } }, 25000)
  if (!a.ok) return { error: `FirmWatch unreachable (${a.status || a.error})` }
  const rel = firmwatchrelease(await a.r.text().catch(() => ''), t)
  if (!rel) return { error: 'FirmWatch page did not show a release for this board' }
  return { latestVersion: rel.version, releaseDate: rel.date, source: `FirmWatch (tracks the ${t.vendor} release)`, via: 'firmwatch', ...(rel.download ? { download: rel.download } : {}) }
}
// the FlashMyBoard sitemap lists every board page it publishes: read once per run, it tells which configured boards exist there before any
// page is requested. fail open: when the sitemap cannot be read the page is requested as before
let fmbslugs
export const resetfmb = () => { fmbslugs = undefined }
export function sitemapslugs(xml) {
  const slugs = new Set()
  for (const m of String(xml || '').matchAll(/<loc>https:\/\/flashmyboard\.com\/mb\/([^<\s]+)<\/loc>/g)) slugs.add(decodeURIComponent(m[1]))
  return slugs.size ? slugs : null
}
async function fmbindex() {
  if (fmbslugs !== undefined) return fmbslugs
  const a = await fetchtry('https://flashmyboard.com/sitemap.xml', { headers: { 'user-agent': ua, accept: 'application/xml,text/xml' } }, 25000)
  fmbslugs = a.ok ? sitemapslugs(await a.r.text().catch(() => '')) : null
  return fmbslugs
}
async function flashmyboard(t) {
  if (!t.flashmyboard) return { error: 'no FlashMyBoard page configured' }
  // the board's MSI code is what ties a page to this exact model and revision: without it the page is not requested
  if (t.vendor === 'MSI' && !t.match.code) return { error: 'FlashMyBoard needs the board code to identify this exact model' }
  const known = await fmbindex()
  if (known && !known.has(t.flashmyboard)) return { error: 'FlashMyBoard does not list this board' }
  const a = await fetchtry(`https://flashmyboard.com/mb/${encodeURIComponent(t.flashmyboard)}`, { headers: { 'user-agent': ua, accept: 'text/html' } }, 25000)
  if (!a.ok) return { error: `FlashMyBoard unreachable (${a.status || a.error})` }
  const rel = flashmyboardrelease(await a.r.text().catch(() => ''), t)
  if (!rel) return { error: 'FlashMyBoard page did not show a release for this board' }
  return { latestVersion: rel.version, releaseDate: rel.date, source: 'FlashMyBoard (tracks the MSI release)', via: 'flashmyboard' }
}
async function asus(t) {
  const rel = fc.asusreleases(await get(`https://www.asus.com/support/api/product.asmx/GetPDBIOS?website=global&model=${encodeURIComponent(t.model)}&pdhashedid=&cpu=`))
  if (!rel.stable) return { error: 'No released BIOS in the ASUS feed' }
  return { latestVersion: rel.stable.version, releaseDate: rel.stable.date, download: rel.stable.url, source: 'ASUS support API' }
}
let sdxml
async function sandisk(t) {
  if (sdxml === undefined) sdxml = await get('https://sddashboarddownloads.sandisk.com/wdDashboard/config/devices/lista_devices.xml', 'text')
  if (!sdxml) return { error: 'SanDisk Dashboard catalog unreachable' }
  // the catalog lists exact models (WD_BLACK SN770 250GB, …): the newest firmware across this family's capacities
  // a family prefix must end at a word boundary, so SN850 never picks up SN850X capacities
  const want = t.match.model.toUpperCase().replace(/^WDC\s+/, '')
  const names = [...sdxml.matchAll(/<lista_device\s+model="([^"]+)"/g)].map((m) => m[1]).filter((n) => { const u = n.toUpperCase().replace(/^WDC\s+/, ''); return u === want || (u.startsWith(want) && /^[\s-]/.test(u.slice(want.length))) })
  const latest = names.map((n) => fc.sdlatest(sdxml, n)).filter(Boolean).reduce((a, b) => (!a || fc.drivenewer(b, a) ? b : a), null)
  if (!latest) return { error: 'Not listed in the SanDisk Dashboard catalog' }
  return { latestVersion: latest, releaseDate: null, source: 'SanDisk Dashboard catalog' }
}
let lvfsxml
async function lvfs(t) {
  if (lvfsxml === undefined) { const z = await get('https://cdn.fwupd.org/downloads/firmware.xml.zst', 'buf', 60000); lvfsxml = z && typeof zlib.zstdDecompressSync === 'function' ? zlib.zstdDecompressSync(z).toString('utf8') : null }
  if (!lvfsxml) return { error: 'LVFS metadata unreachable' }
  if (!t.match.pid) return { manual: 'Vendor publishes no machine-readable firmware version' }
  const hit = fc.lvfsscan(lvfsxml, [{ guid: fc.guidof(`USB\\VID_${t.match.vid}&PID_${t.match.pid}`) }])[0]
  if (!hit) return { manual: 'Not published on LVFS; the vendor ships firmware through its own tool' }
  return { latestVersion: hit.latest, releaseDate: hit.date, source: 'LVFS (fwupd.org)', download: hit.url || null }
}
// AMD: the official per-model driver page renders the current Windows release as "AMD Software: Adrenalin Edition
// Revision Number Adrenalin 26.11.2 WHQL (Recommended) … Release Date 2026-11-18". only that exact shape is accepted
export function amdversion(html) {
  const t = String(html || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|​/g, ' ').replace(/\s+/g, ' ')
  const m = /AMD Software: Adrenalin Edition Revision Number Adrenalin (\d{2}\.\d{1,2}\.\d{1,2}) WHQL \(Recommended\).{0,80}?Release Date (\d{4}-\d{2}-\d{2})/.exec(t)
  return m ? { version: m[1], date: m[2] } : null
}
async function amd(t) {
  const r = amdversion(await get(t.action.url, 'text'))
  if (!r) return { error: 'AMD driver page did not show a recommended WHQL release' }
  return { latestVersion: r.version, releaseDate: r.date, source: 'AMD driver page' }
}
// NVIDIA: the official product list (lookupValueSearch) maps the card name to its ids; the driver lookup then returns the
// newest WHQL Game Ready driver for Windows 11 64-bit (DCH). anything else is refused
let nvlist
export function nvids(xml, name) {
  const hit = [...String(xml || '').matchAll(/<LookupValue ParentID="(\d+)"[^>]*>\s*<Name>([^<]+)<\/Name>\s*<Value>(\d+)<\/Value>/g)].find((m) => m[2].trim() === name)
  return hit ? { psid: hit[1], pfid: hit[3] } : null
}
export function nvversion(json) {
  const d = json && json.Success === '1' && Array.isArray(json.IDS) && json.IDS[0] && json.IDS[0].downloadInfo
  if (!d || d.IsWHQL !== '1' || d.IsBeta !== '0' || !/^\d{3}\.\d{2}$/.test(d.Version || '')) return null
  const x = Date.parse(String(d.ReleaseDateTime || '').replace(/^\w{3} /, ''))
  return { version: d.Version, date: Number.isNaN(x) ? null : new Date(x).toISOString().slice(0, 10) }
}
async function nvidia(t) {
  if (nvlist === undefined) nvlist = await get('https://www.nvidia.com/Download/API/lookupValueSearch.aspx?TypeID=3', 'text')
  const ids = nvids(nvlist, t.model)
  if (!ids) return { error: 'Card not in the NVIDIA product list' }
  const r = nvversion(await get(`https://gfwsl.geforce.com/services_toolkit/services/com/nvidia/services/AjaxDriverService.php?func=DriverManualLookup&psid=${ids.psid}&pfid=${ids.pfid}&osID=57&languageCode=1033&isWHQL=1&dch=1&sort1=0&numberOfResults=1`))
  if (!r) return { error: 'NVIDIA lookup returned no WHQL driver' }
  return { latestVersion: r.version, releaseDate: r.date, source: 'NVIDIA driver lookup' }
}
const feeds = { msi, firmwatch, flashmyboard, asus, sandisk, lvfs, amd, nvidia, manual: async () => ({ manual: 'Vendor publishes no machine-readable firmware version' }) }

// a destination counts only if it answers over HTTPS now. a bot-challenge 403 is accepted only for hosts verified in a
// real browser; a 404 or a network failure never is. the #fragment is never sent to the server
const walled = new Set()
// what the last destination check saw, so a failure names the step that failed (the answer, a timeout or a network error) and not only that it failed
export const pagefailure = { reason: '' }
export async function pageok(u) {
  pagefailure.reason = ''
  let host = null; try { host = new URL(u).host } catch { pagefailure.reason = 'not a valid address'; return false }
  // a browser-verified bot wall that already answered 403 this run is accepted without asking every board again
  if (challenged.has(host) && walled.has(host)) return true
  for (const method of ['HEAD', 'GET']) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 20000)
    try {
      const r = await fx(u.split('#')[0], { method, redirect: 'follow', signal: ctl.signal, headers: { 'user-agent': ua, accept: method === 'GET' ? 'text/html,*/*' : '*/*' } })
      if (r.ok) return true
      if (r.status === 403 && challenged.has(host) && method === 'GET') { walled.add(host); return true }
      pagefailure.reason = `HTTP ${r.status}`
      if (r.status !== 405 && r.status !== 403) return false
    } catch (e) { pagefailure.reason = e && e.name === 'AbortError' ? 'timeout' : 'network error' } finally { clearTimeout(t) }
  }
  return false
}
// one link's health for --check-links: ok, challenged (a bot wall on a browser-verified host) or dead (404, any other
// error status, an unreachable domain)
export async function linkstatus(u) {
  let host = null; try { host = new URL(u).host } catch { return { state: 'dead', status: null } }
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 20000)
  try {
    const r = await fx(u.split('#')[0], { method: 'GET', redirect: 'follow', signal: ctl.signal, headers: { 'user-agent': ua, accept: 'text/html,*/*', range: 'bytes=0-0' } })
    try { await r.body?.cancel?.() } catch { /* nothing to drain */ }
    if (r.ok || r.status === 206) return { state: 'ok', status: r.status }
    if (r.status === 403 && challenged.has(host)) return { state: 'challenged', status: 403 }
    return { state: 'dead', status: r.status }
  } catch { return { state: 'dead', status: null } } finally { clearTimeout(t) }
}
// a download is attached only from the vendor's own download hosts, encoded, and only when it answers right now
// (the same hosts kore's feed validator accepts: a link elsewhere would make kore reject the whole file)
export const downloadhosts = /^https:\/\/(download\.msi\.com|download\.gigabyte\.com|dlcdnets\.asus\.com|fwupd\.org|cdn\.fwupd\.org)\//
const encoded = (u) => { try { return new URL(u).href } catch { return null } }


export const strict = /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/
export const isodate = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/
const actionfields = (a) => ({ actionKind: a.kind, actionLabel: a.label, url: a.url })
const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
// keeps an earlier valid entry, refreshed with the destination sources.json names now
const keep = (old, base) => ({ ...old, ...base })
const accepted = (r) => !!(r && r.latestVersion && strict.test(r.latestVersion) && (r.releaseDate == null || isodate.test(r.releaseDate)))
// one board's cascade: the primary feed first, then each fallback in order. the first answer that parses strictly wins; a
// fallback never turns back a newer release already published (a lagging tracker keeps the earlier entry). every attempt is
// recorded for status.json
// the trackers read the vendor pages for us and are not the vendor: their results are never official, and for an MSI board the newest
// valid tracker answer wins (one tracker lagging behind the other must not hide a release)
export const SECONDARY = new Set(['firmwatch', 'flashmyboard'])
export async function cascade(t, old) {
  const attempts = []
  let manual = null
  let best = null
  const answers = []
  for (const name of [t.feed, ...(t.fallbacks || [])]) {
    let r
    try { r = await feeds[name](t) } catch (e) { r = { error: String((e && e.message) || e).split('\n')[0] } }
    if (r.manual) { manual = manual || r; attempts.push({ feed: name, outcome: 'manual' }); continue }
    if (!r.latestVersion) { attempts.push({ feed: name, outcome: r.error || 'no result' }); continue }
    if (!accepted(r)) { attempts.push({ feed: name, outcome: 'invalid version or date' }); continue }
    if (name !== t.feed && old && old.versionCheck === 'live' && old.releaseDate && r.releaseDate && old.releaseDate > r.releaseDate) {
      attempts.push({ feed: name, outcome: `older than the kept entry (${r.latestVersion} ${r.releaseDate})` }); continue
    }
    attempts.push({ feed: name, outcome: 'ok' })
    if (!SECONDARY.has(name) || t.vendor !== 'MSI') return { ...r, used: name, attempts }
    answers.push({ ...r, used: name })
  }
  // MSI trackers: the answer that is at least as new as every other one. when two answers cannot be ordered against each other
  // (msicmp gives null) nothing is chosen: the entry keeps its last valid data and is not verified again
  if (answers.length) {
    best = answers.find((a) => answers.every((b) => fc.msicmp(a.latestVersion, b.latestVersion) !== null && fc.msicmp(a.latestVersion, b.latestVersion) >= 0)) || null
    if (!best) { attempts.push({ feed: 'trackers', outcome: `answers cannot be ordered (${answers.map((a) => a.latestVersion).join(', ')})` }); return { error: 'the tracker answers cannot be ordered', attempts } }
  }
  if (best) return { ...best, attempts }
  if (manual && attempts.every((x) => x.outcome === 'manual')) return { ...manual, attempts }
  return { error: attempts.map((x) => `${x.feed}: ${x.outcome}`).join('; ') || 'no feed answered', attempts }
}
// the last successful observation of one entry, carried through every later attempt so a failed or kept run never loses what was seen
// and when: the version and date published, the feed that answered, and whether that feed is the vendor's own (FirmWatch is a tracker).
// kore reads these from status.json (a separate asset, so firmware-db.json keeps its strict schema) to say how fresh one board is
export const lastobserved = (p) => (p && p.version ? { version: p.version, releaseDate: p.releaseDate ?? null, via: p.via, official: p.official === true } : {})
export async function build(previous, prevstatus = {}) {
  const prev = new Map(Object.values(previous || {}).filter(Array.isArray).flat().filter((e) => e && e.id).map((e) => [e.id, e]))
  const pst = (prevstatus && prevstatus.entries) || {}
  const out = { motherboards: [], storage: [], graphics: [], network: [], chipsets: [], lighting: [], peripherals: [], brandRules: [] }
  const log = [], status = {}, counts = { updated: 0, unchanged: 0, failed: 0, manual: 0, skipped: 0 }
  for (const [cat, list] of Object.entries(targets)) {
    for (const t of list) {
      const base = { id: t.id, vendor: t.vendor, model: t.model, match: t.match, ...actionfields(t.action) }
      const old = prev.get(t.id)
      const r = await cascade(t, old)
      const st = { feed: t.feed, ...(r.attempts && r.attempts.length > 1 ? { attempts: r.attempts } : {}), checkedAt: now(), verifiedAt: pst[t.id]?.verifiedAt ?? null, ...lastobserved(pst[t.id]) }
      const good = accepted(r)
      if (!(await pageok(t.action.url))) {
        // a destination that does not answer is never published fresh; an earlier entry stays as it was
        if (old) { out[cat].push(old); counts.failed++; log.push(`warning: ${t.id}: destination did not answer${pagefailure.reason ? ` (${pagefailure.reason})` : ''}, kept previous entry`) } else { counts.skipped++; log.push(`warning: ${t.id}: skipped, destination did not answer${pagefailure.reason ? ` (${pagefailure.reason})` : ''}`) }
        status[t.id] = { ...st, state: old ? 'kept' : 'skipped', message: `destination did not answer${pagefailure.reason ? ` (${pagefailure.reason})` : ''}` }
        continue
      }
      if (good) {
        // an earlier verified link is carried forward only for the very same version; a new version gets one only from a feed that names it
        const carried = old && old.latestVersion === r.latestVersion && old.directDownloadUrl && downloadhosts.test(old.directDownloadUrl) ? old.directDownloadUrl : null
        const dl = r.download && downloadhosts.test(r.download) ? encoded(r.download) : carried
        const direct = dl && (await pageok(dl)) ? dl : null
        const e = { ...base, versionCheck: 'live', latestVersion: r.latestVersion, releaseDate: r.releaseDate || null, ...(direct ? { directDownloadUrl: direct } : {}), source: r.source }
        out[cat].push(e)
        const changed = !old || old.latestVersion !== e.latestVersion || old.releaseDate !== e.releaseDate
        changed ? counts.updated++ : counts.unchanged++
        status[t.id] = { ...st, verifiedAt: st.checkedAt, state: changed ? 'updated' : 'unchanged', channel: 'stable', via: r.used, official: !SECONDARY.has(r.used), version: e.latestVersion, releaseDate: e.releaseDate, ...(r.beta ? { newerBeta: { version: r.beta.version, date: r.beta.date } } : {}) }
        log.push(`${t.id}: ${r.latestVersion} ${r.releaseDate || ''} (${r.source}${r.used !== t.feed ? `, fallback after ${t.feed}` : ''})${changed ? ` updated from ${old ? old.latestVersion || 'manual' : 'new'}` : ''}${direct ? ' + direct download' : ''}${r.beta ? ` [newer beta ${r.beta.version}, not published]` : ''}`)
      } else if (r.error && old) {
        out[cat].push(keep(old, base)); counts.failed++
        status[t.id] = { ...st, state: 'kept', message: r.error }
        log.push(`warning: ${t.id}: ${r.error}; kept ${old.latestVersion || 'manual entry'}`)
      } else if (r.error) {
        out[cat].push({ ...base, versionCheck: 'manual', source: `${t.vendor} support`, note: 'Check the official support page for the latest version' }); counts.failed++
        status[t.id] = { ...st, state: 'failed', message: r.error }
        log.push(`warning: ${t.id}: ${r.error}; no earlier data, published as manual`)
      } else {
        const note = r.manual || 'Vendor publishes no machine-readable firmware version'
        out[cat].push({ ...base, versionCheck: 'manual', source: `${t.vendor} support`, note }); counts.manual++
        status[t.id] = { ...st, state: 'manual', message: note }
      }
    }
    out[cat].sort((a, b) => a.id.localeCompare(b.id))
  }
  const prevrules = new Map((previous && Array.isArray(previous.brandRules) ? previous.brandRules : []).map((x) => [x.id, x]))
  for (const x of rules) {
    const rule = { id: x.id, brand: x.brand, categories: x.categories, match: x.match, ...actionfields(x.action) }
    if (await pageok(x.action.url)) out.brandRules.push(rule)
    else if (prevrules.has(x.id)) { out.brandRules.push(prevrules.get(x.id)); log.push(`warning: rule ${x.id}: destination did not answer, kept previous`) } else log.push(`warning: rule ${x.id}: skipped, destination did not answer`)
  }
  out.brandRules.sort((a, b) => a.id.localeCompare(b.id))
  return { out, log, status, counts }
}

const cats = ['motherboards', 'storage', 'graphics', 'network', 'chipsets', 'lighting', 'peripherals', 'brandRules']
function stable(o) { return JSON.stringify(o, null, 2) + '\n' }
const readjson = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null)
async function main() {
  const prev = readjson(dbfile)
  if (args.has('--check-links')) {
    const urls = new Map()
    for (const k of cats) for (const e of (prev && prev[k]) || []) for (const u of [e.url, e.directDownloadUrl].filter(Boolean)) urls.set(u, (urls.get(u) || []).concat(e.id))
    let dead = 0
    for (const [u, ids] of urls) {
      const r = await linkstatus(u)
      if (r.state === 'dead') dead++
      console.log(`${r.state.padEnd(10)} ${String(r.status ?? '-').padEnd(4)} ${u}  (${ids.join(', ')})`)
    }
    console.log(`${urls.size} links checked, ${dead} dead`)
    if (dead) process.exit(1)
    return
  }
  if (args.has('--check')) { const v = validatedb(prev); if (!v || prev.schemaVersion !== 3) { console.error('firmware-db.json does not match schemaVersion 3'); process.exit(1) } console.log(`ok: ${v.entries.length} entries, ${v.rules.length} brand rules`); return }
  let built
  try { built = await build(prev, readjson(statusfile)) } finally { await closebrowser() }
  const { out, log, status, counts } = built
  const body = Object.fromEntries(cats.map((k) => [k, out[k]]))
  const same = prev && prev.schemaVersion === 3 && stable(Object.fromEntries(cats.map((k) => [k, prev[k]]))) === stable(body)
  // generatedAt is the day the content last changed, so kore never sees a fresh date over unchanged data
  const doc = { $schema: './firmware-db.schema.json', schemaVersion: 3, generatedAt: same ? prev.generatedAt : new Date().toISOString().slice(0, 10), ...body }
  if (prev && Array.isArray(prev.regressionNotices)) doc.regressionNotices = prev.regressionNotices
  const v = validatedb(doc)
  if (!v) { console.error('built database failed validation; nothing written'); process.exit(1) }
  for (const l of log) (l.startsWith('warning:') ? console.warn : console.log)(l)
  console.log(`${v.entries.length} entries, ${v.rules.length} brand rules: ${counts.updated} updated, ${counts.unchanged} unchanged, ${counts.failed} failed (previous data kept), ${counts.manual} manual, ${counts.skipped} skipped`)
  if (args.has('--dry-run')) { console.log('dry run: nothing written'); return }
  const st = { generatedAt: doc.generatedAt, checkedAt: now(), counts, entries: Object.fromEntries(Object.entries(status).sort(([a], [b]) => a.localeCompare(b))) }
  writeFileSync(statusfile, stable(st))
  if (same) console.log('firmware-db.json unchanged'); else { writeFileSync(dbfile, stable(doc)); console.log('wrote', dbfile) }
  // the numbered publication of exactly the bytes now on disk; unchanged bytes keep the previous number
  const before = readjson(publicationfile)
  const next = publication(before, readFileSync(dbfile), readFileSync(statusfile), now())
  if (next !== before) { writeFileSync(publicationfile, encodepublication(next)); console.log(`publication ${next.sequence}`) }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch((e) => { console.error(e); process.exit(1) })
export { main }
