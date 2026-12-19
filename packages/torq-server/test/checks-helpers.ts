// Helpers for the checks tests: seeded releases and stats, a run that returns its result, and a database wrapper that
// counts queries. They write rows directly, so a test controls every number the checks read.
import { env } from './target'
import { runChecks, type RunOptions, type RunResult } from '../src/checks/run'
import type { ChecksEnv } from '../src/checks/run'
import { FRAMEWORK, daysAgo } from './helpers'

export const HOUR = 3_600_000
export const DAY = 24 * HOUR

export interface SeedRelease {
  appId: string
  platform?: 'ios' | 'android'
  channel?: string
  frameworkId?: string
  framework?: 'react-native'
  enabled?: boolean
  paused?: boolean
  percent?: number
  /** When it was created. Default: 10 days ago, so no time check is waiting on it. */
  createdAt?: Date
  updatedAt?: Date | null
}

/** Inserts a release row directly. Releases get rising `seq`s in insert order. */
export async function release(options: SeedRelease): Promise<string> {
  const id = crypto.randomUUID()
  await env.DB.prepare(
    `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature, bundle_sha256, bundle_size,
       rollout_percent, enabled, paused, message, created_at, updated_at, framework)
     VALUES (?, ?, ?, ?, ?, '{}', 'sig', ?, 1, ?, ?, ?, NULL, ?, ?, ?)`,
  )
    .bind(
      id,
      options.appId,
      options.platform ?? 'ios',
      options.channel ?? 'production',
      options.frameworkId ?? FRAMEWORK,
      'a'.repeat(64),
      options.percent ?? 100,
      options.enabled === false ? 0 : 1,
      options.paused ? 1 : 0,
      (options.createdAt ?? new Date(Date.now() - 10 * DAY)).toISOString(),
      options.updatedAt ? options.updatedAt.toISOString() : null,
      options.framework ?? 'nitro-ui',
    )
    .run()
  return id
}

export interface Counts {
  downloaded?: number
  applied?: number
  failed?: number
  /** Failed events with reason `incompatible`, which the failure rate leaves out. */
  incompatible?: number
  /** Days before today. Default 1. */
  ago?: number
}

/** Adds events to a release's stats on one day. */
export async function counts(id: string, c: Counts): Promise<void> {
  const day = daysAgo(c.ago ?? 1)
  const rows: [string, string, number | undefined][] = [
    ['downloaded', '', c.downloaded],
    ['applied', '', c.applied],
    ['failed', 'js_error', c.failed],
    ['failed', 'incompatible', c.incompatible],
  ]
  for (const [event, reason, count] of rows) {
    if (!count) continue
    await env.DB.prepare(
      `INSERT INTO stats (release_id, day, event, reason, count) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (release_id, day, event, reason) DO UPDATE SET count = count + excluded.count`,
    )
      .bind(id, day, event, reason, count)
      .run()
  }
}

