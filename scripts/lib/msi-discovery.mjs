// reusable MSI board identity check. the FlashMyBoard sitemap only lists model names; it proves nothing about a board's MSI code or about which
// marketed variants share a release. this reads the two public trackers for each candidate and says whether the identity is established well
// enough to admit the board to sources.json:
//   corroborated  both trackers name exactly this board, carry the same MSI code (the 4-character board id inside the version, 7D77v1T4) and the
//                 same version
//   code-only     both name the board and agree on the code, but one lags on the version
//   single        only one tracker answers: a code seen once is not corroborated
//   conflict      the trackers disagree on the code
//   absent        neither tracker lists the board
// a code carried by two different marketed names in one batch (WIFI and non-WIFI share 7D77 on a tracker) is "shared": a shared code is not
// proof the variants can use one release, so neither is admitted. nothing here is official, and nothing is written: the output is a proposal
import { norm } from '../update-firmware-db.mjs'

export const codeof = (version) => (/^([0-9A-Z]{4})v[0-9A-Za-z]+$/.exec(String(version || '').trim()) || [])[1] || null

// the official support page of exactly this model, as the tracker page names it: its own link, never a guess built from the name
const supportslug = (html, model) => {
  for (const m of String(html || '').matchAll(/https:\/\/www\.msi\.com\/Motherboard\/([A-Za-z0-9._-]+)\/support/g)) if (norm(m[1]) === norm(model)) return m[1]
  return null
}
// the structured data of one tracker page, accepted only for exactly this model name
function facts(html, model, kind) {
  for (const m of String(html || '').matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try {
      const j = JSON.parse(m[1])
      if (!j || j['@type'] !== 'SoftwareApplication') continue
      const name = kind === 'flashmyboard' ? String(j.name || '').replace(/\s+BIOS$/i, '') : j.about && j.about.name
      if (norm(name) !== norm(model)) return { seen: 'other-name' }
      const code = codeof(j.softwareVersion)
      return code && /^\d{4}-\d{2}-\d{2}$/.test(j.datePublished || '') ? { seen: 'ok', code, version: j.softwareVersion, date: j.datePublished, ...(kind === 'firmwatch' ? { supportslug: supportslug(html, model) } : {}) } : { seen: 'unreadable' }
    } catch { /* next block */ }
  }
  return { seen: 'none' }
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
export const trackerpages = (model) => ({ flashmyboard: `https://flashmyboard.com/mb/MSI_${model.trim().replace(/\s+/g, '_')}`, firmwatch: `https://firmwatch.io/motherboards/msi/msi-${slug(model)}` })

// get(url) -> { ok, status, text } is injected, so the run is bounded and testable; a 429 ends the run (the caller never retries a rate limit)
export async function discover(models, get, known = {}) {
  const out = []
  let limited = false
  for (const model of models) {
    if (limited) { out.push({ model, verdict: 'not-attempted', reason: 'a tracker rate-limited this run' }); continue }
    const pages = trackerpages(model)
    const seen = {}
    for (const kind of ['flashmyboard', 'firmwatch']) {
      const r = await get(pages[kind])
      if (r.status === 429) { limited = true; seen[kind] = { seen: 'rate-limited' }; break }
      seen[kind] = r.ok ? facts(r.text, model, kind) : { seen: 'unreachable', status: r.status }
    }
    const a = seen.flashmyboard || { seen: 'none' }, b = seen.firmwatch || { seen: 'none' }
    let verdict
    if (a.seen === 'ok' && b.seen === 'ok') verdict = a.code !== b.code ? 'conflict' : a.version === b.version ? 'corroborated' : 'code-only'
    else if (a.seen === 'ok' || b.seen === 'ok') verdict = 'single'
    else verdict = 'absent'
    const code = verdict === 'corroborated' || verdict === 'code-only' ? a.code : null
    out.push({ model, verdict, code, seencode: a.code || b.code || null, supportslug: b.supportslug || null, flashmyboard: a, firmwatch: b })
  }
  // a code shared by two marketed names admits neither, unless a curated mapping already ties the code to one of them: then the other is refused.
  // single-source sightings count, so a sibling seen once cannot slip past
  const byCode = new Map()
  for (const o of out) if (o.seencode) byCode.set(o.seencode, [...(byCode.get(o.seencode) || []), o.model])
  for (const [m, c] of Object.entries(known)) byCode.set(c, [...new Set([...(byCode.get(c) || []), m])])
  for (const o of out) {
    const same = o.seencode ? byCode.get(o.seencode).filter((m) => m !== o.model) : []
    const owner = o.seencode && Object.entries(known).find(([, c]) => c === o.seencode)
    if (owner && owner[0] !== o.model) { o.verdict = 'shared-code'; o.code = null; o.sharedWith = [owner[0]] }
    else if (!owner && same.length) { o.verdict = 'shared-code'; o.code = null; o.sharedWith = same }
  }
  return out
}
// admitted only with a corroborated code and the support page the tracker names for this exact model
export const admissible = (o) => (o.verdict === 'corroborated' || o.verdict === 'code-only') && !!o.supportslug
