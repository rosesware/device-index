// publication.json: the numbered publication of the catalog. firmware-db.json is ordered by day only and its schema is strict, so a second
// publication on the same day, a correction or a withdrawal could not be told from an older deployment. this small document carries what the
// catalog can not: a sequence number, the exact bytes (length and sha-256) of the catalog and of the status document that belong together,
// and the UTC time of the publication (informative only: the sequence orders, never the clock). it has one writer, the daily workflow
// (concurrency group firmware-db), which computes the next sequence from the committed document; a second writer would fail the push.
import { createHash } from 'node:crypto'

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
export const PUBLICATION_FILE = 'publication.json'

const pin = (file, bytes) => ({ file, sha256: sha256(bytes), bytes: bytes.length })

// the document for these exact bytes. the previous document is returned unchanged when nothing it describes changed, so a quiet run
// never starts a new publication (and never makes a client fetch anything)
export function publication(previous, catalog, status, at) {
  const doc = JSON.parse(catalog)
  const c = { ...pin('firmware-db.json', catalog), generatedAt: doc.generatedAt }
  const s = status ? pin('status.json', status) : null
  if (previous && previous.catalog?.sha256 === c.sha256 && (previous.status?.sha256 ?? null) === (s ? s.sha256 : null)) return previous
  return { schemaVersion: 1, sequence: (Number.isInteger(previous?.sequence) ? previous.sequence : 0) + 1, publishedAt: at, catalog: c, ...(s ? { status: s } : {}) }
}

export const encode = (doc) => JSON.stringify(doc, null, 2) + '\n'

// what the publish gate checks: the document is well formed, names exactly the bytes about to ship, and never goes back against the committed one
export function validatepublication(doc, catalog, status, previous = null) {
  const errs = []
  const stamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
  const hex = /^[0-9a-f]{64}$/
  if (!doc || doc.schemaVersion !== 1) return ['publication.json: schemaVersion 1 is required']
  if (!Number.isInteger(doc.sequence) || doc.sequence < 1) errs.push('publication.json: sequence must be a positive integer')
  if (!stamp.test(doc.publishedAt || '')) errs.push('publication.json: publishedAt is malformed')
  const c = doc.catalog
  if (!c || c.file !== 'firmware-db.json' || !hex.test(c.sha256 || '') || !Number.isInteger(c.bytes)) errs.push('publication.json: catalog is malformed')
  else if (catalog && (c.bytes !== catalog.length || c.sha256 !== sha256(catalog))) errs.push('publication.json: catalog does not match firmware-db.json')
  else if (catalog && c.generatedAt !== JSON.parse(catalog).generatedAt) errs.push('publication.json: catalog day does not match firmware-db.json')
  if (doc.status != null) {
    const s = doc.status
    if (s.file !== 'status.json' || !hex.test(s.sha256 || '') || !Number.isInteger(s.bytes)) errs.push('publication.json: status is malformed')
    else if (status && (s.bytes !== status.length || s.sha256 !== sha256(status))) errs.push('publication.json: status does not match status.json')
  }
  if (previous && !errs.length) {
    if (doc.sequence < previous.sequence) errs.push(`publication.json: sequence went backwards (${previous.sequence} to ${doc.sequence})`)
    else if (doc.sequence === previous.sequence && JSON.stringify(doc) !== JSON.stringify(previous)) errs.push('publication.json: two different publications share one sequence')
  }
  return errs
}
