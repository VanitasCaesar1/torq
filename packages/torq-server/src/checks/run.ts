// `runChecks`: one pass of the background checks (dashboard.md, "Background checks"). The console Worker's cron trigger
// calls it every 15 minutes. It reads the enabled releases and their stats in a handful of queries, decides, and writes
// every result in one batch.
import type { CheckKind, ChecksDryRunResponse, Platform, PlannedItem } from 'torq-protocol'
import { randomToken } from '../encoding'
import { healthBody } from '../health'
import { pickPrevious } from '../releases'
import type { KeyEnv } from '../server-key'
import { SUMMARY_DAYS, windowStart } from '../stats'
import {
  evaluate,
  countsOf,
  newGroupFindings,
  outdatedFinding,
  serverKeysFinding,
  type Finding,
  type GroupRead,
  type LiveRelease,
  type StatRow,
} from './evaluate'
import { changeStatements, isRampChange, planChanges, plannedItem, type Change, type ItemRow } from './lifecycle'
import { notifyStatements, plannedSends, sendDue } from './alerts'
import { pruneFeedback } from './prune'
import {
  RAMPS_SQL,
  evaluateRamps,
  plannedRamp,
  rampFindings,
  rampStatements,
  rampsBinds,
  type RampChange,
  type RampReadRow,
} from './ramp'
import { SETTINGS_SQL, effectiveSettings, settingsByKind, type SettingsRow } from './settings'

/** What a run needs of the console Worker's bindings. `DEVICE` is missing on Docker, where one process serves both. */
export interface ChecksEnv extends KeyEnv {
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
  /**
   * How many grouped stats rows to read. 3,000, at most 4 per release, so 100 releases never reach it. A read that reaches it is cut
   * short: the run checks the releases it read in full and skips the rest.
   */
  statRowCap?: number
  /** What sends an alert. The global `fetch`; a test, or the Docker server's guarded fetch, passes its own. */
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

/**
 * The apps that have binaries with signed answers and at least one release, each with the key id its statement names,
 * or null with no statement. A launch needs no login, so a `binaries` row proves nothing about an app: one made up by a
 * stranger would open an alert that nothing clears. A release is written only by someone with the admin token.
 */
export const SIGNED_APPS_SQL = `SELECT b.app_id, s.key_id FROM (SELECT DISTINCT app_id FROM binaries WHERE signed_answers = 1
  AND app_id IN (SELECT app_id FROM releases)) b LEFT JOIN server_statements s ON s.app_id = b.app_id`

/** The newest enabled releases. One more than the cap is read, to know whether older ones were left out. */
export const LIVE_SQL = `SELECT r.seq, r.id, r.app_id, r.platform, r.channel, r.framework_id, r.enabled, r.paused,
  r.rollout_percent, r.created_at, r.updated_at, r.experiment_id, COALESCE(e.state = 'running', 0) AS arm_running,
  EXISTS (SELECT 1 FROM ramps p WHERE p.release_id = r.id AND p.state IN ('active', 'held')) AS ramped
  FROM releases r LEFT JOIN experiments e ON e.id = r.experiment_id WHERE r.enabled = 1 ORDER BY r.seq DESC LIMIT ?`

/**
 * The window's counts for the same releases, grouped so a release costs at most 4 rows whatever devices send: the
 * checks use three events, and of a reason only whether a failure is `incompatible`, so every other reason folds into
 * one bucket (the empty string). The window ends today, so a forged future day never counts. Binds: the release cap,
 * the first day, the last day, the row cap. The rows come newest release first (`seq` is unique), so a read cut short
 * at the row cap holds whole releases and then part of one: the last release in it, and only that one, may be incomplete.
 */
export const STATS_SQL = `WITH live AS (SELECT id, seq FROM releases WHERE enabled = 1 ORDER BY seq DESC LIMIT ?)
  SELECT s.release_id, live.seq, s.event, CASE WHEN s.reason = 'incompatible' THEN s.reason ELSE '' END AS reason,
  SUM(s.count) AS total FROM live
  JOIN stats s ON s.release_id = live.id WHERE s.day >= ? AND s.day <= ? AND s.event IN ('downloaded', 'applied', 'failed')
  GROUP BY s.release_id, s.event, CASE WHEN s.reason = 'incompatible' THEN s.reason ELSE '' END
  ORDER BY live.seq DESC LIMIT ?`

/** The note on a run that skipped releases because the stats read was cut short. */
const skippedNote = (n: number) => `Skipped ${n} release${n === 1 ? '' : 's'}: too many stats rows to read at once`

/**
 * The groups that first appeared yesterday or today, for the releases a run evaluates: a read on the primary key, so
 * each release costs at most the 100 groups it can hold. There is no `ORDER BY`: D1 counts a sort's rows as read, which
 * would double the cost, so `newGroupFindings` orders by `reports - err`. Binds: a JSON list of release ids, the first day.
 */
export const GROUPS_SQL = `SELECT release_id, key, top, reports, failed, err FROM error_groups
  WHERE release_id IN (SELECT value FROM json_each(?)) AND first_day >= ?`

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
 * again reopens). Four index reads: `items_state_kind` for the first three, and the unique `fingerprint` index for the
 * fourth, driven from the finding fingerprints so that the resolved items of the past are never read. The first three
 * are the kinds before `feedback`, between `feedback` and `push_credential`, and after `push_credential`: a feedback
 * report and a push credential alert (notifications.md; the engine writes it, and a check run must neither count it
 * clean nor resolve it) are never read (a `<>` would read them, then drop them) and a new check kind is still found. The
 * unary `+` keeps the planner from choosing `items_state` for the `state` test, which would read every resolved item
 * there is.
 */
