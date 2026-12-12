// read-only BIOS and hardware firmware check for the Hardware page. it never uses the Windows Update catalog (that check
// lives in desktop/os-update-check.cjs and belongs to the Operating system section only).
// - installed versions are read from the hardware itself by one non-elevated powershell: SMBIOS BIOS version and date,
//   board maker and product, each disk's firmware revision, and the NVMe controllers' PCI ids. USB bcdDevice revisions come
//   from the peripheral probe.
// - latest versions come from official sources, each adapter isolated with its own timeout:
//   motherboard BIOS: MSI support API, ASUS support API; Gigabyte and ASRock get their official support page (manual check).
//   NVMe / SSD: the WD Dashboard firmware catalog for WD and SanDisk drives, plus LVFS (fwupd.org) by NVMe PCI ids.
//   USB peripherals: LVFS by USB VID:PID; otherwise the vendor's official download page (manual check).
// - an update is reported only when the newest release parses in the vendor's own version format and is strictly newer than
//   the installed version. anything unreadable or unreachable becomes a quiet "manual" or "unknown" status, never an error.
// it never downloads or installs firmware. cached for the session. ZURUS_TEST_FIRMWARE_FIXTURE=1 returns labelled samples.
'use strict'
const { applymanifest } = require('./firmware-manifest.cjs')
const { execFile } = require('node:child_process')
const crypto = require('node:crypto')
const path = require('node:path')
const zlib = require('node:zlib')

const lvfsurl = 'https://cdn.fwupd.org/downloads/firmware.xml.zst'
// the Dashboard firmware catalog, now served by SanDisk (the old wdc.com host fails TLS validation and is not used)
const wdurl = 'https://sddashboarddownloads.sandisk.com/wdDashboard/config/devices/lista_devices.xml'

