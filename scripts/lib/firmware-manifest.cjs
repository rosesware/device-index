// the firmware database (firmware-db/firmware-db.json) as a source for the BIOS / hardware firmware check. the live
// vendor checks (MSI, ASUS, SanDisk, LVFS) stay primary; the database only fills devices they leave at "manual" or
// "unknown", and never overrides a live result. read-only: it fetches one JSON document over HTTPS (ETag + TTL cached),
// falls back to the copy bundled with the app when offline, validates it, and never downloads or runs firmware. Windows
// Update is never used.
//
// schemaVersion 3 (written daily by scripts/update-firmware-db.mjs, see firmware-db/firmware-db.schema.json):
//   { schemaVersion: 3, generatedAt, motherboards, storage, graphics, network, lighting, peripherals: [entry], brandRules: [rule] }
//   entry: { id, vendor, model, match, actionKind, actionLabel, url, directDownloadUrl?, versionCheck: 'live' | 'manual',
//            latestVersion?, releaseDate?, source, note? }
//   match: boards { board, code? } · storage { model, contains? } · graphics / network { name, vendor? } (whole words in the
//          adapter name) · lighting / peripherals { vid, pid?, product } (USB ids; without a pid the product must match)
//   rule: { id, brand, categories, match: { vid?: [..], name?: regex source }, actionKind, actionLabel, url }
// schemaVersion 2 (supportUrl + downloadUrl, three lists) and schema 1 (a single entries list) are still read.
'use strict'
const fs = require('node:fs')
const path = require('node:path')

const hex4 = /^[0-9A-F]{4}$/
const strict = /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/
const httpsurl = (u) => { try { return new URL(u).protocol === 'https:' } catch { return false } }
const up = (v) => String(v || '').trim().toUpperCase()

// schema 1 -> normalized entries (kept for compatibility)
function validatemanifest(doc) {
  if (!doc || typeof doc !== 'object' || doc.schema !== 1 || !Array.isArray(doc.entries)) return null
  const entries = []
  for (const e of doc.entries) {
    const m = e && e.match
    if (!m || !['peripheral', 'board', 'storage'].includes(m.target)) continue
    if (m.target === 'peripheral' && !(hex4.test(up(m.vid)) && hex4.test(up(m.pid)))) continue
    if (m.target === 'board' && !(typeof m.board === 'string' && m.board.trim())) continue
    if (m.target === 'storage' && !(typeof m.model === 'string' && m.model.trim())) continue
    if (typeof e.latest !== 'string' || !e.latest.trim() || (e.url && !httpsurl(e.url))) continue
    entries.push({
      match: { target: m.target, vid: m.vid ? up(m.vid) : null, pid: m.pid ? up(m.pid) : null, board: m.board || null, model: m.model || null, product: null, code: null },
      name: e.name || null, latest: e.latest.trim(), date: e.date || null, url: e.url || null, support: null, source: e.source || 'Firmware database', notes: e.notes || null,
    })
  }
  return { schema: 1, updated: doc.updated || null, entries }
}

