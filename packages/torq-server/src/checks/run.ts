// `runChecks`: one pass of the background checks (dashboard.md, "Background checks"). The console Worker's cron trigger
// calls it every 15 minutes. It reads the enabled releases and their stats in a handful of queries, decides, and writes
// every result in one batch.
import type { CheckKind, ChecksDryRunResponse, Platform, PlannedItem } from 'torq-protocol'
import { SUMMARY_DAYS, windowStart } from '../stats'
import { evaluate, countsOf, outdatedFinding, type Finding, type LiveRelease, type StatRow } from './evaluate'
import { changeStatements, planChanges, plannedItem, type Change, type ItemRow } from './lifecycle'
import { notifyStatements, plannedSends, sendDue } from './notify'
import { pruneFeedback } from './prune'
import { SETTINGS_SQL, effectiveSettings, settingsByKind, type SettingsRow } from './settings'

/** What a run needs of the console Worker's bindings. `DEVICE` is missing on Docker, where one process serves both. */
export interface ChecksEnv {
  DB: D1Database
  /** Where feedback screenshots are kept; the prune step deletes the ones that expire. */
  BUNDLES: R2Bucket
  DEVICE?: Fetcher
  /** The Resend key; absent until `torq console email` has stored one. Docker leaves it empty. */
  RESEND_API_KEY?: string
}

export interface RunOptions {
  /** Read and decide, but write nothing: no lease, no `check_runs` row, no item, no pause. */
  dryRun?: boolean
  /** How many enabled releases to check, newest first. 100: the free plan's CPU allows no more. */
  releaseCap?: number
  /** How many grouped stats rows to read. 3,000, about 8 per release at the release cap. */
  statRowCap?: number
  /** What sends a notification. The global `fetch`; a test, or the Docker server's guarded fetch, passes its own. */
  fetch?: typeof fetch
}

export const RELEASE_CAP = 100
export const STAT_ROW_CAP = 3000
/** How long a run holds the lease: the run's own time limit, with room to spare. */
const LEASE_MINUTES = 5
/** `check_runs` keeps about this many rows (10 days at one run per 15 minutes). */
const RUNS_KEPT = 1000
const DEVICE_TIMEOUT_MS = 5000

export const LEASE_SQL = `INSERT INTO lease (name, holder, expires_at) VALUES ('checks', ?, ?)
  ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
  WHERE lease.expires_at < ?`

/** The newest enabled releases. One more than the cap is read, to know whether older ones were left out. */
export const LIVE_SQL = `SELECT seq, id, app_id, platform, channel, framework_id, enabled, paused, rollout_percent, created_at,
  updated_at FROM releases WHERE enabled = 1 ORDER BY seq DESC LIMIT ?`

/** The window's counts for the same releases, grouped so a release costs about 8 rows. */
export const STATS_SQL = `SELECT release_id, event, reason, SUM(count) AS total FROM stats
  WHERE day >= ? AND release_id IN (SELECT id FROM releases WHERE enabled = 1 ORDER BY seq DESC LIMIT ?)
  GROUP BY release_id, event, reason LIMIT ?`

const ITEM_COLUMNS = [
  'id',
  'app_id',
  'number',
  'kind',
  'severity',
  'fingerprint',
  'platform',
  'channel',
  'release_id',
  'state',
  'title',
  'quiet_until',
  'clean_runs',
  'last_notified_at',
  'auto_paused_at',
  'first_at',
]
const columns = (prefix = '') => ITEM_COLUMNS.map((column) => `${prefix}${column}`).join(', ')

/**
 * The unresolved check items, and the resolved ones that a finding is about (a resolved item whose condition is true
 * again reopens). Two index reads: `items_state` for the first, and the unique `fingerprint` index for the second,
 * driven from the finding fingerprints so that the resolved items of the past are never read. The unary `+` keeps the
 * planner from choosing `items_state` for the `state` test, which would read every resolved item there is.
 */
export const ITEMS_SQL = `SELECT ${columns()} FROM items WHERE state IN ('open', 'acknowledged') AND kind <> 'feedback'
  UNION ALL
  SELECT ${columns('i.')} FROM json_each(?) j JOIN items i ON i.fingerprint = j.value
  WHERE +i.state = 'resolved'`

export interface Plan {
  changes: Change[]
  /** Releases not checked, or not checked for regressions. */
  skipped: number
  /** The alerts a dry run would send; empty in a real run, which sends the outbox instead. */
  send: PlannedItem[]
  /** Something that could not be done, such as an unreachable device Worker; null when all went well. */
  error: string | null
  /** Set when the run could not decide at all (so it writes nothing and counts as failed). */
  failed: boolean
}