export const ITEMS_SQL = `SELECT ${columns()} FROM items WHERE state IN ('open', 'acknowledged') AND kind < 'feedback'
  UNION ALL
  SELECT ${columns()} FROM items WHERE state IN ('open', 'acknowledged') AND kind > 'feedback' AND kind < 'push_credential'
  UNION ALL
  SELECT ${columns()} FROM items WHERE state IN ('open', 'acknowledged') AND kind > 'push_credential'
  UNION ALL
  SELECT ${columns('i.')} FROM json_each(?) j JOIN items i ON i.fingerprint = j.value
  WHERE +i.state = 'resolved'`

export interface Plan {
  changes: Change[]
  /** What the ramp check does to each current ramp, each with the `op` its write gives the row. */
  rampChanges: RampChange[]
  /** Releases not checked, or not checked for regressions. */
  skipped: number
  /** The alerts a dry run would send; empty in a real run, which sends the outbox instead. */
  send: PlannedItem[]
  /**
   * Something that could not be done or was left out, such as an unreachable device Worker or the releases skipped at the
   * stats row cap; null when all went well. A note does not make a run fail.
   */
  error: string | null
  /** Set when the run could not decide at all (so it writes nothing and counts as failed). `error` says why. */
  failed: boolean
}

type DeviceHealth =
  { status: 'ok'; schema: number | null; keyIds: ReadonlySet<string> } | { status: 'failed'; error: string }

/** The ids of the server keys that health reports: the current one and the previous one. A server older than v2 has none. */
export function keyIdsOf(body: { serverKey?: unknown; previousServerKeyId?: unknown }): ReadonlySet<string> {
  const ids = new Set<string>()
  if (typeof body.serverKey === 'string') ids.add(body.serverKey.split(':')[0] ?? '')
  if (typeof body.previousServerKeyId === 'string') ids.add(body.previousServerKeyId)
  return ids
}

