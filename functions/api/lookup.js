// GET /api/lookup: bounded, read-only lookups over the synced feed (kore_public_updates) and the one-time snapshot tables.
//   ?q=<model or term>            feed rows, ASUS publications and catalog labels that contain the term
//   ?bus=pci|usb&vid=<hex>[&pid=<hex>]   hardware ids
//   ?brand=<name>                 brand routes and feed rows that mention the brand
// exactly one mode per request; limit is 1..50 (default 20). a snapshot table that is not imported yet is skipped and
// snapshotReady is false; the feed view missing sets liveReady false. nothing is ever written.
import { json, fail, notGet, select, contains, prefix } from '../_lib/api.js'

export const MAXLIMIT = 50
const TEXT = /^[\p{L}\p{N} ._/+()#-]+$/u
const HEX4 = /^[0-9A-Fa-f]{4}$/
const text = (v, min, max) => (typeof v === 'string' && v.trim().length >= min && v.trim().length <= max && TEXT.test(v.trim()) ? v.trim() : null)

// a feed payload is JSON written by the collector; only these plain fields leave the API, and only https links
const https = (u) => (typeof u === 'string' && /^https:\/\/[^\s]+$/.test(u) ? u : null)
export function feedrow(r) {
  let p = null
  try { p = JSON.parse(r.payload) } catch { /* unreadable payload: identity only */ }
  p = p && typeof p === 'object' ? p : {}
  return { source: r.source, item: r.item, verifiedAt: r.verified_at, model: p.model ?? null, vendor: p.vendor ?? null, type: p.type ?? null, version: p.version ?? null, releaseDate: p.release_date ?? null, sourceUrl: https(p.source_url), artifactUrl: https(p.artifact_url) }
}

export function parse(url) {
  const sp = url.searchParams
  const modes = ['q', 'bus', 'brand'].filter((k) => sp.has(k) || (k === 'bus' && (sp.has('vid') || sp.has('pid'))))
  if (modes.length !== 1) return { error: 'use exactly one of q, bus with vid, or brand' }
  let limit = 20
  if (sp.has('limit')) {
    const l = sp.get('limit')
    if (!/^\d{1,3}$/.test(l) || +l < 1 || +l > MAXLIMIT) return { error: `limit must be 1 to ${MAXLIMIT}` }
    limit = +l
  }
  if (modes[0] === 'q') { const q = text(sp.get('q'), 2, 64); return q ? { mode: 'q', q, limit } : { error: 'q must be 2 to 64 letters, digits or . _ / + ( ) # -' } }
  if (modes[0] === 'brand') { const b = text(sp.get('brand'), 2, 48); return b ? { mode: 'brand', brand: b, limit } : { error: 'brand must be 2 to 48 letters, digits or . _ / + ( ) # -' } }
  const bus = sp.get('bus'), vid = sp.get('vid'), pid = sp.get('pid')
  if (bus !== 'pci' && bus !== 'usb') return { error: 'bus must be pci or usb' }
  if (!vid || !HEX4.test(vid)) return { error: 'vid must be 4 hex digits' }
  if (pid !== null && !HEX4.test(pid)) return { error: 'pid must be 4 hex digits' }
  return { mode: 'id', bus, vid: vid.toUpperCase(), pid: pid ? pid.toUpperCase() : null, limit }
}

const LIKE = " ESCAPE '\\'"
const FEED = 'SELECT source, item, payload, verified_at FROM kore_public_updates'
export function plan(a) {
  if (a.mode === 'q') return {
    updates: [FEED + ' WHERE payload LIKE ?1' + LIKE + ' ORDER BY verified_at DESC, source, item LIMIT ?2', [contains(a.q), a.limit], 'live'],
    asus: ['SELECT model, group_name, title, version, release_date, channel_hint, landing_url, artifact_url FROM asus_publications WHERE model LIKE ?1' + LIKE + ' ORDER BY release_date DESC, model LIMIT ?2', [contains(a.q), a.limit], 'snap'],
    catalog: ['SELECT source_id, category, brand_or_store, label, product_or_source_url FROM catalog_observations WHERE label LIKE ?1' + LIKE + ' ORDER BY label LIMIT ?2', [prefix(a.q), a.limit], 'snap'],
  }
  if (a.mode === 'brand') return {
    routes: ['SELECT category, brand_or_source, method, landing_url FROM routes WHERE brand_or_source LIKE ?1' + LIKE + ' ORDER BY category, brand_or_source LIMIT ?2', [contains(a.brand), a.limit], 'snap'],
    updates: [FEED + ' WHERE payload LIKE ?1' + LIKE + ' ORDER BY verified_at DESC, source, item LIMIT ?2', [contains(a.brand), a.limit], 'live'],
  }
  return {
    hardwareIds: ['SELECT bus, vendor_id, product_id, subvendor_id, subproduct_or_interface, label FROM hardware_ids WHERE bus = ?1 AND vendor_id = ?2 AND (?3 IS NULL OR product_id = ?3) ORDER BY product_id, subvendor_id, subproduct_or_interface LIMIT ?4', [a.bus, a.vid, a.pid, a.limit], 'snap'],
  }
}

export async function onRequest({ request, env }) {
  const bad = notGet(request)
  if (bad) return bad
  let url
  try { url = new URL(request.url) } catch { return fail(400, 'bad request') }
  const a = parse(url)
  if (a.error) return fail(400, a.error)
  if (!env || !env.DB) return fail(503, 'database not configured')
  const results = {}
  let snapshotReady = true, liveReady = true
  try {
    for (const [name, [sql, params, kind]] of Object.entries(plan(a))) {
      const r = await select(env.DB, sql, params)
      if (r.absent) { if (kind === 'snap') snapshotReady = false; else liveReady = false; results[name] = []; continue }
      results[name] = name === 'updates' ? r.rows.map(feedrow) : r.rows
    }
  } catch {
    return fail(500, 'query failed')
  }
  return json({ ok: true, mode: a.mode, limit: a.limit, snapshotReady, liveReady, results })
}
