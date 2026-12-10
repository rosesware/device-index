// proposes MSI boards for sources.json from the public trackers. read-only: it prints a report and never edits a file.
//   node scripts/msi-discover.mjs "PRO B650M-A WIFI" "MAG B650M MORTAR WIFI" ...
//   node scripts/msi-discover.mjs --from-sitemap "B650M|X870" --limit 8     candidates from the FlashMyBoard sitemap, read once
// requests are spaced and bounded; a 429 stops the run. a proposal is admissible only when both trackers agree (see lib/msi-discovery.mjs)
import { readFileSync } from 'node:fs'
import { discover, admissible } from './lib/msi-discovery.mjs'
import { sitemapslugs } from './update-firmware-db.mjs'

const ua = 'device-index-updater/1.0 (firmware metadata check; read-only)'
const gap = 1200
let last = 0, count = 0
async function get(url) {
  const wait = Math.max(0, last + gap - Date.now()); if (wait) await new Promise((r) => setTimeout(r, wait)); last = Date.now(); count++
  try { const r = await fetch(url, { headers: { 'user-agent': ua }, signal: AbortSignal.timeout(25000) }); if (/[?&]rate-limit=true/.test(r.url)) return { ok: false, status: 429, text: '' }
    return { ok: r.ok, status: r.status, text: r.ok ? await r.text() : '' } } catch { return { ok: false, status: null, text: '' } }
}
const args = process.argv.slice(2)
let names = args.filter((a) => !a.startsWith('--'))
const at = args.indexOf('--from-sitemap')
if (at >= 0) {
  const pattern = new RegExp(args[at + 1], 'i'), limit = Number(args[args.indexOf('--limit') + 1]) || 8
  const slugs = sitemapslugs((await get('https://flashmyboard.com/sitemap.xml')).text)
  names = [...(slugs || [])].filter((s) => s.startsWith('MSI_') && pattern.test(s)).slice(0, limit).map((s) => s.slice(4).replace(/_/g, ' '))
}
const t0 = Date.now()
const known = {}
for (const e of JSON.parse(readFileSync(new URL('../sources.json', import.meta.url), 'utf8')).motherboards.msi) if (e.code) known[e.model] = e.code
const rows = await discover(names, get, known)
for (const r of rows) {
  const dash = r.model.trim().replace(/\s+/g, '-')
  const note = r.sharedWith ? `  (code shared with ${r.sharedWith.join(', ')})` : r.supportslug && r.supportslug !== dash ? `  (support slug ${r.supportslug})` : (r.verdict === 'corroborated' || r.verdict === 'code-only') && !r.supportslug ? '  (no support page named)' : ''
  console.log(`${r.verdict.padEnd(13)} ${(r.code || '-').padEnd(5)} ${r.model}${note}`)
}
console.log(`${rows.filter(admissible).length} of ${rows.length} admissible; ${count} requests; ${((Date.now() - t0) / 1000).toFixed(1)} s`)
