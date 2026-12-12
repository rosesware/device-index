// strict publish gate for firmware-db/firmware-db.json. it mirrors validate() in kore/src-tauri/src/feed.rs (the app
// rejects the whole file on any violation), adds a hard size cap below 512 KiB, and refuses an unexpected shrink against
// the last committed version. exit 1 aborts the workflow before anything is committed or deployed.
//
//   node scripts/validate-db.mjs                       validate firmware-db.json against git HEAD
//   node scripts/validate-db.mjs --previous <file>     compare against another earlier copy
import { createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { load } from './lib/sources.mjs'
import { validatepublication, PUBLICATION_FILE } from './lib/publication.mjs'

const here = dirname(fileURLToPath(import.meta.url))
export const LIMIT = 512 * 1024
const CATEGORIES = ['motherboards', 'storage', 'graphics', 'network', 'chipsets', 'lighting', 'peripherals']
const TOP = new Set(['$schema', 'schemaVersion', 'generatedAt', 'brandRules', 'regressionNotices', ...CATEGORIES])
const ENTRY = new Set(['id', 'vendor', 'model', 'match', 'actionKind', 'actionLabel', 'url', 'versionCheck', 'latestVersion', 'releaseDate', 'directDownloadUrl', 'source', 'note'])
const RULE = new Set(['id', 'brand', 'categories', 'match', 'actionKind', 'actionLabel', 'url'])
const NOTICE = new Set(['id', 'vendor', 'affectedVersions', 'title', 'text'])
const ACTIONS = ['web-hub', 'model-page', 'brand-tool', 'brand-support']
const DOWNLOAD_HOSTS = ['download.msi.com', 'download.gigabyte.com', 'dlcdnets.asus.com', 'fwupd.org', 'cdn.fwupd.org']

const str = (s) => typeof s === 'string'
export const clean = (s, max) => str(s) && s.trim() !== '' && s.length <= max && ![...s].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || c === '?' || c === '&') && !s.split(/[^A-Za-z0-9]/).includes('PC')
export const id = (s) => str(s) && /^[a-z0-9-]{1,100}$/.test(s)
export const version = (s) => str(s) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(s)
export const date = (s) => {
  const m = str(s) && /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  return !!m && +m[2] >= 1 && +m[2] <= 12 && +m[3] >= 1 && +m[3] <= 31
}
const hex = (s) => str(s) && /^[0-9A-F]{4}$/.test(s)
const https = (u) => { try { const x = new URL(u); return x.protocol === 'https:' && !!x.hostname && !x.port && !x.username && !x.password ? x : null } catch { return null } }
const action = (k, l, u) => ACTIONS.includes(k) && clean(l, 80) && !!https(u)
const opt = (v, f) => v === undefined || v === null || f(v)

function entryErrors(e, cat) {
  const errs = []
  for (const k of Object.keys(e)) if (!ENTRY.has(k)) errs.push(`unknown field ${k}`)
  const required = cat === 'motherboards' ? 'board' : cat === 'storage' ? 'model' : cat === 'lighting' || cat === 'peripherals' ? 'vid' : 'name'
  const m = e.match && typeof e.match === 'object' && !Array.isArray(e.match) ? e.match : null
  if (!m || !(required in m)) errs.push(`match.${required} missing`)
  else for (const [k, v] of Object.entries(m)) {
    const ok = (cat === 'motherboards' && k === 'code') || ((cat === 'lighting' || cat === 'peripherals') && (k === 'vid' || k === 'pid')) ? hex(v)
      : cat === 'storage' && k === 'contains' ? typeof v === 'boolean'
        : (cat === 'motherboards' && k === 'board') || (cat === 'storage' && k === 'model') || ((cat === 'lighting' || cat === 'peripherals') && k === 'product') || (['graphics', 'network', 'chipsets'].includes(cat) && (k === 'name' || k === 'vendor')) ? clean(v, 200)
          : false
    if (!ok) errs.push(`match.${k} invalid`)
  }
  if (!id(e.id)) errs.push('id invalid')
  if (!clean(e.vendor, 80)) errs.push('vendor invalid')
  if (!clean(e.model, 200)) errs.push('model invalid')
  if (!clean(e.source, 200)) errs.push('source invalid')
  if (!opt(e.note, (s) => clean(s, 400))) errs.push('note invalid')
  if (!action(e.actionKind, e.actionLabel, e.url)) errs.push('action invalid')
  if (!opt(e.releaseDate, date)) errs.push(`releaseDate malformed: ${e.releaseDate}`)
  if (e.versionCheck === 'live') {
    if (!version(e.latestVersion)) errs.push(`latestVersion malformed: ${e.latestVersion}`)
    if (!opt(e.directDownloadUrl, (u) => { const x = https(u); return !!x && DOWNLOAD_HOSTS.includes(x.hostname) })) errs.push('directDownloadUrl host not allowed')
  } else if (e.versionCheck === 'manual') {
    if (e.latestVersion != null || e.directDownloadUrl != null) errs.push('manual entry carries a version or download')
  } else errs.push(`versionCheck invalid: ${e.versionCheck}`)
  return errs
}

