// shared helpers for the read-only /api/* Pages Functions. every query is a prepared, parameterised SELECT; user text only
// ever reaches SQL as a bound value. this file exports no onRequest handler, so it is not a route.
export const HEADERS_OK = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' }
export const HEADERS_ERR = { ...HEADERS_OK, 'cache-control': 'no-store' }

export const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { ...(status === 200 ? HEADERS_OK : HEADERS_ERR), ...extra } })
export const fail = (status, error, extra = {}) => json({ ok: false, error }, status, extra)
export const notGet = (request) => (request.method === 'GET' ? null : fail(405, 'method not allowed', { allow: 'GET' }))

const missing = (e) => /no such (table|view)/i.test(String((e && e.message) || e))
// runs one prepared SELECT. returns { rows } or { absent: true } when the table or view does not exist yet; anything else throws
export async function select(db, sql, params = []) {
  try {
    const r = await db.prepare(sql).bind(...params).all()
    return { rows: (r && r.results) || [] }
  } catch (e) {
    if (missing(e)) return { absent: true, rows: [] }
    throw e
  }
}
// a LIKE pattern that matches the text literally (used with ESCAPE '\')
export const contains = (s) => '%' + s.replace(/[\\%_]/g, '\\$&') + '%'
export const prefix = (s) => s.replace(/[\\%_]/g, '\\$&') + '%'
