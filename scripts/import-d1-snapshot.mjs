#!/usr/bin/env node
// resumable, D1 Free-tier-safe importer for the one-time snapshot (schema.sql + d1/*.sql) into the remote D1 database.
// the source folder is only ever read. progress lives in .local/d1-import-state.json (gitignored) and is saved after every
// file; a file is marked done only after wrangler exits 0. a run stops before any file whose estimated writes would pass
// --max-writes. usage: node scripts/import-d1-snapshot.mjs [--source <dir>] [--max-writes N] [--daily N] [--dry-run] [--verify]
import { readFileSync, readdirSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const DEFAULT_SOURCE = 'C:\\Users\\DESKTOP-VERA\\Desktop\\kore-db-import'
export const DATABASE = 'kore-firmware'
export const WRANGLER = 'wrangler@4.64.0'
export const DEFAULT_MAX = 80000
export const DEFAULT_DAILY = 80000
// FK-safe order: lvfs_components (07) before lvfs_guids (08) before lvfs_releases (09)
export const PHASE1 = ['01', '02', '04', '06', '11', '07', '08', '09']
export const PHASE2 = ['10', '12', '05', '03']
// conservative write multipliers per table: 2 = composite or text primary key index, 3 = key plus a secondary index
export const MULTIPLIER = { routes: 2, hardware_classes: 2, catalog_observations: 3, url_checks: 2, hardware_ids: 2, peripheral_publications: 2, lvfs_components: 2, lvfs_guids: 3, lvfs_releases: 2, asus_publications: 3, asus_lookups: 2, model_support: 2 }
export const SCHEMA_WRITES = 60

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const byCode = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

export function tableOf(name) {
  const m = /^\d{2}-([a-z_]+)-\d+\.sql$/.exec(name)
  return m ? m[1] : null
}

// the import plan: schema first, then phase 1 and phase 2 prefixes, files in C order inside each prefix
export function buildPlan(source) {
  const dir = join(source, 'd1')
  const names = readdirSync(dir).filter((n) => tableOf(n)).sort(byCode)
  const order = [...PHASE1, ...PHASE2]
  const unknown = names.filter((n) => !order.includes(n.slice(0, 2)))
  if (unknown.length) throw new Error('files outside the plan: ' + unknown.join(', '))
  const files = []
  for (const prefix of order) {
    for (const name of names.filter((n) => n.startsWith(prefix + '-'))) {
      const table = tableOf(name)
      const text = readFileSync(join(dir, name), 'utf8')
      const inserts = (text.match(/^INSERT /gm) || []).length
      files.push({ name, table, phase: PHASE1.includes(prefix) ? 1 : 2, inserts, estimate: inserts * MULTIPLIER[table], path: join(dir, name) })
    }
  }
  const schema = readFileSync(join(source, 'schema.sql'), 'utf8')
  return { schema: { path: join(source, 'schema.sql'), estimate: SCHEMA_WRITES, statements: (schema.match(/;\s*$/gm) || []).length }, files }
}

export function emptyState() {
  return { schemaApplied: false, done: {}, days: {}, lastFailure: null }
}
export function loadState(path) {
  if (!existsSync(path)) return emptyState()
  return { ...emptyState(), ...JSON.parse(readFileSync(path, 'utf8')) }
}
export function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path + '.tmp', JSON.stringify(state, null, 2) + '\n')
  renameSync(path + '.tmp', path)
}

// wrangler d1 execute --json prints an array of statement results; the real cost is the sum of meta.rows_written
export function parseRowsWritten(stdout) {
  const start = stdout.indexOf('[')
  if (start < 0) return null
  let data
  try { data = JSON.parse(stdout.slice(start)) } catch { return null }
  const list = Array.isArray(data) ? data : [data]
  let sum = 0, seen = false
  for (const r of list) {
    const n = r && r.meta && r.meta.rows_written
    if (Number.isFinite(n)) { sum += n; seen = true }
  }
  return seen ? sum : null
}

const utcDay = (d) => d.toISOString().slice(0, 10)
const nextReset = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'

// executes the remaining steps in order until the budget would be passed. exec(path) returns { status, stdout }
export function runImport({ plan, state, maxWrites, exec, save, now = new Date(), log = () => {} }) {
  let used = 0
  const todo = [
    ...(state.schemaApplied ? [] : [{ name: 'schema.sql', path: plan.schema.path, estimate: plan.schema.estimate, schema: true }]),
    ...plan.files.filter((f) => !state.done[f.name]),
  ]
  const day = utcDay(now)
  for (let i = 0; i < todo.length; i++) {
    const step = todo[i]
    if (used + step.estimate > maxWrites) {
      log(`stopped before ${step.name}: ${used} written this run + ${step.estimate} estimated > ${maxWrites}. ${todo.length - i} step(s) remain. re-run after ${nextReset(now)}.`)
      return { stopped: 'budget', used, remaining: todo.length - i }
    }
    const r = exec(step.path)
    if (r.status !== 0) {
      state.lastFailure = { file: step.name, at: now.toISOString() }
      save(state)
      log(`failed on ${step.name} (exit ${r.status}); not marked done. rows from a partly applied file may exist, run --verify before retrying.`)
      return { stopped: 'failed', used, remaining: todo.length - i, failed: step.name }
    }
    let actual = parseRowsWritten(r.stdout || '')
    if (actual === null) { actual = step.estimate; log(`no rows_written in the output of ${step.name}; counting the estimate ${step.estimate}`) }
    used += actual
    state.days[day] = (state.days[day] || 0) + actual
    if (step.schema) state.schemaApplied = true
    else state.done[step.name] = { rowsWritten: actual, at: now.toISOString() }
    save(state)
    log(`done ${step.name}: ${actual} rows written (run total ${used})`)
  }
  return { stopped: null, used, remaining: 0 }
}

