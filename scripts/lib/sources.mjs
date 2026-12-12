// expands sources.json into the updater's target list. each category holds vendor groups; an entry needs only what
// its vendor group cannot derive. vendor groups with a known shape (msi, asus, gigabyte and asrock boards, amd and
// nvidia graphics, amd and intel chipsets) fill id, match, feed and destination from the model name; any other group
// takes explicit fields. a board may add "fallbacks" (feeds tried in order after its own) and "firmwatch" (its FirmWatch
// page slug, derived as <vendor>-<model> when omitted); msi boards fall back to firmwatch, gigabyte boards read it directly. unknown categories, vendors or feeds are refused so a typo never ships silently.
import { readFileSync } from 'node:fs'

export const CATEGORIES = ['motherboards', 'storage', 'graphics', 'network', 'chipsets', 'lighting', 'peripherals']
export const FEEDS = ['msi', 'asus', 'amd', 'nvidia', 'sandisk', 'lvfs', 'firmwatch', 'flashmyboard', 'manual']
const ACTIONS = ['web-hub', 'model-page', 'brand-tool', 'brand-support']
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
const dash = (s) => s.trim().replace(/\s+/g, '-')

export function expand(src) {
  const pages = src.pages || {}
  const vendors = src.vendors || {}
  const url = (u) => {
    if (typeof u !== 'string') throw new Error(`url missing: ${JSON.stringify(u)}`)
    if (!u.startsWith('@')) return u
    if (!pages[u.slice(1)]) throw new Error(`unknown page ${u}`)
    return pages[u.slice(1)]
  }
  const action = (a) => {
    if (!a || !ACTIONS.includes(a.kind) || !a.label) throw new Error(`bad action ${JSON.stringify(a)}`)
    return { kind: a.kind, label: a.label, url: url(a.url) }
  }
  const shapes = {
    motherboards: {
      msi: (e) => ({ id: `msi-${slug(e.model)}`, match: { board: e.model, ...(e.code ? { code: e.code } : {}) }, feed: 'msi', fallbacks: ['firmwatch', 'flashmyboard'], firmwatch: `msi-${slug(e.model)}`, flashmyboard: `MSI_${e.model.trim().replace(/\s+/g, '_')}`, slug: e.slug || dash(e.model),
        action: { kind: 'model-page', label: `${e.model} BIOS`, url: `https://www.msi.com/Motherboard/${e.slug || dash(e.model)}/support#bios` } }),
      asus: (e) => ({ id: `asus-${slug(e.model)}`, match: { board: e.model }, feed: 'asus', action: { kind: 'model-page', label: `${e.model} BIOS`, url: e.url } }),
      gigabyte: (e) => ({ id: `gigabyte-${slug(e.model)}`, match: { board: e.model }, feed: 'firmwatch', firmwatch: `gigabyte-${slug(e.model)}`, action: { kind: 'model-page', label: `${e.model} BIOS`, url: e.url } }),
      asrock: (e) => ({ id: `asrock-${slug(e.model)}`, match: { board: e.model }, feed: 'manual', action: { kind: 'model-page', label: `${e.model} BIOS`, url: e.url } }),
    },
    graphics: {
      amd: (e) => ({ id: slug(e.model), match: { name: e.model.replace(/^AMD\s+/, '') }, feed: 'amd',
        action: { kind: 'model-page', label: `${e.model.replace(/^AMD\s+Radeon\s+/, '')} drivers`, url: `https://www.amd.com/en/support/downloads/drivers.html/graphics/radeon-rx/${e.series}/${slug(e.model)}.html` } }),
      nvidia: (e) => ({ id: slug(e.model), match: { name: e.model.replace(/^NVIDIA\s+/, '') }, feed: 'nvidia', action: { kind: 'model-page', label: 'GeForce Game Ready drivers', url: url('@geforce') } }),
    },
    chipsets: {
      amd: (e) => ({ id: `amd-${slug(e.name)}-chipset`, model: `AMD ${e.name} chipset`, match: { vendor: 'AMD', name: e.name }, feed: 'manual',
        action: { kind: 'model-page', label: `AMD ${e.name} chipset drivers`, url: `https://www.amd.com/en/support/downloads/drivers.html/chipsets/am5/${slug(e.name)}.html` } }),
      intel: (e) => ({ id: `intel-${e.series}-series-chipset`, model: `Intel ${e.series} Series chipset`, match: { vendor: 'Intel', name: `${e.series} Series` }, feed: 'manual',
        action: { kind: 'model-page', label: 'Intel Chipset INF Utility', url: url('@intelchipset') } }),
    },
  }
  const defaultmatch = { motherboards: (m) => ({ board: m }), storage: (m) => ({ model: m }), graphics: (m) => ({ name: m }), network: (m) => ({ name: m }) }
  const targets = {}
  const ids = new Set()
  for (const cat of Object.keys(src)) if (!['$comment', 'pages', 'vendors', 'challengedHosts', 'brandRules', ...CATEGORIES].includes(cat)) throw new Error(`unknown section ${cat}`)
  for (const cat of CATEGORIES) {
    targets[cat] = []
    for (const [vkey, list] of Object.entries(src[cat] || {})) {
      if (!vendors[vkey]) throw new Error(`unknown vendor ${vkey} in ${cat}; add it to vendors`)
      if (!Array.isArray(list)) throw new Error(`${cat}.${vkey} must be a list`)
      for (const e of list) {
        const shaped = shapes[cat]?.[vkey] ? shapes[cat][vkey](e) : {}
        const model = e.model || shaped.model
        const t = {
          id: e.id || shaped.id || `${vkey}-${slug(model)}`,
          vendor: e.vendor || vendors[vkey],
          model,
          match: e.match || shaped.match || defaultmatch[cat]?.(model),
          feed: e.feed || shaped.feed || 'manual',
          action: action(e.action || shaped.action),
          ...(shaped.slug ? { slug: shaped.slug } : {}),
          ...((e.fallbacks || shaped.fallbacks) ? { fallbacks: e.fallbacks || shaped.fallbacks } : {}),
          ...((e.firmwatch || shaped.firmwatch) ? { firmwatch: e.firmwatch || shaped.firmwatch } : {}),
          ...((e.flashmyboard || shaped.flashmyboard) ? { flashmyboard: e.flashmyboard || shaped.flashmyboard } : {}),
          // a Gigabyte board lists its BIOS per PCB revision, and the tracker lists a board once: "archive" is the file code of the one revision's archive
          // (the 8arpl105 of mb_bios_..._8arpl105_f42e.zip) a release must carry to be taken for this entry
          ...(e.archive ? { archive: String(e.archive) } : {}),
        }
        for (const f of t.fallbacks || []) if (!FEEDS.includes(f) || f === 'manual') throw new Error(`${t.id}: unknown fallback feed ${f}`)
        if (!t.model || !t.match) throw new Error(`${cat}.${vkey}: model and match are required (${JSON.stringify(e)})`)
        if (!FEEDS.includes(t.feed)) throw new Error(`${t.id}: unknown feed ${t.feed}`)
        if (ids.has(t.id)) throw new Error(`duplicate id ${t.id}`)
        ids.add(t.id)
        targets[cat].push(t)
      }
    }
  }
  const rules = (src.brandRules || []).map((r) => {
    if (ids.has(r.id)) throw new Error(`duplicate id ${r.id}`)
    ids.add(r.id)
    return { id: r.id, brand: r.brand, categories: r.categories, match: r.match, action: action(r.action) }
  })
  return { targets, rules, challenged: new Set(src.challengedHosts || []) }
}

export function load(file) {
  return expand(JSON.parse(readFileSync(file, 'utf8')))
}
