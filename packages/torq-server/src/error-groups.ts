// Error groups (error-reports.md, "In the device Worker"): the errors of one release whose first 3 frames agree are
// counted per launch request. `launch.ts` calls this after its `stats` batch, so nothing here can touch `stats` or
// `eventsAccepted`. Every statement is a guarded write that does nothing when its condition is false.
import type { DeviceEnv } from './env'
import { limitKey } from './rate-limit'

/** `[release id, reason, whether the error came with a failed event]`. */
export type ErrorReport = [releaseId: string, reason: string, failed: boolean]

/** A group count a release may hold; the new or evicted groups a release may charge a UTC day; the deployment's default. */
const GROUPS = 100
const KEYS_PER_REQUEST = 5
const DEFAULT_DAILY = 2000

const REASON = /^js_error@(\d{1,10}(?:\.\d{1,10}){0,7})$/

// The guards are written once and put into each statement here, so the bundle holds their text once. Parameters: ?1 the
// app id, ?2 today (the server's UTC day), ?3 the release, ?4 the key, ?5 the top, ?6 the sample, ?7 1 for a `failed`
// key and 0 otherwise.
/** The app has no `project_settings` row with `error_reports = 0`: no row is on. */
const ON = 'NOT EXISTS (SELECT 1 FROM project_settings WHERE app_id = ?1 AND error_reports = 0)'
/** Today's counter for the release is under its share, and the day's sum is under the `error_daily` setting. */
const BUDGET = `IFNULL((SELECT value FROM usage WHERE day = ?2 AND key = 'eg:' || ?3), 0) < ${GROUPS} AND IFNULL((SELECT SUM(value) FROM usage WHERE day = ?2 AND key LIKE 'eg:%'), 0) < IFNULL((SELECT value + 0 FROM settings WHERE key = 'error_daily'), ${DEFAULT_DAILY})`
const COUNT = '(SELECT COUNT(*) FROM error_groups WHERE release_id = ?3)'

const UPDATE_EXISTING = `UPDATE error_groups SET reports = reports + 1, failed = failed + ?7, last_day = ?2 WHERE release_id = ?3 AND key = ?4 AND ${ON}`
const INSERT_NEW = `INSERT INTO error_groups SELECT ?3, ?4, ?5, ?6, 1, ?7, 0, ?2, ?2 WHERE ${ON} AND ${BUDGET} AND ${COUNT} < ${GROUPS} ON CONFLICT (release_id, key) DO UPDATE SET reports = reports + 1, failed = failed + excluded.failed, last_day = excluded.last_day`
/** Space-Saving: the group with the fewest reports (oldest `last_day` on ties) becomes the new key and keeps its count as `err`. */
const EVICT = `UPDATE error_groups SET key = ?4, top = ?5, sample = ?6, err = reports, reports = reports + 1, failed = ?7, first_day = ?2, last_day = ?2 WHERE rowid = (SELECT rowid FROM error_groups WHERE release_id = ?3 ORDER BY reports, last_day LIMIT 1) AND ${ON} AND ${BUDGET} AND NOT EXISTS (SELECT 1 FROM error_groups WHERE release_id = ?3 AND key = ?4) AND ${COUNT} >= ${GROUPS}`
/** Binds `(?1, ?2, ?3, n)`: `?4` is the number of the release's new keys. */
const CHARGE = `INSERT INTO usage SELECT ?2, 'eg:' || ?3, ?4 WHERE ${ON} AND ${BUDGET} ON CONFLICT (day, key) DO UPDATE SET value = value + excluded.value`

/** `[release, key, top, sample, failed]`, in the order of the statements' `?3` to `?7`. */
type Group = [release: string, key: string, top: number, sample: string, failed: number]

/**
 * Counts the request's errors into groups. It returns D1's row counts for its read and its batch (both 0 when it
 * writes nothing), for the cost test. Without a frame list that parses, or past the per-IP limit, it writes nothing.
 */
export async function recordErrorGroups(
  env: DeviceEnv,
  appId: string,
  ip: string,
  errors: ErrorReport[],
): Promise<{ meta: { rows_read: number; rows_written: number } }> {
  const meta = { rows_read: 0, rows_written: 0 }
  const q = (sql: string, ...values: unknown[]) => env.DB.prepare(sql).bind(...values)
  // One report per (release, key), `failed` keys first, at most 5.
  const found = new Map<string, Group>()
  for (const [release, reason, failed] of errors) {
    const frames = REASON.exec(reason)?.[1]?.split('.').map(Number)
    if (!frames || frames.some((frame) => frame >= 2 ** 31)) continue
    const key = frames.slice(0, 3).join('.')
    const group = found.get(`${release} ${key}`)
    if (group) group[4] ||= +failed
    else found.set(`${release} ${key}`, [release, key, frames[0] as number, frames.join('.'), +failed])
  }
  const groups = [...found.values()].sort((a, b) => b[4] - a[4]).slice(0, KEYS_PER_REQUEST)
  if (groups.length === 0 || !(await env.ERRORS_IP_LIMIT.limit({ key: limitKey(ip) })).success) return { meta }

  const read = await q(
    `SELECT release_id, key FROM error_groups WHERE (release_id, key) IN (VALUES ${groups.map(() => '(?,?)').join()})`,
    ...groups.flatMap(([release, key]) => [release, key]),
  ).all<{ release_id: string; key: string }>()
  const existing = new Set(read.results.map((row) => `${row.release_id} ${row.key}`))

  const day = new Date().toISOString().slice(0, 10)
  const statements: D1PreparedStatement[] = []
  const added = new Map<string, number>()
  for (const group of groups) {
    const bound = [appId, day, ...group]
    if (existing.has(`${group[0]} ${group[1]}`)) {
      statements.push(q(UPDATE_EXISTING, ...bound))
    } else {
      statements.push(q(INSERT_NEW, ...bound), q(EVICT, ...bound))
      added.set(group[0], (added.get(group[0]) ?? 0) + 1)
    }
  }
  for (const [release, count] of added) statements.push(q(CHARGE, appId, day, release, count))
  for (const { meta: m } of [read, ...(await env.DB.batch(statements))]) {
    meta.rows_read += m.rows_read
    meta.rows_written += m.rows_written
  }
  return { meta }
}