// returns a list of problems; empty means kore will accept the file
// the ids a maintainer deliberately turned into support-only entries: a target declared feed "manual" in sources.json. a collector that
// failed or came back empty never produces this declaration, so a live row can not leave through a bad run
export const withdrawn = (targets) => new Set(Object.values(targets).flat().filter((t) => t.feed === 'manual').map((t) => t.id))
export function validate(bytes, previous = null, tracked = null, declared = new Set()) {
  const errs = []
  if (bytes.length >= LIMIT) return [`size ${bytes.length} bytes is not below the ${LIMIT} byte cap`]
  let doc
  try { doc = JSON.parse(bytes.toString('utf8')) } catch (e) { return [`invalid JSON: ${e.message}`] }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return ['top level is not an object']
  for (const k of Object.keys(doc)) if (!TOP.has(k)) errs.push(`unknown top-level key ${k}`)
  if (doc.schemaVersion !== 3) errs.push('schemaVersion is not 3')
  if (!date(doc.generatedAt)) errs.push(`generatedAt malformed: ${doc.generatedAt}`)
  if (doc.$schema !== undefined && !str(doc.$schema)) errs.push('$schema is not a string')
  const ids = new Set()
  const dup = (x) => { if (ids.has(x)) errs.push(`duplicate id ${x}`); ids.add(x) }
  for (const cat of CATEGORIES) {
    if (cat === 'chipsets' && !(cat in doc)) continue
    if (!Array.isArray(doc[cat])) { errs.push(`${cat} is not a list`); continue }
    for (const e of doc[cat]) { for (const x of entryErrors(e || {}, cat)) errs.push(`${cat}/${e && e.id}: ${x}`); dup(e && e.id) }
  }
  if (!Array.isArray(doc.brandRules)) errs.push('brandRules is not a list')
  else for (const r of doc.brandRules) {
    for (const k of Object.keys(r)) if (!RULE.has(k)) errs.push(`rule ${r.id}: unknown field ${k}`)
    const m = r.match && typeof r.match === 'object' ? Object.entries(r.match) : []
    if (!id(r.id) || !clean(r.brand, 80) || !action(r.actionKind, r.actionLabel, r.url) || !Array.isArray(r.categories) || !r.categories.length || r.categories.some((c) => !CATEGORIES.includes(c)) || !m.length
      || m.some(([k, v]) => (k === 'vid' ? !(Array.isArray(v) && v.every(hex)) : k === 'name' ? !(str(v) && v.length > 0 && v.length <= 256) : true))) errs.push(`rule ${r.id}: invalid`)
    dup(r.id)
  }
  if (doc.regressionNotices !== undefined) {
    if (!Array.isArray(doc.regressionNotices)) errs.push('regressionNotices is not a list')
    else for (const n of doc.regressionNotices) {
      if (Object.keys(n).some((k) => !NOTICE.has(k)) || !id(n.id) || !['amd', 'nvidia', 'intel'].includes(n.vendor) || !Array.isArray(n.affectedVersions) || !n.affectedVersions.length || n.affectedVersions.some((v) => !version(v)) || !clean(n.title, 100) || !clean(n.text, 500)) errs.push(`notice ${n.id}: invalid`)
      dup(n.id)
    }
  }
  if (previous && !errs.length) {
    // an entry may only disappear when sources.json no longer tracks it, and a live version may never fall back
    const all = (d) => new Map([...CATEGORIES.flatMap((c) => d[c] || []), ...(d.brandRules || [])].map((e) => [e.id, e]))
    const before = all(previous), after = all(doc)
    for (const [k, e] of before) {
      if (!after.has(k)) { if (!tracked || tracked.has(k)) errs.push(`unexpected shrink: ${k} disappeared`) } else if (e.versionCheck === 'live' && after.get(k).versionCheck !== 'live' && !declared.has(k)) errs.push(`unexpected shrink: ${k} lost its live version`)
    }
    if (doc.generatedAt < previous.generatedAt) errs.push(`generatedAt went backwards (${previous.generatedAt} to ${doc.generatedAt})`)
  }
  return errs
}