// day-by-day schedule with the same stop rule as runImport. budgets: [first day, ...later days]
export function schedule(plan, state, first, daily) {
  const days = []
  let cur = { budget: first, used: 0, items: [] }
  const steps = [
    ...(state.schemaApplied ? [] : [{ name: 'schema.sql', estimate: plan.schema.estimate, inserts: 0, table: 'schema' }]),
    ...plan.files.filter((f) => !state.done[f.name]),
  ]
  for (const s of steps) {
    if (cur.used + s.estimate > cur.budget) {
      if (!cur.items.length && cur.budget >= daily) throw new Error(`${s.name} (${s.estimate}) can never fit a ${daily} writes/day budget`)
      days.push(cur)
      cur = { budget: daily, used: 0, items: [] }
      if (s.estimate > daily) throw new Error(`${s.name} (${s.estimate}) can never fit a ${daily} writes/day budget`)
    }
    cur.items.push(s)
    cur.used += s.estimate
  }
  if (cur.items.length) days.push(cur)
  return days
}

export function formatDryRun(plan, state, first, daily) {
  const days = schedule(plan, state, first, daily)
  const out = []
  const total = (plan.files.filter((f) => !state.done[f.name]).reduce((a, f) => a + f.estimate, 0))
  out.push(`dry run: ${plan.files.length} files, ${plan.files.reduce((a, f) => a + f.inserts, 0)} INSERTs, estimated ${total} rows written (conservative; real counts come from wrangler)`)
  out.push(`budgets: day 1 ${first}, later days ${daily}; a day ends before the first file that would pass it`)
  days.forEach((d, i) => {
    out.push('', `day ${i + 1} (budget ${d.budget}, estimated ${d.used}):`)
    for (const s of d.items) out.push(`  ${s.name.padEnd(36)} ${String(s.inserts).padStart(6)} inserts  ~${String(s.estimate).padStart(6)} writes${s.phase ? `  phase ${s.phase}` : ''}`)
  })
  out.push('', `days to finish: ${days.length}`)
  return out.join('\n')
}

const counts = (plan) => {
  const c = {}
  for (const f of plan.files) c[f.table] = (c[f.table] || 0) + f.inserts
  return c
}
export function verifySql(tables) {
  return tables.map((t) => `SELECT '${t}' AS t, COUNT(*) AS c FROM ${t}`).join(' UNION ALL ')
}
export function compare(expected, rows) {
  const live = Object.fromEntries(rows.map((r) => [r.t, r.c]))
  return Object.keys(expected).map((t) => ({ table: t, expected: expected[t], live: live[t] ?? null, ok: live[t] === expected[t] }))
}

function wrangler(args) {
  const q = (a) => (/[\s"]/.test(a) ? `"${a}"` : a)
  return spawnSync(['npx', '--yes', WRANGLER, ...args].map(q).join(' '), { cwd: root, shell: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}
const execFile = (path) => {
  const r = wrangler(['d1', 'execute', DATABASE, '--remote', `--file=${path}`, '--yes', '--json'])
  if (r.status !== 0) process.stderr.write((r.stderr || '').slice(-2000))
  return { status: r.status ?? 1, stdout: r.stdout || '' }
}

function arg(argv, name, fallback) {
  const i = argv.indexOf(name)
  return i < 0 ? fallback : argv[i + 1]
}
const num = (v, name) => {
  const n = Number(v)
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`)
  return n
}

export function main(argv) {
  const source = resolve(arg(argv, '--source', DEFAULT_SOURCE))
  const max = num(arg(argv, '--max-writes', DEFAULT_MAX), '--max-writes')
  const daily = num(arg(argv, '--daily', DEFAULT_DAILY), '--daily')
  const statePath = join(root, '.local', 'd1-import-state.json')
  const plan = buildPlan(source)
  const state = loadState(statePath)
  if (argv.includes('--dry-run')) {
    console.log(formatDryRun(plan, state, max, daily))
    return 0
  }
  if (argv.includes('--verify')) {
    const expected = counts(plan)
    const r = wrangler(['d1', 'execute', DATABASE, '--remote', '--command', verifySql(Object.keys(expected)), '--json'])
    if (r.status !== 0) { process.stderr.write((r.stderr || '').slice(-2000)); return 1 }
    const data = JSON.parse(r.stdout.slice(r.stdout.indexOf('[')))
    const rows = data.flatMap((x) => x.results || [])
    const result = compare(expected, rows)
    for (const x of result) console.log(`${x.ok ? 'ok  ' : 'DIFF'} ${x.table.padEnd(24)} expected ${x.expected} live ${x.live}`)
    return result.every((x) => x.ok) ? 0 : 1
  }
  const res = runImport({ plan, state, maxWrites: max, exec: execFile, save: (s) => saveState(statePath, s), log: console.log })
  console.log(res.stopped ? `stopped (${res.stopped}); ${res.used} rows written this run` : `import complete; ${res.used} rows written this run. run --verify next.`)
  return res.stopped === 'failed' ? 1 : 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)) } catch (e) { console.error(e.message); process.exitCode = 1 }
}