// fwupd instance-id GUID: RFC 4122 v5 (SHA-1) in the 6ba7b810-9dad-11d1-80b4-00c04fd430c8 namespace
const ns = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex')
function guidof(text) {
  const h = crypto.createHash('sha1').update(ns).update(Buffer.from(text, 'utf8')).digest()
  h[6] = (h[6] & 0x0f) | 0x50
  h[8] = (h[8] & 0x3f) | 0x80
  const x = h.subarray(0, 16).toString('hex')
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`
}

// a USB bcdDevice revision (4 hex digits) as the version string fwupd shows for the format, or null when not comparable
function revversion(rev, format) {
  if (!/^[0-9A-F]{4}$/i.test(rev || '')) return null
  const n = parseInt(rev, 16)
  if (format === 'bcd') return `${parseInt(rev.slice(0, 2), 10)}.${parseInt(rev.slice(2), 10)}`
  if (format === 'pair') return `${n >> 8}.${n & 0xff}`
  if (format === 'plain' || format === 'number') return String(n)
  return null
}
const parts = (v) => String(v).split('.').map((p) => parseInt(p, 10))
function newer(a, b) {
  const x = parts(a), y = parts(b)
  if (x.some(Number.isNaN) || y.some(Number.isNaN)) return false
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0 }
  return false
}

// MSI BIOS versions: "1.T3" (SMBIOS "E7D77AMS.1T3", download "7D77v1T3"). major number, then a two- or three-character revision (1.T3, 1.A93, 1.T10)
function msiversion(v) {
  const s = String(v || '').trim().toUpperCase()
  const m = /^(\d+)\.([0-9A-Z]{2,3})$/.exec(s) || /^[0-9A-Z]{4}V(\d)([0-9A-Z]{2,3})$/.exec(s) || /^E[0-9A-Z]{4}[A-Z]{3}\.(\d)([0-9A-Z]{2,3})$/.exec(s)
  return m ? `${parseInt(m[1], 10)}.${m[2]}` : null
}
// the one MSI ordering, the same as the app's cmpversion (kore/src/state/diagnostics.ts) and checked against the same vectors:
// 1 a is newer, -1 older, 0 the same release, null when the ordering is not established. the major number orders first; inside a revision the
// letters and numbers must sit in the same places, a number is compared as a number (T9 before T10), one letter orders against another
// one letter only when both revisions have the same length (T3 before U1; A94 and T3 are not ordered), and a longer letter run
// (AAA, AAB) or digits against letters (A94 and AAA) is never ordered by text
function msicmp(a, b) {
  const x = msiversion(a), y = msiversion(b)
  if (!x || !y) return null
  if (x === y) return 0
  const [xa, xb] = x.split('.'), [ya, yb] = y.split('.')
  if (+xa !== +ya) return +xa > +ya ? 1 : -1
  const tok = (r) => r.match(/\d+|[A-Z]+/g) || []
  const p = tok(xb), q = tok(yb), n = Math.min(p.length, q.length)
  for (let i = 0; i < n; i++) if (/^\d/.test(p[i]) !== /^\d/.test(q[i])) return null
  for (let i = 0; i < n; i++) {
    if (/^\d/.test(p[i])) { const d = BigInt(p[i]) - BigInt(q[i]); if (d) return d < 0n ? -1 : 1 }
    else if (p[i] !== q[i]) return p[i].length === 1 && q[i].length === 1 && xb.length === yb.length ? (p[i] < q[i] ? -1 : 1) : null
  }
  const rest = p.length > q.length ? p.slice(n) : q.slice(n)
  if (rest.every((t) => /^0+$/.test(t))) return 0
  return p.length > q.length ? 1 : -1
}
const msinewer = (a, b) => msicmp(a, b) === 1
// ASUS BIOS versions are plain integers ("4004")
const asusnewer = (a, b) => /^\d+$/.test(String(a)) && /^\d+$/.test(String(b)) && parseInt(a, 10) > parseInt(b, 10)
// drive firmware like "731100WD": same suffix, numeric prefix compared; anything else is not comparable
function drivenewer(a, b) {
  const x = /^(\d+)([A-Z]*)$/i.exec(String(a || '').trim()), y = /^(\d+)([A-Z]*)$/i.exec(String(b || '').trim())
  return !!x && !!y && x[2].toUpperCase() === y[2].toUpperCase() && x[1].length === y[1].length && parseInt(x[1], 10) > parseInt(y[1], 10)
}

// the board's vendor family from its SMBIOS maker
function boardvendor(maker) {
  const m = String(maker || '')
  return /micro-?star|\bmsi\b/i.test(m) ? 'msi' : /asus/i.test(m) ? 'asus' : /gigabyte/i.test(m) ? 'gigabyte' : /asrock/i.test(m) ? 'asrock' : null
}
// "PRO B650M-A WIFI (MS-7D77)" -> { name: "PRO B650M-A WIFI", code: "7D77" }
function boardname(product) {
  const p = String(product || '').trim()
  const code = (/\(MS-([0-9A-Z]{4})\)/i.exec(p) || [])[1] || null
  return { name: p.replace(/\s*\([^)]*\)\s*$/, '').trim(), code: code ? code.toUpperCase() : null }
}

// MSI support API reply -> { stable, beta } (each { version, date, url, notes } or null). releases for another board code
// are refused, so a wrong slug can never produce a false update
function msireleases(reply, code) {
  const d = reply && reply.result && reply.result.downloads
  if (!d || typeof d !== 'object') return { stable: null, beta: null }
  const list = []
  for (const [k, v] of Object.entries(d)) {
    if (!/bios/i.test(k) || !Array.isArray(v)) continue
    for (const f of v) {
      const raw = String(f.download_version || '')
      if (code && !raw.toUpperCase().startsWith(code)) continue
      const version = msiversion(raw.replace(/\(.*$/, ''))
      if (!version) continue
      const beta = /beta/i.test(`${raw} ${f.download_title || ''} ${f.download_note || ''}`)
      list.push({ version, beta, date: f.download_release || null, url: /^https:\/\//.test(f.download_url || '') ? f.download_url : null, notes: String(f.download_description || '').trim() || null })
    }
  }
  // the newest of the listed releases, or none when one of them cannot be ordered against the leader: nothing is guessed
  const pick = (xs) => {
    const top = xs.reduce((a, b) => (!a || msinewer(b.version, a.version) ? b : a), null)
    return top && xs.every((x) => x === top || msicmp(top.version, x.version) !== null) ? top : null
  }
  const stable = pick(list.filter((x) => !x.beta))
  const beta = pick(list.filter((x) => x.beta && (!stable || msinewer(x.version, stable.version))))
  return { stable, beta }
}
// ASUS support API reply -> newest released BIOS file
function asusreleases(reply) {
  const objs = reply && reply.Result && Array.isArray(reply.Result.Obj) ? reply.Result.Obj : []
  const files = objs.filter((o) => /^bios$/i.test(o.Name || '')).flatMap((o) => o.Files || [])
    .filter((f) => /^\d+$/.test(String(f.Version || '')) && String(f.IsRelease) === '1')
  const top = files.reduce((a, b) => (!a || asusnewer(b.Version, a.Version) ? b : a), null)
  if (!top) return { stable: null, beta: null }
  const url = top.DownloadUrl && /^https:\/\//.test(top.DownloadUrl.Global || '') ? top.DownloadUrl.Global : null
  return { stable: { version: String(top.Version), date: String(top.ReleaseDate || '').replace(/\//g, '-') || null, url, notes: String(top.Description || '').replace(/<br\s*\/?>/gi, '\n').replace(/^"|"$/g, '').trim() || null }, beta: null }
}

// the components of the LVFS metadata that provide any wanted GUID (string scan; the file is ~20 MB of xml)
// wanted: [{ guid, current(fmt) -> string|null, ...record }]
function lvfsscan(xml, wanted) {
  const out = []
  for (const w of wanted) {
    const at = xml.indexOf(`>${w.guid}<`)
    if (at < 0) continue
    const s = xml.lastIndexOf('<component', at), e = xml.indexOf('</component>', at)
    if (s < 0 || e < 0) continue
    const c = xml.slice(s, e)
    const format = (/LVFS::VersionFormat">([a-z-]+)</.exec(c) || [])[1] || 'plain'
    const rel = /<release [^>]*version="([^"]+)"[^>]*timestamp="(\d+)"/.exec(c)
    if (!rel) continue
    out.push({ w, format, latest: rel[1], date: new Date(Number(rel[2]) * 1000).toISOString().slice(0, 10),
      name: (/<name>([^<]+)</.exec(c) || [])[1] || null, vendor: (/<developer_name>([^<]+)</.exec(c) || [])[1] || null,
      url: (/<url type="homepage">([^<]+)</.exec(c) || [])[1] || null })
  }
  return out
}
// kept for the USB path: LVFS matches for usb devices that are genuinely newer (record shape of the update list)
function lvfsmatches(xml, devices) {
  const wanted = []
  for (const d of devices) {
    if (!d.vid || !d.pid) continue
    const base = `USB\\VID_${d.vid}&PID_${d.pid}`
    wanted.push({ guid: guidof(base), d })
    if (d.rev) wanted.push({ guid: guidof(`${base}&REV_${d.rev}`), d })
  }
  const out = []
  for (const m of lvfsscan(xml, wanted)) {
    const current = revversion(m.w.d.rev, m.format)
    if (!current || !newer(m.latest, current)) continue
    out.push({ target: 'peripheral', vid: m.w.d.vid, pid: m.w.d.pid, type: 'Firmware', name: m.name || m.w.d.name, current, available: m.latest, date: m.date,
      source: 'LVFS (fwupd.org)', note: m.vendor, url: m.url || 'https://fwupd.org/lvfs/devices/' })
  }
  return out
}

// newest firmware listed for an exact drive model in the Dashboard catalog (lista_device model=... with one url per
// firmware: .../<firmware>/device_properties.xml); null when the model is not listed
function sdlatest(xml, model) {
  const want = String(model || '').trim().toUpperCase(), alt = want.replace(/^WDC\s+/, '')
  for (const m of String(xml).matchAll(/<lista_device\s+model="([^"]+)"\s*>([\s\S]*?)<\/lista_device>/g)) {
    const name = m[1].trim().toUpperCase()
    if (name !== want && name !== alt && name.replace(/^WDC\s+/, '') !== alt) continue
    const fws = [...m[2].matchAll(/\/([0-9A-Z]+)\/device_properties\.xml/gi)].map((x) => x[1])
    return fws.reduce((a, b) => (!a || drivenewer(b, a) ? b : a), null)
  }
  return null
}

// official vendor pages for devices without a public machine-readable feed
const vendorpages = {
  mchose: ['MCHOSE downloads', 'https://www.mchose.store/pages/download'],
  amd: ['AMD support', 'https://www.amd.com/en/support/download/drivers.html'],
  epomaker: ['Epomaker firmware', 'https://epomaker.com/blogs/firmware'],
  elgato: ['Elgato downloads', 'https://www.elgato.com/us/en/s/downloads'],
  logitech: ['Logitech support', 'https://support.logi.com/hc/en-us/sections/360004090013'],
  msi: ['MSI support', 'https://www.msi.com/support/download'],
  wd: ['SanDisk support', 'https://www.sandisk.com/support'],
  gigabyte: ['Gigabyte support', 'https://www.gigabyte.com/Support/Motherboard'],
  asrock: ['ASRock support', 'https://www.asrock.com/support/index.asp'],
  asus: ['ASUS support', 'https://www.asus.com/support/download-center/'],
}
const vidvendor = { '3837': 'mchose', '5253': 'mchose', '0FD9': 'elgato', '046D': 'logitech', '1462': 'msi' }
function pagefor(name, vid) {
  const n = String(name || '')
  const v = /mchose/i.test(n) ? 'mchose' : /\bamd\b|lamplight|wraith/i.test(n) ? 'amd' : /galaxy\s?\d+|epomaker/i.test(n) ? 'epomaker' : vidvendor[String(vid || '').toUpperCase()] || null
  return v ? vendorpages[v] : null
}

// read-only hardware reading: SMBIOS, board, disks and NVMe controllers
const readscript = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$b = Get-CimInstance Win32_BIOS; $m = Get-CimInstance Win32_BaseBoard',
  '$d = @(Get-CimInstance Win32_DiskDrive | ForEach-Object { [pscustomobject]@{ model = [string]$_.Model; fw = [string]$_.FirmwareRevision; pnp = [string]$_.PNPDeviceID } })',
  "$n = @(Get-CimInstance Win32_PnPEntity -Filter \"PNPDeviceID LIKE 'PCI%CC_0108%'\" | ForEach-Object { [string]$_.PNPDeviceID })",
  "$n += @(Get-PnpDevice -PresentOnly -Class SCSIAdapter | Where-Object { $_.InstanceId -match 'CC_0108' } | ForEach-Object { [string]$_.InstanceId })",
  "[pscustomobject]@{ ok = $true; bios = [pscustomobject]@{ vendor = [string]$b.Manufacturer; version = [string]$b.SMBIOSBIOSVersion; date = $(if ($b.ReleaseDate) { $b.ReleaseDate.ToString('yyyy-MM-dd') } else { $null }) }; board = [pscustomobject]@{ maker = [string]$m.Manufacturer; product = [string]$m.Product }; disks = $d; nvme = @($n | Select-Object -Unique) } | ConvertTo-Json -Depth 4 -Compress",
].join('\n')

function readhardware(timeoutms) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(null)
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    execFile(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(readscript, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: timeoutms, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        const text = String(stdout || ''), at = text.indexOf('{"ok"')
        try { resolve(at >= 0 ? JSON.parse(text.slice(at).trim()) : null) } catch { resolve(null) }
      })
  })
}

const fixture = () => process.env.ZURUS_TEST_FIRMWARE_FIXTURE === '1'
const fixturechecks = [
  { target: 'board', key: 'board', type: 'BIOS', name: 'System firmware', installed: '1.A0', latest: '1.B0 (sample)', beta: null, date: '2026-11-20', status: 'update', source: 'Test fixture: not a real update', url: 'https://www.msi.com/support/download', notes: 'Sample entry used only by automated test runs' },
  { target: 'peripheral', key: '5253:1020', vid: '5253', pid: '1020', type: 'Firmware', name: 'Mouse firmware', installed: '14.18', latest: '14.20 (sample)', beta: null, date: '2026-11-12', status: 'update', source: 'Test fixture: not a real update', url: 'https://fwupd.org/', notes: 'Sample entry used only by automated test runs' },
]
// the update-list shape the cards use for their badge (only genuine updates)
const asupdate = (c) => ({ target: c.target === 'storage' ? 'storage' : c.target, vid: c.vid || null, pid: c.pid || null, key: c.key, type: c.type, name: c.name,
  current: c.installed, available: c.latest, date: c.date, source: c.source, note: c.notes ? String(c.notes).split('\n')[0].slice(0, 160) : null, url: c.url })

// manifest: an optional firmware-manifest source (firmware-manifest.cjs); it only fills checks the live sources leave open
// the installed GPU driver in the vendor's own public numbering, so it compares with the database's latest release:
// AMD "Adrenalin 26.11.2" -> 26.11.2; NVIDIA WDDM 32.0.15.7247 -> 572.47 (the last five digits of the last two parts);
// anything else stays as reported and is shown as a manual check
function gpudriver(name, release, driver) {
  const amd = /Adrenalin\s+(\d{2}\.\d{1,2}\.\d{1,2})\b/i.exec(release || '')
  if (/radeon|\bamd\b/i.test(name || '') && amd) return amd[1]
  const nv = /^\d+\.\d+\.(\d+)\.(\d+)$/.exec(driver || '')
  if (/nvidia|geforce/i.test(name || '') && nv) { const d = `${nv[1]}${nv[2].padStart(4, '0')}`.slice(-5); return `${Number(d.slice(0, 3))}.${d.slice(3)}` }
  return release || driver || null
}

// adapters: an optional () => system probe reply; its graphics and network adapters become link-only checks (driver pages)
function createfirmwarecheck({ peripherals, adapters = null, timeoutms = 60000, fetchimpl, reader, manifest = null } = {}) {
  const fx = fetchimpl || ((u, o) => fetch(u, o))
  const getjson = async (u, ms = 20000) => {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms)
    try { const r = await fx(u, { signal: ctl.signal, headers: { accept: 'application/json' } }); return r.ok ? await r.json() : null } finally { clearTimeout(t) }
  }
  const gettext = async (u, ms = 20000) => {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms)
    try { const r = await fx(u, { signal: ctl.signal }); return r.ok ? await r.text() : null } finally { clearTimeout(t) }
  }
  let lvfsxml = null
  const lvfs = async () => {
    if (lvfsxml !== null) return lvfsxml
    lvfsxml = ''
    try {
      if (typeof zlib.zstdDecompressSync !== 'function') return lvfsxml
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 30000)
      const res = await fx(lvfsurl, { signal: ctl.signal }); clearTimeout(t)
      if (res.ok) lvfsxml = zlib.zstdDecompressSync(Buffer.from(await res.arrayBuffer())).toString('utf8')
    } catch { /* unreachable: stays empty */ }
    return lvfsxml
  }

  async function board(hw) {
    const installed = hw && hw.bios && hw.bios.version ? hw.bios.version.trim() : null
    const vendor = boardvendor(hw && hw.board && hw.board.maker)
    const { name, code } = boardname(hw && hw.board && hw.board.product)
    const base = { target: 'board', key: 'board', type: 'BIOS', name: name || 'Motherboard', installed, installedDate: hw && hw.bios ? hw.bios.date : null, beta: null, date: null, notes: null }
    const page = vendorpages[vendor] || null
    const manual = (why) => ({ ...base, latest: null, status: 'manual', source: page ? page[0] : 'Board maker', url: page ? page[1] : null, notes: why })
    if (!vendor || !name) return manual('Board maker not recognised')
    try {
      let rel = null, cmp = null, source = null
      if (vendor === 'msi') {
        rel = msireleases(await getjson(`https://www.msi.com/api/v1/product/support/panel?product=${encodeURIComponent(name.replace(/\s+/g, '-'))}&type=bios`), code)
        cmp = msinewer; source = 'MSI support'
      } else if (vendor === 'asus') {
        rel = asusreleases(await getjson(`https://www.asus.com/support/api/product.asmx/GetPDBIOS?website=global&model=${encodeURIComponent(name)}&pdhashedid=&cpu=`))
        cmp = asusnewer; source = 'ASUS support'
      } else return manual('No public BIOS feed; check the official support page')
      if (!rel.stable || !installed) return manual('Latest BIOS not readable from the vendor feed')
      const comparable = vendor === 'msi' ? !!msiversion(installed) : /^\d+$/.test(installed)
      if (!comparable) return manual('Installed BIOS version uses a different format')
      const update = cmp(rel.stable.version, installed)
      return { ...base, latest: rel.stable.version, date: rel.stable.date, status: update ? 'update' : 'current', source,
        url: update ? rel.stable.url || page[1] : page[1], notes: rel.stable.notes,
        beta: rel.beta && cmp(rel.beta.version, installed) ? { version: rel.beta.version, date: rel.beta.date } : null }
    } catch { return manual('Vendor support site unreachable') }
  }

  async function storage(hw) {
    const disks = (hw && Array.isArray(hw.disks) ? hw.disks : []).filter((d) => d && d.model)
    const xml = await lvfs()
    let wd = undefined
    const out = []
    for (const d of disks) {
      const installed = (d.fw || '').trim() || null
      const base = { target: 'storage', key: d.model, type: 'Firmware', name: d.model, installed, beta: null, date: null, notes: null }
      const iswd = /^(wdc|wd_|wd |western digital|sandisk)/i.test(d.model) || /wd_black|wd blue|wd red|sandisk/i.test(d.model)
      // LVFS by NVMe controller ids (the drive's vendor id must match the disk's maker family)
      let hit = null
      if (xml && /NVME/i.test(d.pnp || '')) {
        for (const id of hw.nvme || []) {
          const m = /VEN_([0-9A-F]{4})&DEV_([0-9A-F]{4})/i.exec(id)
          if (!m || (iswd && !/^(15B7|1C5C)$/i.test(m[1]))) continue
          const r = lvfsscan(xml, [{ guid: guidof(`NVME\\VEN_${m[1].toUpperCase()}&DEV_${m[2].toUpperCase()}`) }])[0]
          if (r) { hit = r; break }
        }
      }
      if (hit && installed && drivenewer(hit.latest, installed)) { out.push({ ...base, latest: hit.latest, date: hit.date, status: 'update', source: 'LVFS (fwupd.org)', url: hit.url || 'https://fwupd.org/' }); continue }
      if (iswd) {
        if (wd === undefined) { try { wd = await gettext(wdurl) } catch { wd = null } }
        const latest = wd ? sdlatest(wd, d.model) : null
        if (latest && installed && /^\d+[A-Z]*$/i.test(installed)) {
          out.push({ ...base, latest, status: drivenewer(latest, installed) ? 'update' : 'current', source: 'SanDisk Dashboard catalog', url: vendorpages.wd[1] })
          continue
        }
        out.push({ ...base, latest: null, status: 'manual', source: vendorpages.wd[0], url: vendorpages.wd[1], notes: wd ? 'Drive not listed in the SanDisk Dashboard catalog' : 'SanDisk Dashboard catalog unreachable' })
        continue
      }
      if (hit && installed) { out.push({ ...base, latest: hit.latest, date: hit.date, status: drivenewer(hit.latest, installed) ? 'update' : 'current', source: 'LVFS (fwupd.org)', url: hit.url || 'https://fwupd.org/' }); continue }
      out.push({ ...base, latest: null, status: 'unknown', source: null, url: null, notes: 'No public firmware feed for this drive' })
    }
    return out
  }

  async function usb() {
    const devs = peripherals ? await peripherals() : null
    if (!devs || !devs.ok) return []
    const seen = new Set(), list = []
    for (const d of devs.peripherals.concat(devs.audio.map((a) => ({ vid: a.vid, pid: a.pid, rev: a.rev || null, name: a.device })))) {
      if (!d.vid || !d.pid || seen.has(`${d.vid}:${d.pid}`)) continue
      seen.add(`${d.vid}:${d.pid}`); list.push(d)
    }
    const xml = list.length ? await lvfs() : ''
    const ups = xml ? lvfsmatches(xml, list) : []
    return list.map((d) => {
      const key = `${d.vid}:${d.pid}`
      const installed = d.rev ? (/^\d{4}$/.test(d.rev) ? `${parseInt(d.rev.slice(0, 2), 10)}.${d.rev.slice(2)}` : d.rev) : null
      const u = ups.find((x) => x.vid === d.vid && x.pid === d.pid)
      const base = { target: 'peripheral', key, vid: d.vid, pid: d.pid, type: 'Firmware', name: d.name, installed: u ? u.current : installed, beta: null, date: null, notes: null }
      if (u) return { ...base, latest: u.available, date: u.date, status: 'update', source: u.source, url: u.url, notes: u.note }
      const page = pagefor(d.name, d.vid)
      return { ...base, latest: null, status: 'manual', source: page ? page[0] : null, url: page ? page[1] : null, notes: xml ? 'Not listed on LVFS' : 'LVFS unreachable' }
    })
  }

  async function links() {
    const r = adapters ? await adapters() : null
    const s = r && r.ok ? r.specs : null
    if (!s) return []
    const one = (target, name, installed) => ({ target, key: name, type: 'Driver', name, installed: installed || null, latest: null, beta: null, date: null, status: 'manual', linkOnly: true, source: null, url: null, notes: null })
    return [...(s.gpus || []).filter((g) => g && g.name && !g.virtual).map((g) => one('gpu', g.name, gpudriver(g.name, g.release, g.driver))),
      ...(s.nics || []).filter((n) => n && n.description).map((n) => one('network', n.description, n.driver))]
  }

  let cache = null
  const run = async () => {
    if (fixture()) return { ok: true, updates: fixturechecks.map(asupdate), checks: fixturechecks, sources: ['Test fixture'], fixture: true, checkedAt: new Date().toISOString() }
    const hw = await (reader ? reader() : readhardware(timeoutms)).catch(() => null)
    const [a, b, c, d] = await Promise.all([board(hw).catch(() => null), storage(hw).catch(() => []), usb().catch(() => []), links().catch(() => [])])
    const mf = manifest ? await Promise.resolve(manifest.get()).catch(() => null) : null
    const checks = applymanifest([a, ...b, ...c, ...d].filter(Boolean), mf, newer)
    return { ok: true, updates: checks.filter((x) => x.status === 'update').map(asupdate), checks,
      sources: ['MSI support', 'ASUS support', 'WD Dashboard catalog', 'LVFS (fwupd.org)', ...(mf ? ['Firmware database'] : [])], fixture: false, checkedAt: new Date().toISOString() }
  }
  return { get: () => cache || (cache = run().catch(() => ({ ok: false, updates: [], checks: [], sources: [] }))) }
}

module.exports = { msicmp, sdlatest, createfirmwarecheck, gpudriver, guidof, revversion, newer, lvfsmatches, lvfsscan, msiversion, msinewer, msireleases, asusreleases, asusnewer, drivenewer, boardname, boardvendor, readscript }