// schema 2 / 3 -> normalized entries and brand rules; anything malformed is dropped one by one, never trusted.
// schema 3 adds a typed destination on every entry (actionKind, actionLabel, url, directDownloadUrl?), the graphics,
// network and lighting lists, and brandRules (family routes for web-hub / tool-first brands)
const kinds = new Set(['web-hub', 'direct-download', 'model-page', 'brand-tool', 'brand-support'])
const cats = { motherboards: 'board', storage: 'storage', graphics: 'gpu', network: 'network', chipsets: 'chipset', lighting: 'peripheral', peripherals: 'peripheral' }
const label = (v) => (typeof v === 'string' && v.trim() && v.length <= 80 ? v.trim() : null)
function actionof(e, fallbackurl) {
  const url = httpsurl(e.url) ? e.url : httpsurl(fallbackurl) ? fallbackurl : null
  if (!url) return null
  const kind = kinds.has(e.actionKind) && e.actionKind !== 'direct-download' ? e.actionKind : 'brand-support'
  return { kind, label: label(e.actionLabel) || label(e.source) || 'Official support page', url }
}
function validatedb(doc) {
  // forward compatible: any later integer schemaVersion is read with the fields this build knows; unknown fields and
  // unknown lists are ignored, unknown action kinds fall back to brand-support, so a newer manifest never breaks this app
  if (!doc || typeof doc !== 'object' || !Number.isInteger(doc.schemaVersion) || doc.schemaVersion < 2) return null
  if (!['motherboards', 'storage', 'peripherals'].every((k) => Array.isArray(doc[k]))) return null
  const entries = []
  for (const [cat, target] of Object.entries(cats)) {
    for (const e of Array.isArray(doc[cat]) ? doc[cat] : []) {
      const m = e && e.match
      if (!m || typeof e.id !== 'string' || !['live', 'manual'].includes(e.versionCheck)) continue
      const action = actionof(e, e.supportUrl)
      if (!action) continue
      if (target === 'board' && !(typeof m.board === 'string' && m.board.trim())) continue
      if (target === 'storage' && !(typeof m.model === 'string' && m.model.trim())) continue
      if ((target === 'gpu' || target === 'network' || target === 'chipset') && !(typeof m.name === 'string' && m.name.trim())) continue
      if (target === 'peripheral' && !(hex4.test(up(m.vid)) && (m.pid ? hex4.test(up(m.pid)) : typeof m.product === 'string' && m.product.trim()))) continue
      const live = e.versionCheck === 'live'
      if (live && !(typeof e.latestVersion === 'string' && strict.test(e.latestVersion))) continue
      const direct = e.directDownloadUrl || e.downloadUrl || null
      if (direct && !httpsurl(direct)) continue
      entries.push({
        id: e.id, category: cat,
        match: { target, board: m.board || null, code: m.code ? up(m.code) : null, model: m.model || null, contains: m.contains === true, vid: m.vid ? up(m.vid) : null, pid: m.pid ? up(m.pid) : null, product: m.product || null, name: m.name || null, vendor: m.vendor || null },
        name: e.model || null, latest: live ? e.latestVersion : null, date: e.releaseDate || null, url: direct, support: action.url, action,
        source: e.source || 'Firmware database', notes: e.note || null,
      })
    }
  }
  const rules = []
  for (const r of Array.isArray(doc.brandRules) ? doc.brandRules : []) {
    if (!r || typeof r.id !== 'string' || !Array.isArray(r.categories) || !r.match || typeof r.match !== 'object') continue
    const action = actionof(r)
    if (!action) continue
    const vids = Array.isArray(r.match.vid) ? r.match.vid.map(up).filter((v) => hex4.test(v)) : []
    let re = null
    if (typeof r.match.name === 'string' && r.match.name.trim()) { try { re = new RegExp(`(^|[^A-Za-z0-9])(${r.match.name})(?![A-Za-z0-9])`, 'i') } catch { continue } }
    if (!vids.length && !re) continue
    const own = r.categories.filter((c) => c in cats)
    rules.push({ id: r.id, brand: label(r.brand), categories: own, targets: [...new Set(own.map((c) => cats[c]))], vids, re, action })
  }
  return { schema: doc.schemaVersion, updated: doc.generatedAt || null, entries, rules }
}
const validateany = (doc) => validatedb(doc) || validatemanifest(doc)