type DeviceHealth = { status: 'ok'; schema: number | null } | { status: 'failed'; error: string }

/** What the device Worker's `/v1/health` says, or why it could not be read. A v4.1 Worker has no `schema`. */
async function deviceHealth(device: Fetcher): Promise<DeviceHealth> {
  try {
    const response = await device.fetch('https://device/v1/health', { signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS) })
    if (!response.ok) return { status: 'failed', error: `device_health: answered ${response.status}` }
    const body = (await response.json()) as { schema?: unknown }
    return { status: 'ok', schema: typeof body.schema === 'number' ? body.schema : null }
  } catch (error) {
    return { status: 'failed', error: `device_health: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** Reads what a run needs and decides what it would do. Never writes. */
export async function decide(env: ChecksEnv, now: Date, options: RunOptions = {}): Promise<Plan> {
  const releaseCap = options.releaseCap ?? RELEASE_CAP
  const statRowCap = options.statRowCap ?? STAT_ROW_CAP
  const db = env.DB

  const [settingsRows, liveRows, statRows, health] = await Promise.all([
    db.prepare(SETTINGS_SQL).all<SettingsRow>(),
    db
      .prepare(LIVE_SQL)
      .bind(releaseCap + 1)
      .all<LiveRelease>(),
    db.prepare(STATS_SQL).bind(windowStart(now, SUMMARY_DAYS), releaseCap, statRowCap).all<StatRow>(),
    env.DEVICE ? deviceHealth(env.DEVICE) : Promise.resolve(null),
  ])
  // A cut-short stats read would make some releases look healthy or silent. The run decides nothing instead.
  if (statRows.results.length >= statRowCap) {
    return { changes: [], skipped: 0, send: [], error: 'stats_truncated', failed: true }
  }

  const settings = effectiveSettings(settingsRows.results)
  const truncated = liveRows.results.length > releaseCap
  const live = liveRows.results.slice(0, releaseCap)
  // The releases past the cap are not checked at all. Their number needs one more read, and only a deployment with more
  // than 100 enabled releases pays it.
  const cut = truncated
    ? ((await db.prepare('SELECT COUNT(*) AS n FROM releases WHERE enabled = 1').first<{ n: number }>())?.n ?? 0) -
      releaseCap
    : 0

  const evaluation = evaluate({
    live,
    counts: countsOf(statRows.results),
    settings: settingsByKind(settings),
    now,
    truncated,
  })
  const findings: Finding[] = [...evaluation.findings]
  const undecided = new Set<CheckKind>()
  let error: string | null = null
  const outdated = settingsByKind(settings).get('server_outdated')?.enabled === true
  if (health === null) {
    // Docker: one process serves both, so there is no device Worker to ask. An item already open is left as it is.
    undecided.add('server_outdated')
  } else if (health.status === 'failed') {
    error = health.error
    undecided.add('server_outdated')
  } else if (outdated && (health.schema === null || health.schema < __TORQ_SCHEMA__)) {
    findings.push(outdatedFinding(health.schema, __TORQ_SCHEMA__))
  }

  const { results: items } = await db
    .prepare(ITEMS_SQL)
    .bind(JSON.stringify(findings.map((finding) => finding.fingerprint)))
    .all<ItemRow>()
  const changes = planChanges({
    findings,
    items,
    undecided,
    now,
    autoPause: settingsByKind(settings).get('failure_rate')?.autoPause === true,
  })
  return { changes, skipped: cut + evaluation.regressionSkipped, send: [], error, failed: false }
}

/** The dry run's answer. */
export function dryRunResponse(plan: Plan): ChecksDryRunResponse {
  const of = (...types: Change['type'][]) =>
    plan.changes.filter((change) => types.includes(change.type)).map(plannedItem)
  const paused = plan.changes.flatMap((change) => {
    if (!('finding' in change) || !change.pause) return []
    const { finding } = change
    return [
      {
        releaseId: finding.releaseId as string,
        appId: finding.appId,
        platform: finding.platform as Platform,
        channel: finding.channel as string,
        number: 'item' in change ? change.item.number : null,
      },
    ]
  })
  return {
    dryRun: true,
    opened: of('open', 'reopen', 'wake'),
    updated: of('touch', 'clean'),
    resolved: of('resolve'),
    paused,
    send: plan.send,
    skipped: plan.skipped,
    error: plan.error,
  }
}

export type RunResult =
  /** Another run holds the lease, so this one stopped at once. */
  | { ran: false }
  /** A dry run: what the run would do. */
  | { ran: true; dryRun: true; plan: Plan }
  | { ran: true; dryRun: false; ok: boolean; opened: number; resolved: number; skipped: number; error: string | null }

/**
 * One run. A dry run (see `RunOptions`) is `decide` alone: no lease, no row, no write. A real one takes the lease, records itself in `check_runs`,
 * writes every result in one batch (every item write conditional on the state it read), then closes its row and gives
 * the lease back. A run that fails records why and returns `ok: false`; it never throws.
 */
export async function runChecks(env: ChecksEnv, now: Date, options: RunOptions = {}): Promise<RunResult> {
  if (options.dryRun) {
    const plan = await decide(env, now, options)
    return { ran: true, dryRun: true, plan: { ...plan, send: await plannedSends(env.DB, plan.changes, now) } }
  }
  const db = env.DB
  const at = now.toISOString()
  const holder = crypto.randomUUID()
  const lease = await db
    .prepare(LEASE_SQL)
    .bind(holder, new Date(now.getTime() + LEASE_MINUTES * 60_000).toISOString(), at)
    .run()
  if (lease.meta.changes === 0) return { ran: false }
  const started = await db.prepare('INSERT INTO check_runs (started_at) VALUES (?)').bind(at).run()
  const runId = started.meta.last_row_id

  let result: Extract<RunResult, { dryRun: false }> = {
    ran: true,
    dryRun: false,
    ok: false,
    opened: 0,
    resolved: 0,
    skipped: 0,
    error: null,
  }
  try {
    const plan = await decide(env, now, options)
    if (plan.failed) {
      result = { ...result, error: plan.error }
    } else {
      // The results and the outbox rows for the items that need a message go in one batch: an item the run wrote and an
      // item a member changed meanwhile are both read as the batch leaves them. One more try: a clash on an item number,
      // or any other passing failure, leaves the batch unapplied.
      const statements = () => [...changeStatements(db, plan.changes, now), ...notifyStatements(db, now)]
      try {
        await db.batch(statements())
      } catch {
        await db.batch(statements())
      }
      const count = (...types: Change['type'][]) => plan.changes.filter((change) => types.includes(change.type)).length
      result = {
        ran: true,
        dryRun: false,
        ok: true,
        opened: count('open', 'reopen', 'wake'),
        resolved: count('resolve'),
        skipped: plan.skipped,
        error: plan.error,
      }
    }
  } catch (error) {
    result = { ...result, error: error instanceof Error ? error.message : String(error) }
  }

  // Send what is due. A failure here never undoes the checks: it is noted, and the rows stay for the next run.
  let sends: D1PreparedStatement[] = []
  if (result.ok) {
    try {
      sends = (await sendDue(db, now, options.fetch ?? fetch, env.RESEND_API_KEY)).statements
    } catch (error) {
      result = { ...result, error: result.error ?? `notify: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  // Prune expired feedback, once a day. Like a send, a failure here is noted and never undoes the checks.
  try {
    await pruneFeedback(env, now)
  } catch (error) {
    result = { ...result, error: result.error ?? `prune: ${error instanceof Error ? error.message : String(error)}` }
  }

  try {
    await db.batch([
      ...sends,
      db
        .prepare(
          'UPDATE check_runs SET finished_at = ?, ok = ?, error = ?, opened = ?, resolved = ?, skipped = ? WHERE id = ?',
        )
        .bind(
          new Date().toISOString(),
          result.ok ? 1 : 0,
          result.error,
          result.opened,
          result.resolved,
          result.skipped,
          runId,
        ),
      db.prepare("DELETE FROM lease WHERE name = 'checks' AND holder = ?").bind(holder),
      db.prepare('DELETE FROM check_runs WHERE id <= ?').bind(runId - RUNS_KEPT),
    ])
  } catch {
    // The row stays unfinished and the lease runs out by itself; the next run is not held up for long.
  }
  return result
}

/** When the newest run that finished `ok` finished, and how many releases it did not check. */
export async function checksStatus(db: D1Database): Promise<{ lastOk: string | null; skipped: number }> {
  const row = await db
    .prepare('SELECT finished_at, skipped FROM check_runs WHERE ok = 1 ORDER BY id DESC LIMIT 1')
    .first<{ finished_at: string; skipped: number | null }>()
  return { lastOk: row?.finished_at ?? null, skipped: row?.skipped ?? 0 }
}
