// GET /api/health: D1 connectivity and which sync / snapshot tables exist. no counts, no errors, no secrets.
import { json, fail, notGet, select } from '../_lib/api.js'

export const LIVE = ['kore_feed', 'kore_feed_row', 'kore_public_updates']
export const SNAPSHOT = ['routes', 'hardware_classes', 'catalog_observations', 'url_checks', 'hardware_ids', 'peripheral_publications', 'lvfs_components', 'lvfs_guids', 'lvfs_releases', 'asus_publications', 'asus_lookups', 'model_support']

export async function onRequest({ request, env }) {
  const bad = notGet(request)
  if (bad) return bad
  if (!env || !env.DB) return fail(503, 'database not configured')
  try {
    const ping = await select(env.DB, 'SELECT 1 AS ok')
    if (!ping.rows.length) return fail(503, 'database unavailable')
    const names = [...LIVE, ...SNAPSHOT]
    const found = await select(env.DB, `SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name IN (${names.map(() => '?').join(',')})`, names)
    const have = new Set(found.rows.map((r) => r.name))
    const tables = Object.fromEntries(names.map((n) => [n, have.has(n)]))
    return json({ ok: true, d1: true, liveReady: LIVE.every((n) => have.has(n)), snapshotReady: SNAPSHOT.every((n) => have.has(n)), tables })
  } catch {
    return fail(503, 'database unavailable')
  }
}