// the database entry for one check, by the same keys the live checks use. peripherals: an exact VID:PID entry wins over
// a VID + product-name one
const norm = (v) => up(v).replace(/^WDC\s+/, '').replace(/\s+/g, ' ')
const word = (hay, needle) => { const h = norm(hay), n = norm(needle); const i = h.indexOf(n); return i >= 0 && !/[A-Z0-9]/.test(h[i - 1] || '') && !/[A-Z0-9]/.test(h[i + n.length] || '') }
function entryfor(manifest, check) {
  if (!manifest || !check) return null
  const list = manifest.entries.filter((e) => e.match.target === check.target)
  if (check.target === 'peripheral') {
    return list.find((e) => e.match.vid === check.vid && e.match.pid && e.match.pid === check.pid)
      || list.find((e) => e.match.vid === check.vid && !e.match.pid && !!check.name && up(check.name).includes(up(e.match.product))) || null
  }
  // adapters: every whole-word match, the most specific (longest) name first, so "RTX 5070" never shadows "RTX 5070 Ti"
  if (check.target === 'gpu' || check.target === 'network') {
    return list.filter((e) => !!check.name && word(check.name, e.match.name) && (!e.match.vendor || word(check.name, e.match.vendor)))
      .sort((a, b) => b.match.name.length - a.match.name.length)[0] || null
  }
  return list.find((e) => {
    const m = e.match
    if (m.target === 'board') return !!check.name && norm(check.name).includes(norm(m.board))
    // a model prefix must end at a word boundary (SN850 never matches an SN850X drive)
    const k = norm(check.key), w = norm(m.model)
    if (m.contains) return !!check.key && k.includes(w)
    return !!check.key && (k === w || (k.startsWith(w) && /^[\s-]/.test(k.slice(w.length))))
  }) || null
}
// tier 4: a brand family rule for the check's category (by USB vendor id or a whole-word name)
function rulefor(manifest, check) {
  if (!manifest || !check || !manifest.rules) return null
  return manifest.rules.find((r) => r.targets.includes(check.target) && ((!!check.vid && r.vids.includes(up(check.vid))) || (!!r.re && r.re.test(String(check.name || ''))))) || null
}

// the typed destination for one check, strict priority:
//   1) live vendor result (MSI / ASUS / SanDisk / LVFS): the exact model page, plus a direct download only for a real update
//   2) exact USB VID:PID entry   3) category + brand + model / board / adapter entry   4) brand family rule
//   then the board's driver page for an onboard radio of an MSI board, then the vendor's support page, else nothing
const directhosts = /^https:\/\/(download\.msi\.com|download\.gigabyte\.com|dlcdnets\.asus\.com|fwupd\.org|cdn\.fwupd\.org)\//
const radio = (c) => c.target === 'peripheral' && /bluetooth|wi-?fi|wireless lan|wlan/i.test(c.name || '')
function resolveaction(c, manifest, boardentry) {
  const e = entryfor(manifest, c)
  let action = e ? e.action : (rulefor(manifest, c) || {}).action || null
  if (!action && radio(c) && boardentry && /^https:\/\/www\.msi\.com\//.test(boardentry.action.url)) {
    action = { kind: 'model-page', label: `${boardentry.name} drivers`, url: `${boardentry.action.url.replace(/#.*$/, '')}#driver` }
  }
  if (!action && c.url && httpsurl(c.url)) action = { kind: 'brand-support', label: c.source || 'Official support page', url: c.url }
  if (!action) return null
  if (c.status === 'update') {
    // the database's download only stands for the same version the check reports as latest
    const direct = [c.url, e && e.latest === c.latest ? e.url : null].find((u) => httpsurl(u) && directhosts.test(u))
    if (direct) return { ...action, kind: 'direct-download', page: action.url, url: direct }
  }
  return action
}