/** Overrides one check's settings, as an owner's PUT would leave them. */
export async function setting(
  kind: string,
  values: { enabled?: boolean; threshold?: number | null; minSample?: number | null; autoPause?: boolean },
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO check_settings (kind, enabled, threshold, min_sample, auto_pause) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (kind) DO UPDATE SET enabled = excluded.enabled, threshold = excluded.threshold,
       min_sample = excluded.min_sample, auto_pause = excluded.auto_pause`,
  )
    .bind(
      kind,
      values.enabled === false ? 0 : 1,
      values.threshold ?? null,
      values.minSample ?? null,
      values.autoPause ? 1 : 0,
    )
    .run()
}

/** Empties every table the checks read or write, so a test starts from nothing. */
export async function clearChecks(): Promise<void> {
  await env.DB.batch(
    [
      'items',
      'item_counters',
      'item_tags',
      'check_runs',
      'check_settings',
      'lease',
      'stats',
      'releases',
      'audit',
      'alert_targets',
      'outbox',
      'binaries',
      'server_statements',
      'error_groups',
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  )
}

export type Finished = Extract<RunResult, { dryRun: false }>

/** One real run at `now`; it must have run, and it returns what the run reported. */
/**
 * Records `now`'s UTC day as pruned, so a run at `now` skips the once-a-day feedback prune. The cost tests call it
 * before each measured run: they measure the checks and the sends, and `console-prune.test.ts` measures the prune.
 * Without it, a run on a day no earlier run has pruned adds the prune's queries. That happens to a test run alone, and
 * in the last hour before midnight UTC, when an earlier test's run an hour ahead has recorded the next day.
 */
export async function markPruned(now: Date): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO settings (key, value) VALUES ('last_prune_day', ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  )
    .bind(now.toISOString().slice(0, 10))
    .run()
}

export async function run(
  now = new Date(),
  options: RunOptions = {},
  over: Partial<ChecksEnv> = {},
): Promise<Finished> {
  const result = await runChecks({ DB: env.DB, BUNDLES: env.BUNDLES, DEVICE: env.DEVICE, ...over }, now, options)
  if (!result.ran || result.dryRun) throw new Error('the run did not run')
  return result
}

export interface ItemRow {
  id: number
  app_id: string
  number: number
  kind: string
  severity: string
  fingerprint: string | null
  release_id: string | null
  state: string
  title: string
  detail: string | null
  first_at: string
  last_at: string
  clean_runs: number
  quiet_until: string | null
  last_notified_at: string | null
  auto_paused_at: string | null
  acted_by: string | null
  acted_at: string | null
}

export async function itemsOf(appId: string): Promise<ItemRow[]> {
  const { results } = await env.DB.prepare('SELECT * FROM items WHERE app_id = ? ORDER BY number')
    .bind(appId)
    .all<ItemRow>()
  return results
}

export async function itemOf(fingerprint: string): Promise<ItemRow | null> {
  return env.DB.prepare('SELECT * FROM items WHERE fingerprint = ?').bind(fingerprint).first<ItemRow>()
}

export interface AuditRow {
  actor: string
  action: string
  target: string | null
  detail: Record<string, unknown> | null
}

/** Audit rows, oldest first, optionally only some actions. */
export async function auditRows(...actions: string[]): Promise<AuditRow[]> {
  const where = actions.length === 0 ? '' : `WHERE action IN (${actions.map(() => '?').join(',')})`
  const { results } = await env.DB.prepare(`SELECT actor, action, target, detail FROM audit ${where} ORDER BY id`)
    .bind(...actions)
    .all<Omit<AuditRow, 'detail'> & { detail: string | null }>()
  return results.map((row) => ({ ...row, detail: row.detail === null ? null : JSON.parse(row.detail) }))
}

export interface Meter {
  db: D1Database
  /** Queries made: each `first`, `all`, `run` and `raw` is one, and a `batch` is one however many statements it holds. */
  queries: () => number
  /** Rows D1 says it read and wrote, summed over every result that carries them (`first` carries none). */
  rows: () => { read: number; written: number }
}

/** A database that counts the queries made through it, and the rows they read and write. */
export function counting(db: D1Database): Meter {
  let queries = 0
  let read = 0
  let written = 0
  const tally = (result: unknown): void => {
    const results = Array.isArray(result) ? result : [result]
    for (const entry of results) {
      const meta = (entry as { meta?: { rows_read?: number; rows_written?: number } } | null)?.meta
      read += meta?.rows_read ?? 0
      written += meta?.rows_written ?? 0
    }
  }
  const inner = new WeakMap<object, D1PreparedStatement>()
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy: D1PreparedStatement = new Proxy(statement, {
      get(target, property) {
        const value = Reflect.get(target, property) as unknown
        if (property === 'bind') return (...args: unknown[]) => wrap(target.bind(...args))
        if (property === 'first' || property === 'all' || property === 'run' || property === 'raw') {
          return async (...args: unknown[]) => {
            queries += 1
            const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)
            tally(result)
            return result
          }
        }
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value
      },
    })
    inner.set(proxy, statement)
    return proxy
  }
  const proxy = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') return (sql: string) => wrap(target.prepare(sql))
      if (property === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          queries += 1
          const result = await target.batch(statements.map((s) => inner.get(s) ?? s))
          tally(result)
          return result
        }
      }
      const value = Reflect.get(target, property) as unknown
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value
    },
  })
  return { db: proxy, queries: () => queries, rows: () => ({ read, written }) }
}

/** Writes error groups for a release, one per `[key, reports, failed, err]`, first seen `ago` days before today. */
export async function groups(
  releaseId: string,
  rows: [key: string, reports: number, failed?: number, err?: number][],
  ago = 0,
): Promise<void> {
  const day = daysAgo(ago)
  await env.DB.batch(
    rows.map(([key, reports, failed = 0, err = 0]) =>
      env.DB.prepare('INSERT INTO error_groups VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(
        releaseId,
        key,
        Number(key.split('.')[0]),
        key,
        reports,
        failed,
        err,
        day,
        day,
      ),
    ),
  )
}
