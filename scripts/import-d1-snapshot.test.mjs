// snapshot importer: ordering, resume, budget stop, wrangler output parsing and failure handling, all with a fake executor
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildPlan, runImport, parseRowsWritten, emptyState, loadState, saveState, schedule, compare, verifySql } from './import-d1-snapshot.mjs'

const NAMES = ['03-catalog_observations-001.sql', '03-catalog_observations-002.sql', '05-hardware_ids-001.sql', '12-model_support-001.sql', '10-asus_publications-001.sql',
  '09-lvfs_releases-001.sql', '08-lvfs_guids-001.sql', '07-lvfs_components-001.sql', '11-asus_lookups-001.sql', '06-peripheral_publications-001.sql',
  '04-url_checks-001.sql', '02-hardware_classes-001.sql', '01-routes-001.sql']
function fixture(inserts = 10) {
  const dir = mkdtempSync(join(tmpdir(), 'd1imp-'))
  mkdirSync(join(dir, 'd1'))
  writeFileSync(join(dir, 'schema.sql'), 'CREATE TABLE a (x text);\nCREATE TABLE b (y text);\n')
  for (const n of NAMES) writeFileSync(join(dir, 'd1', n), Array.from({ length: inserts }, (_, i) => `INSERT INTO t VALUES(${i});`).join('\n') + '\n')
  return dir
}
const ok = (rows) => ({ status: 0, stdout: JSON.stringify([{ success: true, meta: { rows_written: rows } }]) })

test('plan order: schema, phase 1 with 07 -> 08 -> 09, then phase 2, C order inside a prefix', () => {
  const dir = fixture()
  try {
    const plan = buildPlan(dir)
    assert.deepEqual(plan.files.map((f) => f.name.slice(0, 2)), ['01', '02', '04', '06', '11', '07', '08', '09', '10', '12', '05', '03', '03'])
    assert.deepEqual(plan.files.slice(-2).map((f) => f.name), ['03-catalog_observations-001.sql', '03-catalog_observations-002.sql'])
    assert.equal(plan.files[0].inserts, 10)
    assert.equal(plan.files.find((f) => f.table === 'catalog_observations').estimate, 30)
    assert.equal(plan.files.find((f) => f.table === 'routes').estimate, 20)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('resume skips completed files and a schema already applied', () => {
  const dir = fixture()
  try {
    const plan = buildPlan(dir)
    const state = emptyState()
    state.schemaApplied = true
    for (const f of plan.files.slice(0, 5)) state.done[f.name] = { rowsWritten: 1 }
    const seen = []
    const res = runImport({ plan, state, maxWrites: 1e9, exec: (p) => (seen.push(p), ok(1)), save: () => {} })
    assert.equal(seen.length, plan.files.length - 5)
    assert.ok(!seen.some((p) => p.endsWith('schema.sql')))
    assert.equal(res.stopped, null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('budget stop happens before the file that would pass --max-writes and nothing runs after it', () => {
  const dir = fixture()
  try {
    const plan = buildPlan(dir)
    const seen = []
    const logs = []
    const res = runImport({ plan, state: emptyState(), maxWrites: 100, exec: (p) => (seen.push(p), ok(20)), save: () => {}, log: (l) => logs.push(l), now: new Date('2026-12-11T10:00:00Z') })
    assert.equal(res.stopped, 'budget')
    assert.ok(res.used <= 100)
    assert.ok(res.remaining > 0)
    assert.equal(seen.length, 5)
    assert.match(logs.at(-1), /re-run after 2026-12-12 00:00 UTC/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('actual rows_written from wrangler JSON is what is spent and persisted', () => {
  assert.equal(parseRowsWritten('noise\n[{"meta":{"rows_written":5}},{"meta":{"rows_written":7}}]'), 12)
  assert.equal(parseRowsWritten('[{"results":[]}]'), null)
  assert.equal(parseRowsWritten('not json'), null)
  const dir = fixture()
  const state = emptyState()
  try {
    const plan = buildPlan(dir)
    runImport({ plan, state, maxWrites: 1e9, exec: () => ok(3), save: () => {}, now: new Date('2026-12-11T10:00:00Z') })
    assert.equal(state.done['01-routes-001.sql'].rowsWritten, 3)
    assert.equal(state.days['2026-12-11'], 3 * (plan.files.length + 1))
    assert.equal(state.schemaApplied, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a failing file aborts the run and is not marked done; state survives a reload', () => {
  const dir = fixture()
  const statePath = join(dir, 'state', 's.json')
  try {
    const plan = buildPlan(dir)
    const state = emptyState()
    let n = 0
    const res = runImport({ plan, state, maxWrites: 1e9, exec: () => (++n === 4 ? { status: 1, stdout: '' } : ok(2)), save: (s) => saveState(statePath, s) })
    assert.equal(res.stopped, 'failed')
    assert.equal(n, 4)
    const back = loadState(statePath)
    assert.equal(back.schemaApplied, true)
    assert.equal(Object.keys(back.done).length, 2)
    assert.equal(back.done[plan.files[2].name], undefined)
    assert.equal(back.lastFailure.file, plan.files[2].name)
    assert.ok(!existsSync(statePath + '.tmp'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('schedule respects the first-day budget and the daily budget', () => {
  const dir = fixture()
  try {
    const days = schedule(buildPlan(dir), emptyState(), 100, 200)
    assert.ok(days[0].used <= 100 && days.slice(1).every((d) => d.used <= 200))
    assert.equal(days.flatMap((d) => d.items).length, NAMES.length + 1)
    assert.throws(() => schedule(buildPlan(dir), emptyState(), 100, 10), /can never fit/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('verify compares live counts to the INSERT counts', () => {
  assert.match(verifySql(['routes', 'url_checks']), /^SELECT 'routes' AS t, COUNT\(\*\) AS c FROM routes UNION ALL SELECT 'url_checks'/)
  const r = compare({ routes: 3, url_checks: 2 }, [{ t: 'routes', c: 3 }, { t: 'url_checks', c: 1 }])
  assert.deepEqual(r.map((x) => x.ok), [true, false])
  assert.equal(compare({ a: 1 }, [])[0].live, null)
})

test('the importer never writes into the source folder', () => {
  const text = readFileSync(new URL('./import-d1-snapshot.mjs', import.meta.url), 'utf8')
  assert.ok(!/writeFileSync\((?!path)/.test(text.replace(/writeFileSync\(path \+ '\.tmp'/g, 'writeFileSync(path')))
})
