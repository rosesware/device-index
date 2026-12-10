// the MSI identity check that admits boards to sources.json: exact names, corroborated board codes, shared codes refused, no guessing
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { admissible, codeof, discover, trackerpages } from './lib/msi-discovery.mjs'

const fmbpage = (name, version, date = '2026-12-07') => `<script type="application/ld+json">${JSON.stringify({ '@type': 'SoftwareApplication', name: `MSI ${name} BIOS`, softwareVersion: version, datePublished: date })}</script>`
const fwpage = (name, version, date = '2026-12-07', link = true) => `<script type="application/ld+json">${JSON.stringify({ '@type': 'SoftwareApplication', name: `MSI ${name} Firmware`, softwareVersion: version, datePublished: date, about: { name } })}</script>` + (link ? `<a href="https://www.msi.com/Motherboard/${name.replace(/\s+/g, '-')}/support">support</a>` : '')
const ok = (text) => ({ ok: true, status: 200, text })
const miss = { ok: false, status: 404, text: '' }
// a canned world: url -> page
const world = (pages) => async (url) => pages[url] ?? miss
const P = (m) => trackerpages(m)

test('codeof reads only the 4-character MSI board id of a tracker version', () => {
  assert.equal(codeof('7D77v1T4'), '7D77'); assert.equal(codeof('1.T4'), null); assert.equal(codeof('7D77'), null); assert.equal(codeof(undefined), null)
})

test('an exact new model whose two trackers agree on the code is admitted, with the support page the tracker names', async () => {
  const m = 'MAG B650M MORTAR WIFI'
  const [r] = await discover([m], world({ [P(m).flashmyboard]: ok(fmbpage(m, '7D76vA6')), [P(m).firmwatch]: ok(fwpage(m, '7D76vA6')) }))
  assert.equal(r.verdict, 'corroborated'); assert.equal(r.code, '7D76'); assert.equal(r.supportslug, 'MAG-B650M-MORTAR-WIFI'); assert.ok(admissible(r))
  assert.equal('revision' in r, false, 'no revision applicability is claimed')
})

test('a lagging tracker (older fallback) still corroborates the code but not the version', async () => {
  const m = 'MPG B650 EDGE WIFI'
  const [r] = await discover([m], world({ [P(m).flashmyboard]: ok(fmbpage(m, '7E10v1B3')), [P(m).firmwatch]: ok(fwpage(m, '7E10v1B1', '2026-06-01')) }))
  assert.equal(r.verdict, 'code-only'); assert.ok(admissible(r))
})

test('a sibling that shares a board code with a curated model is refused, as are two new names on one code', async () => {
  const a = 'PRO B650M-A WIFI', b = 'PRO B650M-A'
  const pages = { [P(a).flashmyboard]: ok(readFileSync(new URL('./fixtures/flashmyboard-msi-pro-b650m-a-wifi.html', import.meta.url), 'utf8')), [P(a).firmwatch]: ok(fwpage(a, '7D77v1T4')),
    [P(b).flashmyboard]: ok(readFileSync(new URL('./fixtures/flashmyboard-msi-pro-b650m-a.html', import.meta.url), 'utf8')) }
  const rows = await discover([a, b], world(pages), { [a]: '7D77' })
  assert.equal(rows[0].verdict, 'corroborated'); assert.ok(admissible(rows[0]))
  assert.equal(rows[1].verdict, 'shared-code'); assert.equal(admissible(rows[1]), false); assert.deepEqual(rows[1].sharedWith, [a])
  const x = 'PRO B650-S WIFI', y = 'B650 GAMING PLUS WIFI'
  const two = await discover([x, y], world({ [P(x).flashmyboard]: ok(fmbpage(x, '7E26v1A')), [P(x).firmwatch]: ok(fwpage(x, '7E26v1A')), [P(y).flashmyboard]: ok(fmbpage(y, '7E26v1A')), [P(y).firmwatch]: ok(fwpage(y, '7E26v1A')) }))
  assert.deepEqual(two.map((r) => [r.verdict, admissible(r)]), [['shared-code', false], ['shared-code', false]])
})

test('one tracker alone, a wrong-name page, disagreeing codes, no support link and an absent board are never admitted', async () => {
  const single = 'MPG B650 CARBON WIFI', wrong = 'MAG B650M MORTAR', conflict = 'PRO X870-P WIFI', nolink = 'PRO B650-P WIFI', gone = 'MSI NOT A BOARD'
  const rows = await discover([single, wrong, conflict, nolink, gone], world({
    [P(single).flashmyboard]: ok(fmbpage(single, '7D74v1L3')),
    [P(wrong).flashmyboard]: ok(fmbpage('MAG B650M MORTAR WIFI', '7D76vA6')), [P(wrong).firmwatch]: ok(fwpage('MAG B650M MORTAR WIFI', '7D76vA6')),
    [P(conflict).flashmyboard]: ok(fmbpage(conflict, '7E47v1A')), [P(conflict).firmwatch]: ok(fwpage(conflict, '7E48v1A')),
    [P(nolink).flashmyboard]: ok(fmbpage(nolink, '7D78v1A')), [P(nolink).firmwatch]: ok(fwpage(nolink, '7D78v1A', '2026-12-07', false)),
  }))
  assert.deepEqual(rows.map((r) => r.verdict), ['single', 'absent', 'conflict', 'corroborated', 'absent'])
  assert.deepEqual(rows.map(admissible), [false, false, false, false, false])
  assert.equal(rows[0].code, null, 'a code seen once is not corroborated')
})

test('a 429 ends the run and nothing further is requested', async () => {
  let calls = 0
  const rows = await discover(['A B', 'C D', 'E F'], async () => { calls++; return { ok: false, status: 429, text: '' } })
  assert.equal(calls, 1)
  assert.deepEqual(rows.map((r) => r.verdict), ['absent', 'not-attempted', 'not-attempted'])
})