// merge: only checks the live sources could not settle get a database version; every check gets its typed destination.
// a live result is never overridden
function applymanifest(checks, manifest, newer) {
  const boardcheck = checks.find((c) => c.target === 'board')
  const boardentry = manifest && boardcheck ? entryfor(manifest, boardcheck) : null
  return checks.map((c0) => {
    let c = c0
    const e = manifest ? entryfor(manifest, c) : null
    if (e && (c.status === 'manual' || c.status === 'unknown')) {
      if (!e.latest) c = { ...c, status: 'manual', url: e.support, notes: c.notes || e.notes }
      else {
        // compare only versions of the same shape (both numeric-dotted, or both vendor codes); otherwise show it as manual
        const comparable = c.installed && /^[0-9.]+$/.test(c.installed) === /^[0-9.]+$/.test(e.latest)
        const status = comparable ? (newer(e.latest, c.installed) ? 'update' : 'current') : 'manual'
        c = { ...c, latest: e.latest, date: e.date, status, source: `${e.source} via firmware database`, url: (status === 'update' && e.url) || e.support, notes: e.notes || c.notes }
      }
    }
    const action = manifest ? resolveaction(c, manifest, boardentry) : (c.url && httpsurl(c.url) ? { kind: 'brand-support', label: c.source || 'Official support page', url: c.url } : null)
    if (!action) return c
    // a manual or link-only check names its destination as its source
    const source = c.status === 'manual' || c.status === 'unknown' ? action.label : c.source
    return { ...c, action, source, url: action.url }
  })
}

// which of two documents is newer: the higher schema first, then the later generatedAt (YYYY-MM-DD) on a tie
const rank = (d) => (d && Number.isInteger(d.schemaVersion) ? d.schemaVersion : d && d.schema === 1 ? 1 : 0)
const stamp = (d) => (d && typeof (d.generatedAt || d.updated) === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d.generatedAt || d.updated) ? (d.generatedAt || d.updated).slice(0, 10) : '')
function newerdoc(a, b) { return rank(a) !== rank(b) ? rank(a) > rank(b) : stamp(a) > stamp(b) }

// a database source: get() -> validated manifest | null. the remote https copy is preferred (re-fetched after ttl, with
// If-None-Match); the last good remote copy is cached in cachefile; offline or before the first push, the bundled copy
function createmanifestsource({ url = null, fetchimpl, timeoutms = 15000, ttlms = 6 * 60 * 60 * 1000, bundled = null, cachefile = null } = {}) {
  let mem = null, at = 0
  const readjson = (f) => { try { return f && fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null } catch { return null } }
  const fromcache = () => { const c = readjson(cachefile); return c && c.doc ? { doc: c.doc, etag: c.etag || null } : null }
  const load = async () => {
    const cached = fromcache()
    let doc = null, origin = null
    if (url && httpsurl(url) && typeof fetchimpl === 'function') {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutms)
      try {
        const r = await fetchimpl(url, { signal: ctl.signal, headers: { accept: 'application/json', ...(cached && cached.etag ? { 'if-none-match': cached.etag } : {}) } })
        if (r.status === 304 && cached) { doc = cached.doc; origin = 'remote (not modified)' }
        else if (r.ok) {
          const d = await r.json()
          if (validateany(d)) { doc = d; origin = 'remote'; if (cachefile) { try { fs.mkdirSync(path.dirname(cachefile), { recursive: true }); fs.writeFileSync(cachefile, JSON.stringify({ etag: r.headers.get('etag'), doc: d })) } catch { /* cache is optional */ } } }
        }
      } catch { /* offline: fall through */ } finally { clearTimeout(t) }
    }
    if (!doc && cached && validateany(cached.doc)) { doc = cached.doc; origin = 'cached remote copy' }
    // the bundled copy also wins over an older-schema remote one (a newer app ahead of the published manifest)
    const b = readjson(bundled)
    if (validateany(b) && (!doc || newerdoc(b, doc))) { doc = b; origin = 'bundled copy' }
    const v = doc ? validateany(doc) : null
    return v ? { ...v, origin } : null
  }
  const get = () => {
    if (mem && Date.now() - at < ttlms) return mem
    at = Date.now(); mem = load().catch(() => null)
    return mem
  }
  return { get, enabled: !!url || !!bundled }
}

module.exports = { validatemanifest, validatedb, entryfor, rulefor, resolveaction, applymanifest, createmanifestsource, newerdoc }