/** What the device Worker's `/v1/health` says, or why it could not be read. A v4.1 Worker has no `schema`. */
async function deviceHealth(device: Fetcher): Promise<DeviceHealth> {
  try {
    const response = await device.fetch('https://device/v1/health', { signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS) })
    if (!response.ok) return { status: 'failed', error: `device_health: answered ${response.status}` }
    const body = (await response.json()) as { schema?: unknown; serverKey?: unknown; previousServerKeyId?: unknown }
    return { status: 'ok', schema: typeof body.schema === 'number' ? body.schema : null, keyIds: keyIdsOf(body) }
  } catch (error) {
    return { status: 'failed', error: `device_health: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * The items a run did not judge, so it leaves them as they are instead of counting a clean run. That is every item of a
 * release past the release cap or held back by the stats row cap, and the `regression` item of a judged release whose
 * previous release was held back, or may be past the cap (`truncated` and no previous release in the live set). A
 * stopped release is not here: it is never checked, and its items resolve. The ramp check judges every current ramp at
 * every run, whatever the live set or the stats read left out, so its two kinds are never left alone.
 */
function leaveAlone(
  allLive: readonly LiveRelease[],
  held: readonly LiveRelease[],
  pastCap: ReadonlySet<string>,
  truncated: boolean,
): ((item: ItemRow) => boolean) | undefined {
  if (held.length === 0 && pastCap.size === 0) return undefined
  const heldIds = new Set(held.map((release) => release.id))
  const regressionLeft = new Set(
    allLive.flatMap((release) => {
      if (heldIds.has(release.id)) return []
      const previous = pickPrevious(release, allLive)
      return (previous !== null && heldIds.has(previous.id)) || (previous === null && truncated) ? [release.id] : []
    }),
  )
  return (item) =>
    item.kind !== 'ramp_held' &&
    item.kind !== 'ramp_waiting' &&
    item.release_id !== null &&
    (heldIds.has(item.release_id) ||
      pastCap.has(item.release_id) ||
      (item.kind === 'regression' && regressionLeft.has(item.release_id)))
}

/** Reads what a run needs and decides what it would do. Never writes. */
export async function decide(env: ChecksEnv, now: Date, options: RunOptions = {}): Promise<Plan> {
  const releaseCap = options.releaseCap ?? RELEASE_CAP
  const statRowCap = options.statRowCap ?? STAT_ROW_CAP
  const db = env.DB

  const [settingsRows, liveRows, statRows, health, signedApps, rampRows] = await Promise.all([
    db.prepare(SETTINGS_SQL).all<SettingsRow>(),
    db
      .prepare(LIVE_SQL)
      .bind(releaseCap + 1)
      .all<LiveRelease>(),
    db
      .prepare(STATS_SQL)
      .bind(releaseCap, windowStart(now, SUMMARY_DAYS), windowStart(now, 1), statRowCap)
      .all<StatRow>(),
    env.DEVICE ? deviceHealth(env.DEVICE) : Promise.resolve(null),
    db.prepare(SIGNED_APPS_SQL).all<{ app_id: string; key_id: string | null }>(),
    db
      .prepare(RAMPS_SQL)
      .bind(...rampsBinds(now))
      .all<RampReadRow>(),
  ])

  const settings = effectiveSettings(settingsRows.results)
  const truncated = liveRows.results.length > releaseCap
  const allLive = liveRows.results.slice(0, releaseCap)

  // A stats read that reached its row cap was cut short, and its last release may be missing rows. A release judged on
  // part of its rows would look healthy or silent, so that release and every older one are skipped this run. The newer
  // ones were read in full, a release with no rows among them simply had no events, and they are judged as usual.
  let live = allLive
  let statResults = statRows.results
  let held: LiveRelease[] = []
  const last = statResults.at(-1)
  if (last !== undefined && statResults.length >= statRowCap) {
    if (statResults.every((row) => row.release_id === last.release_id)) {
      // Even the newest release's rows fill the read, so there is nothing to judge a release on.
      const error = `stats_truncated: one release has ${statRowCap} or more stats rows, more than a run can read at once`
      return { changes: [], rampChanges: [], skipped: 0, send: [], error, failed: true }
    }
    live = allLive.filter((release) => release.seq > last.seq)
    held = allLive.filter((release) => release.seq <= last.seq)
    statResults = statResults.filter((row) => row.seq > last.seq)
  }
  // The releases past the cap are not checked at all. Their ids need one more read, and only a deployment with more than
  // 100 enabled releases pays it. The order is the live read's, so the ids are the ones it left out.
  const pastCap = new Set(
    truncated
      ? (
          await db
            .prepare('SELECT id FROM releases WHERE enabled = 1 ORDER BY seq DESC LIMIT -1 OFFSET ?')
            .bind(releaseCap)
            .all<{ id: string }>()
        ).results.map((row) => row.id)
      : [],
  )
  const cut = pastCap.size

  const evaluation = evaluate({
    live,
    counts: countsOf(statResults),
    settings: settingsByKind(settings),
    now,
    // With the older releases held back, a release's previous one may be missing from `live`, as with the release cap.
    truncated: truncated || held.length > 0,
  })
  // The ramp check does not depend on the live set or the stats read: it judges every current ramp from its own read. Each
  // change draws the `op` its write gives the ramp row, once, so a retry of an unapplied batch writes the same rows.
  const rampChanges: RampChange[] = evaluateRamps({ ramps: rampRows.results, now }).map((change) => ({
    ...change,
    op: randomToken(12),
  }))
  const findings: Finding[] = [...evaluation.findings, ...rampFindings(rampChanges)]
  const undecided = new Set<CheckKind>()
  const notes: string[] = []
  // The `new_error_group` check: one more read, for the releases that pass the minimum sample. A failed read leaves the
  // kind's open items as they are for this run.
  const groupSetting = settingsByKind(settings).get('new_error_group')
  if (groupSetting?.enabled === true) {
    const counts = countsOf(statResults)
    const sampled = live.filter(
      (release) => (counts.get(release.id)?.applied ?? 0) >= (groupSetting.minSample as number),
    )
    try {
      const groups =
        sampled.length === 0
          ? []
          : (
              await db
                .prepare(GROUPS_SQL)
                .bind(JSON.stringify(sampled.map((release) => release.id)), windowStart(now, 2))
                .all<GroupRead>()
            ).results
      findings.push(
        ...newGroupFindings(
          sampled.map((release) => ({
            release,
            applied: counts.get(release.id)?.applied ?? 0,
            groups: groups.filter((group) => group.release_id === release.id),
          })),
          settingsByKind(settings),
        ),
      )
    } catch (error) {
      notes.push(`error_groups: ${error instanceof Error ? error.message : String(error)}`)
      undecided.add('new_error_group')
    }
  }
  if (held.length > 0) notes.push(skippedNote(held.length))
  const outdated = settingsByKind(settings).get('server_outdated')?.enabled === true
  if (health === null) {
    // Docker: one process serves both, so there is no device Worker to ask. An item already open is left as it is.
    undecided.add('server_outdated')
  } else if (health.status === 'failed') {
    notes.push(health.error)
    undecided.add('server_outdated')
  } else if (outdated && (health.schema === null || health.schema < __TORQ_SCHEMA__)) {
    findings.push(outdatedFinding(health.schema, __TORQ_SCHEMA__))
  }

  // The server keys the server holds. On Docker one process is the server, so the check asks its own health function.
  const keyIds =
    health === null ? keyIdsOf(await healthBody(env, { keys: true })) : health.status === 'ok' ? health.keyIds : null
  if (keyIds === null) undecided.add('server_keys')
  else if (settingsByKind(settings).get('server_keys')?.enabled === true) {
    for (const { app_id: appId, key_id: key } of signedApps.results) {
      if (key === null) findings.push(serverKeysFinding(appId, 'no_statement'))
      else if (!keyIds.has(key)) findings.push(serverKeysFinding(appId, 'key_missing'))
    }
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
    leave: leaveAlone(allLive, held, pastCap, truncated),
  })
  const error = notes.length > 0 ? notes.join('; ') : null
  return {
    changes,
    rampChanges,
    skipped: cut + held.length + evaluation.regressionSkipped,
    send: [],
    error,
    failed: false,
  }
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
    ramps: plan.rampChanges.map(plannedRamp),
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
      // In order: the check items (with auto-pause, so it lands first), the ramp check's writes, the ramp items, which are
      // conditional on what those wrote, and the outbox rows, so a hold's message goes out in this run.
      const checkChanges = plan.changes.filter((change) => !isRampChange(change))
      const rampItems = plan.changes.filter(isRampChange)
      const statements = () => [
        ...changeStatements(db, checkChanges, now),
        ...rampStatements(db, plan.rampChanges, now),
        ...changeStatements(db, rampItems, now),
        ...notifyStatements(db, now),
      ]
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