// the ASUS release index kore reads: every entry needs its publication and its own evidence, or kore ignores it
export function validateindex(doc) {
  const errs = []
  if (!doc || doc.schemaVersion !== 1 || typeof doc.entries !== 'object' || !doc.entries) return ['asus-releases.json: schemaVersion 1 and entries are required']
  const stamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
  for (const [id, e] of Object.entries(doc.entries)) {
    const bad = !/^[a-z0-9-]{1,100}$/.test(id) || typeof e.model !== 'string' || !e.model || !/^\d{1,12}$/.test(e.version || '') || e.via !== 'asus' || e.official !== true
      || !stamp.test(e.verifiedAt || '') || !stamp.test(e.checkedAt || '') || !['updated', 'unchanged', 'failed'].includes(e.state) || (e.releaseDate != null && !/^\d{4}-\d{2}-\d{2}$/.test(e.releaseDate))
    if (bad) errs.push(`asus-releases.json: ${id} is malformed`)
  }
  return errs
}

// the manifest pins the exact bytes of the index it describes, so a reader never mixes two generations
export function validatemanifest(doc, indexBytes) {
  const errs = []
  const stamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
  if (!doc || doc.schemaVersion !== 1) return ['manifest.json: schemaVersion 1 is required']
  if (!stamp.test(doc.attempt?.at || '') || !['ok', 'partial', 'failed'].includes(doc.attempt?.outcome)) errs.push('manifest.json: attempt is malformed')
  if (doc.success?.at != null && !stamp.test(doc.success.at)) errs.push('manifest.json: success is malformed')
  if (doc.observation?.at != null && !stamp.test(doc.observation.at)) errs.push('manifest.json: observation is malformed')
  if (doc.releases?.file !== 'asus-releases.json' || !/^[0-9a-f]{64}$/.test(doc.releases?.sha256 || '')) errs.push('manifest.json: releases is malformed')
  else if (indexBytes && (doc.releases.bytes !== indexBytes.length || doc.releases.sha256 !== createHash('sha256').update(indexBytes).digest('hex'))) errs.push('manifest.json: releases does not match asus-releases.json')
  return errs
}

function main() {
  const argv = process.argv.slice(2)
  const file = join(here, '..', 'firmware-db', 'firmware-db.json')
  const bytes = readFileSync(file)
  let previous = null
  const pi = argv.indexOf('--previous')
  try {
    previous = pi >= 0 ? JSON.parse(readFileSync(argv[pi + 1], 'utf8')) : JSON.parse(execFileSync('git', ['show', 'HEAD:firmware-db/firmware-db.json'], { cwd: join(here, '..'), stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8'))
  } catch { console.warn('warning: no earlier version to compare against; shrink check skipped') }
  const src = load(join(here, '..', 'sources.json'))
  const tracked = new Set([...Object.values(src.targets).flat().map((t) => t.id), ...src.rules.map((r) => r.id)])
  const errs = validate(bytes, previous, tracked, withdrawn(src.targets))
  const status = join(here, '..', 'firmware-db', 'status.json')
  if (existsSync(status)) { try { JSON.parse(readFileSync(status, 'utf8')) } catch (e) { errs.push(`status.json invalid JSON: ${e.message}`) } }
  // the numbered publication, when there is one, names exactly these catalog and status bytes and never goes back against the committed one
  const pub = join(here, '..', 'firmware-db', PUBLICATION_FILE)
  if (existsSync(pub)) {
    let previousPub = null
    try { previousPub = JSON.parse(execFileSync('git', ['show', `HEAD:firmware-db/${PUBLICATION_FILE}`], { cwd: join(here, '..'), stdio: ['ignore', 'pipe', 'ignore'] }).toString()) } catch { /* the first publication has no earlier one */ }
    try { errs.push(...validatepublication(JSON.parse(readFileSync(pub, 'utf8')), bytes, existsSync(status) ? readFileSync(status) : null, previousPub)) } catch (e) { errs.push(`publication.json invalid JSON: ${e.message}`) }
  }
  const asus = join(here, '..', 'firmware-db', 'asus-releases.json')
  if (existsSync(asus)) { try { errs.push(...validateindex(JSON.parse(readFileSync(asus, 'utf8')))) } catch (e) { errs.push(`asus-releases.json invalid JSON: ${e.message}`) } }
  const manifest = join(here, '..', 'firmware-db', 'manifest.json')
  if (existsSync(manifest)) { try { errs.push(...validatemanifest(JSON.parse(readFileSync(manifest, 'utf8')), existsSync(asus) ? readFileSync(asus) : null)) } catch (e) { errs.push(`manifest.json invalid JSON: ${e.message}`) } }
  if (errs.length) { for (const e of errs) console.error(`invalid: ${e}`); console.error('firmware-db.json rejected; do not publish'); process.exit(1) }
  const doc = JSON.parse(bytes)
  const n = CATEGORIES.reduce((a, c) => a + (doc[c] || []).length, 0)
  console.log(`ok: ${n} entries, ${doc.brandRules.length} brand rules, ${bytes.length} bytes (${(bytes.length / 1024).toFixed(1)} KiB of the ${LIMIT / 1024} KiB cap)`)
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main()
