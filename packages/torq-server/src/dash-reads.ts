// The console's read routes (dashboard.md, "Console API"). A GET handler changes no release, member, item or setting.
import {
  EVENT_ACTIONS,
  armCounts,
  latestCompleteDay,
  type AuditEntry,
  type AuditResponse,
  type ChannelDaysResponse,
  type ChannelRelease,
  type CompareResponse,
  type DashBinariesResponse,
  type DashBinary,
  type DashBinaryFrameworksResponse,
  type InsightsRow,
  type OpenAlert,
  type Platform,
  type PreviousRelease,
  type ProjectChannel,
  type ProjectsResponse,
  type ReleaseDay,
  type ReleaseResponse,
  type ReleaseSummary,
  type ReleasesResponse,
} from 'torq-protocol'
import { bundleBytecodeVersion } from './bytecode'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { readSourceMap } from './dash-maps'
import { HttpError, json } from './http'
import { previousRelease, releaseState, toDashRelease, type ReleaseReadRow, type ReleaseRow } from './releases'
import {
  SUMMARY_DAYS,
  activeTotals,
  channelRows,
  embeddedId,
  releaseSummaries,
  summariesOf,
  windowDays,
  windowStart,
  type Channel,
} from './stats'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100
/** How many events a chart gets. One more is read, to know whether older ones were left out. */
const EVENT_LIMIT = 200

export function requireQuery(url: URL, key: string): string {
  const value = url.searchParams.get(key)
  if (!value) throw new HttpError('invalid_request', `${key} is required`)
  return value
}

export function platformQuery(url: URL): Platform {
  const platform = requireQuery(url, 'platform')
  if (platform !== 'ios' && platform !== 'android') {
    throw new HttpError('invalid_request', 'platform must be ios or android')
  }
  return platform
}

export function channelQuery(url: URL): Channel {
  return { appId: requireQuery(url, 'appId'), platform: platformQuery(url), channel: requireQuery(url, 'channel') }
}

export function intQuery(url: URL, key: string, fallback: number, max: number): number {
  const raw = url.searchParams.get(key)
  if (raw === null) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new HttpError('invalid_request', `${key} must be an integer from 1 to ${max}`)
  }
  return value
}

/** `?before=<cursor>&limit=<n>`: the cursor is a number (a `seq` or an audit `id`), the limit 1 to 100, default 50. */
export function pageQuery(url: URL): { before: number | null; limit: number } {
  const raw = url.searchParams.get('before')
  const before = raw === null ? null : Number(raw)
  if (before !== null && (!Number.isInteger(before) || before < 1)) {
    throw new HttpError('invalid_request', 'before must be a positive integer')
  }
  return { before, limit: intQuery(url, 'limit', DEFAULT_LIMIT, MAX_LIMIT) }
}

// ---- Audit rows ---------------------------------------------------------------------------------------------------

interface AuditRow {
  id: number
  at: string
  actor: string
  action: string
  target: string | null
  detail: string | null
  actor_name: string | null
  channel: string | null
  label: number | null
}

// `channel` is `ios/production` when the row's target is a release or an experiment, so the audit log can say where a change was made.
const AUDIT_SELECT = `SELECT a.id, a.at, a.actor, a.action, a.target, a.detail, u.name AS actor_name,
    COALESCE(r.platform || '/' || r.channel, e.platform || '/' || e.channel) AS channel, r.label AS label FROM audit a
  LEFT JOIN users u ON u.id = substr(a.actor, 6) AND a.actor LIKE 'user:%'
  LEFT JOIN releases r ON r.id = a.target
  LEFT JOIN experiments e ON e.id = a.target`

function toEntry(row: AuditRow): AuditEntry {
  let detail: AuditEntry['detail'] = null
  try {
    const parsed: unknown = row.detail === null ? null : JSON.parse(row.detail)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) detail = parsed as AuditEntry['detail']
  } catch {
    // A detail that is not JSON is shown as none.
  }
  return {
    id: row.id,
    at: row.at,
    actor: row.actor,
    actorName: row.actor === 'admin-token' ? 'Admin token' : row.actor_name,
    action: row.action,
    target: row.target,
    channel: row.channel,
    label: row.label,
    detail,
  }
}

/** A release's audit rows, newest first, or every row. Exported so a test can show the plan uses `audit_target`. */
export const AUDIT_SQL = (filtered: { target: boolean; before: boolean; action?: boolean }): string =>
  `${AUDIT_SELECT} WHERE ${[
    filtered.target ? 'a.target = ?' : '1 = 1',
    filtered.action ? 'a.action = ?' : '1 = 1',
    filtered.before ? 'a.id < ?' : '1 = 1',
  ].join(' AND ')}
   ORDER BY a.id DESC LIMIT ?`

export async function audit({ env, url }: DashContext): Promise<Response> {
  const target = url.searchParams.get('target')
  const action = url.searchParams.get('action')
  const { before, limit } = pageQuery(url)
  const binds: (string | number)[] = []
  if (target !== null) binds.push(target)
  if (action !== null) binds.push(action)
  if (before !== null) binds.push(before)
  const { results } = await env.DB.prepare(
    AUDIT_SQL({ target: target !== null, before: before !== null, action: action !== null }),
  )
    .bind(...binds, limit)
    .all<AuditRow>()
  const body: AuditResponse = { entries: results.map(toEntry) }
  return json(body)
}

/**
 * The channel's open or acknowledged alerts, newest first. `+app_id` keeps the planner off the unique (app_id, number)
 * index, which it would walk backwards to skip the sort and so read every item the app ever had; it reads the open
 * alerts through `items_state_severity` and sorts those.
 */
export const CHANNEL_ALERTS_SQL = `SELECT release_id, number, first_at, auto_paused_at FROM items
  WHERE state IN ('open', 'acknowledged') AND severity = 'alert' AND +app_id = ? AND platform = ? AND channel = ?
  ORDER BY number DESC`

/**
 * A `ramps` row as one JSON object with the API's `Ramp` fields. `steps` and `detail` are stored as JSON text, so
 * `json()` keeps them objects. The release reads join it, and so does `ramps.ts`, so there is one mapping.
 */
export const RAMP_JSON_SQL = (alias: string): string =>
  `json_object('releaseId', ${alias}.release_id, 'appId', ${alias}.app_id, 'platform', ${alias}.platform,
    'channel', ${alias}.channel, 'frameworkId', ${alias}.framework_id, 'steps', json(${alias}.steps),
    'step', ${alias}.step, 'dwellMinutes', ${alias}.dwell_minutes, 'threshold', ${alias}.threshold,
    'minSample', ${alias}.min_sample, 'referenceDevices', ${alias}.reference_devices, 'state', ${alias}.state,
    'stepStartedAt', ${alias}.step_started_at, 'stepFrom', ${alias}.step_from, 'reason', ${alias}.reason,
    'detail', json(${alias}.detail), 'checkedAt', ${alias}.checked_at, 'endReason', ${alias}.end_reason,
    'createdBy', ${alias}.created_by, 'createdAt', ${alias}.created_at, 'endedBy', ${alias}.ended_by,
    'endedAt', ${alias}.ended_at)`

/**
 * A release row with what the console shows beside it: its experiment's name, and whether a device has ever run it (a
 * `downloaded` stats row exists). The `EXISTS` reads the release's own `stats` rows in key order and stops at the first
 * `downloaded` one.
 */
export const RELEASE_READ_SQL = `SELECT r.*, e.name AS experiment_name,
    EXISTS (SELECT 1 FROM stats s WHERE s.release_id = r.id AND s.event = 'downloaded') AS ever_run,
    (SELECT ${RAMP_JSON_SQL('p')} FROM ramps p WHERE p.release_id = r.id) AS ramp_json
  FROM releases r LEFT JOIN experiments e ON e.id = r.experiment_id`

const EVENT_MARKS = EVENT_ACTIONS.map(() => '?').join(',')

/**
 * The audit rows that mark a chart: the eight event actions inside the window, the newest 200, oldest first. A release's
 * are the rows whose `target` is its id; a channel's are the rows of its releases.
 */
export const EVENTS_SQL = (scope: 'release' | 'channel'): string =>
  `${AUDIT_SELECT} WHERE ${
    scope === 'release'
      ? 'a.target = ?'
      : 'a.target IN (SELECT id FROM releases WHERE app_id = ? AND platform = ? AND channel = ?)'
  } AND a.at >= ? AND a.action IN (${EVENT_MARKS}) ORDER BY a.id DESC LIMIT ${EVENT_LIMIT + 1}`

async function events(
  db: D1Database,
  scope: { release: string } | { channel: Channel },
  since: string,
): Promise<{ events: AuditEntry[]; eventsTruncated: boolean }> {
  const where =
    'release' in scope ? [scope.release] : [scope.channel.appId, scope.channel.platform, scope.channel.channel]
  const { results } = await db
    .prepare(EVENTS_SQL('release' in scope ? 'release' : 'channel'))
    .bind(...where, `${since}T00:00:00.000Z`, ...EVENT_ACTIONS)
    .all<AuditRow>()
  const newest = results.slice(0, EVENT_LIMIT)
  return { events: newest.reverse().map(toEntry), eventsTruncated: results.length > EVENT_LIMIT }
}

// ---- Projects, releases, charts -----------------------------------------------------------------------------------

function channelRelease(row: ReleaseRow, summary: ReleaseSummary): ChannelRelease {
  return { ...summary, label: row.label, state: releaseState(row), rolloutPercent: row.rollout_percent }
}

/**
 * The stats rows the projects page uses, and no others. The page shows each channel's live release and its rolling-out
 * ones (the `shown` releases), and `summarize` reads from the channel's rows:
 *
 * 1. each shown release's own rows in the window, every event;
 * 2. every other release's `active` count on the latest complete day, and the embedded bundle's: they are the adoption
 *    denominator, the channel's devices (not device-days) on that day;
 * 3. the embedded bundle's `hook_not_run` rows in the window, which feed the not-marked warning.
 *
 * A stopped or superseded release keeps getting `active` rows while a device runs it, and its other rows are never
 * shown, so they are not read. Every part seeks the primary key (release id, day) per id. Binds: the first day of the
 * window, and the latest complete day.
 */
export const PROJECT_STATS_SQL = `WITH live AS (SELECT MAX(seq) FROM releases WHERE enabled = 1 GROUP BY app_id, platform, channel),
  shown AS (SELECT id FROM releases WHERE seq IN live
    UNION SELECT id FROM releases WHERE enabled = 1 AND paused = 0 AND rollout_percent < 100)
SELECT release_id, day, event, reason, count FROM stats WHERE day >= ?1 AND release_id IN shown
UNION ALL
SELECT release_id, day, event, reason, count FROM stats WHERE day = ?2 AND event = 'active' AND release_id NOT IN shown
  AND release_id IN (SELECT id FROM releases UNION SELECT 'embedded:' || app_id || ':' || platform || ':' || channel FROM releases)
UNION ALL
SELECT release_id, day, event, reason, count FROM stats WHERE day >= ?1 AND event = 'hook_not_run'
  AND release_id IN (SELECT 'embedded:' || app_id || ':' || platform || ':' || channel FROM releases)`

/**
 * Every project, with its channels. A channel's `live` is its newest enabled release, paused or not (null when all
 * are stopped), and `rollingOut` lists its enabled, unpaused releases under 100%, newest first.
 */
export async function projects({ env, request }: DashContext): Promise<Response> {
  const now = requestNow(env, request)
  const [releases, names, stats, open] = await env.DB.batch<unknown>([
    env.DB.prepare(
      'SELECT seq, id, label, app_id, platform, channel, enabled, paused, rollout_percent FROM releases ORDER BY seq DESC',
    ),
    env.DB.prepare('SELECT app_id, name, feedback_enabled, error_reports FROM project_settings'),
    env.DB.prepare(PROJECT_STATS_SQL).bind(windowStart(now, SUMMARY_DAYS), latestCompleteDay(now)),
    // Items that are open or acknowledged, per channel, and how many of them are alerts (not reports or reminders).
    // The deployment's own item has no channel.
    env.DB.prepare(
      `SELECT app_id, platform, channel, COUNT(*) AS n, COALESCE(SUM(severity = 'alert'), 0) AS alerts FROM items
       WHERE state IN ('open', 'acknowledged') AND platform IS NOT NULL GROUP BY app_id, platform, channel`,
    ),
  ])
  const openCounts = new Map(
    ((open?.results ?? []) as { app_id: string; platform: string; channel: string; n: number; alerts: number }[]).map(
      (r) => [`${r.app_id}\u0000${r.platform}\u0000${r.channel}`, r],
    ),
  )

  const releaseRows = (releases?.results ?? []) as unknown as ReleaseRow[]
  const channelOf = new Map<string, Channel>()
  const byChannel = new Map<string, { channel: Channel; releases: ReleaseRow[] }>()
  for (const row of releaseRows) {
    const channel: Channel = { appId: row.app_id, platform: row.platform, channel: row.channel }
    const key = embeddedId(channel)
    channelOf.set(row.id, channel)
    const entry = byChannel.get(key) ?? { channel, releases: [] }
    entry.releases.push(row)
    byChannel.set(key, entry)
  }

  const rowsByChannel = new Map<string, InsightsRow[]>()
  for (const stat of (stats?.results ?? []) as {
    release_id: string
    day: string
    event: string
    reason: string
    count: number
  }[]) {
    const channel = channelOf.get(stat.release_id)
    const key = channel ? embeddedId(channel) : stat.release_id.startsWith('embedded:') ? stat.release_id : null
    if (key === null || !byChannel.has(key)) continue
    const list = rowsByChannel.get(key) ?? []
    list.push({ releaseId: stat.release_id, day: stat.day, event: stat.event, reason: stat.reason, count: stat.count })
    rowsByChannel.set(key, list)
  }

  const settings = new Map(
    (
      (names?.results ?? []) as {
        app_id: string
        name: string | null
        feedback_enabled: number
        error_reports: number
      }[]
    ).map((r) => [r.app_id, r]),
  )
  const apps = new Map<string, ProjectChannel[]>()
  for (const [key, { channel, releases: list }] of byChannel) {
    const enabled = list.filter((r) => r.enabled === 1)
    const summaries = summariesOf(
      rowsByChannel.get(key) ?? [],
      enabled.map((r) => r.id),
      now,
    )
    const withSummary = (row: ReleaseRow): ChannelRelease =>
      channelRelease(row, summaries.get(row.id) as ReleaseSummary)
    const live = enabled[0]
    const opened = openCounts.get(`${channel.appId}\u0000${channel.platform}\u0000${channel.channel}`)
    const entry: ProjectChannel = {
      platform: channel.platform,
      channel: channel.channel,
      live: live ? withSummary(live) : null,
      rollingOut: enabled.filter((r) => r.paused === 0 && r.rollout_percent < 100).map(withSummary),
      openItems: opened?.n ?? 0,
      openAlerts: opened?.alerts ?? 0,
    }
    apps.set(channel.appId, [...(apps.get(channel.appId) ?? []), entry])
  }
  const body: ProjectsResponse = {
    projects: [...apps]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([appId, channels]) => ({
        appId,
        name: settings.get(appId)?.name ?? null,
        feedbackEnabled: settings.get(appId)?.feedback_enabled === 1,
        // No row means on.
        errorReports: settings.get(appId)?.error_reports !== 0,
        channels: channels.sort((a, b) => a.platform.localeCompare(b.platform) || a.channel.localeCompare(b.channel)),
      })),
  }
  return json(body)
}

interface AlertRow {
  release_id: string | null
  number: number
  first_at: string
  auto_paused_at: string | null
}

const toOpenAlert = (row: Omit<AlertRow, 'release_id'>): OpenAlert => ({
  number: row.number,
  openedAt: row.first_at,
  autoPausedAt: row.auto_paused_at,
})

/** Each release's newest alert, from rows already ordered newest first. */
function newestAlerts(rows: AlertRow[]): Map<string, OpenAlert> {
  const byRelease = new Map<string, OpenAlert>()
  for (const row of rows) {
    if (row.release_id !== null && !byRelease.has(row.release_id)) byRelease.set(row.release_id, toOpenAlert(row))
  }
  return byRelease
}

export async function releases({ env, request, url }: DashContext): Promise<Response> {
  const channel = channelQuery(url)
  const { before, limit } = pageQuery(url)
  const now = requestNow(env, request)
  const [listed, rows, alerts] = await Promise.all([
    env.DB.prepare(
      `${RELEASE_READ_SQL} WHERE r.app_id = ? AND r.platform = ? AND r.channel = ?${before === null ? '' : ' AND r.seq < ?'}
       ORDER BY r.seq DESC LIMIT ?`,
    )
      .bind(channel.appId, channel.platform, channel.channel, ...(before === null ? [] : [before]), limit)
      .all<ReleaseReadRow>(),
    channelRows(env.DB, channel, windowStart(now, SUMMARY_DAYS)),
    // One read for the whole page: the channel's open or acknowledged alerts, newest first, so the first one seen for a
    // release is its newest.
    env.DB.prepare(CHANNEL_ALERTS_SQL).bind(channel.appId, channel.platform, channel.channel).all<AlertRow>(),
  ])
  const alertOf = newestAlerts(alerts.results)
  const summaries = summariesOf(
    rows,
    listed.results.map((r) => r.id),
    now,
  )
  const body: ReleasesResponse = {
    releases: listed.results.map((row) => ({
      ...toDashRelease(row),
      summary: summaries.get(row.id) as ReleaseSummary,
      openAlert: alertOf.get(row.id) ?? null,
    })),
    activeOnDay: activeTotals(rows, channel, now),
  }
  return json(body)
}

export async function channelDays({ env, request, url }: DashContext): Promise<Response> {
  const channel = channelQuery(url)
  const days = intQuery(url, 'days', 14, 90)
  const now = requestNow(env, request)
  const since = windowStart(now, days)
  const [rows, marked] = await Promise.all([
    env.DB.prepare(
      `SELECT release_id, day, count FROM stats
       WHERE event = 'active' AND day >= ? AND (release_id = ? OR release_id IN
         (SELECT id FROM releases WHERE app_id = ? AND platform = ? AND channel = ?))`,
    )
      .bind(since, embeddedId(channel), channel.appId, channel.platform, channel.channel)
      .all<{ release_id: string; day: string; count: number }>(),
    events(env.DB, { channel }, since),
  ])
  const active = new Map<string, Record<string, number>>(windowDays(now, days).map((day) => [day, {}]))
  for (const row of rows.results) {
    const key = row.release_id === embeddedId(channel) ? 'embedded' : row.release_id
    const day = active.get(row.day)
    if (day) day[key] = (day[key] ?? 0) + row.count
  }
  const body: ChannelDaysResponse = {
    days: [...active].map(([day, counts]) => ({ day, active: counts })),
    ...marked,
  }
  return json(body)
}

function releaseDays(rows: { day: string; event: string; reason: string; count: number }[], now: Date, days: number) {
  const byDay = new Map<string, ReleaseDay>(
    windowDays(now, days).map((day) => [
      day,
      { day, downloaded: 0, applied: 0, active: 0, failed: 0, jsError: 0, reasons: {}, rejectedReasons: {} },
    ]),
  )
  for (const row of rows) {
    const entry = byDay.get(row.day)
    if (!entry) continue
    if (row.event === 'downloaded') entry.downloaded += row.count
    else if (row.event === 'applied') entry.applied += row.count
    else if (row.event === 'active') entry.active += row.count
    else if (row.event === 'js_error') entry.jsError += row.count
    else if (row.event === 'failed') {
      entry.failed += row.count
      if (row.reason !== '') entry.reasons[row.reason] = (entry.reasons[row.reason] ?? 0) + row.count
    } else if (row.event === 'answer_rejected' && row.reason !== '') {
      entry.rejectedReasons[row.reason] = (entry.rejectedReasons[row.reason] ?? 0) + row.count
    }
  }
  return [...byDay.values()]
}

export async function release({ env, request, url }: DashContext, match: RegExpExecArray): Promise<Response> {
  const id = decodeURIComponent(match[1] ?? '')
  const days = intQuery(url, 'days', 30, 90)
  const now = requestNow(env, request)
  const row = await env.DB.prepare(`${RELEASE_READ_SQL} WHERE r.id = ?`).bind(id).first<ReleaseReadRow>()
  if (!row) throw new HttpError('not_found', 'no such release')
  const channel: Channel = { appId: row.app_id, platform: row.platform, channel: row.channel }

  const before = await previousRelease(env.DB, row)
  const ids = before ? [row.id, before.id] : [row.id]
  const [summaries, series, marked, alert, bytecodeVersion, sourceMap] = await Promise.all([
    releaseSummaries(env.DB, channel, ids, now),
    env.DB.prepare('SELECT day, event, reason, count FROM stats WHERE release_id = ? AND day >= ?')
      .bind(row.id, windowStart(now, days))
      .all<{ day: string; event: string; reason: string; count: number }>(),
    events(env.DB, { release: row.id }, windowStart(now, days)),
    // The newest alert that still needs someone: open or acknowledged. Reads the open and acknowledged alerts, then filters.
    env.DB.prepare(
      `SELECT number, first_at, auto_paused_at FROM items WHERE state IN ('open', 'acknowledged') AND severity = 'alert'
       AND release_id = ? ORDER BY number DESC LIMIT 1`,
    )
      .bind(row.id)
      .first<Omit<AlertRow, 'release_id'>>(),
    bundleBytecodeVersion(env.BUNDLES, row.bundle_sha256),
    readSourceMap(env.DB, row.id),
  ])
  const previous: PreviousRelease | null = before
    ? { id: before.id, state: releaseState(before), summary: summaries.get(before.id) as ReleaseSummary }
    : null
  const body: ReleaseResponse = {
    release: toDashRelease(row),
    openAlert: alert ? toOpenAlert(alert) : null,
    bytecodeVersion,
    sourceMap,
    summary: summaries.get(row.id) as ReleaseSummary,
    days: releaseDays(series.results, now, days),
    ...marked,
    previous,
  }
  return json(body)
}

/** Two releases of one channel, counted over the same days with the same function as the CLI (experiments.md, section 5). */
export async function compare({ env, request, url }: DashContext): Promise<Response> {
  const aId = requireQuery(url, 'a')
  const bId = requireQuery(url, 'b')
  const days = intQuery(url, 'days', 14, 90)
  const now = requestNow(env, request)
  const since = windowStart(now, days)
  const until = windowDays(now, 1)[0] as string
  const [listed, series] = await Promise.all([
    env.DB.prepare('SELECT * FROM releases WHERE id IN (?, ?)').bind(aId, bId).all<ReleaseRow>(),
    env.DB.prepare('SELECT release_id, day, event, reason, count FROM stats WHERE release_id IN (?, ?) AND day >= ?')
      .bind(aId, bId, since)
      .all<{ release_id: string; day: string; event: string; reason: string; count: number }>(),
  ])
  const a = listed.results.find((r) => r.id === aId)
  const b = listed.results.find((r) => r.id === bId)
  if (!a || !b) throw new HttpError('not_found', 'no such release')
  if (a.app_id !== b.app_id || a.platform !== b.platform || a.channel !== b.channel) {
    throw new HttpError('invalid_request', 'a and b must be releases of the same app, platform and channel')
  }
  const rows: InsightsRow[] = series.results.map((r) => ({
    releaseId: r.release_id,
    day: r.day,
    event: r.event,
    reason: r.reason,
    count: r.count,
  }))
  const body: CompareResponse = {
    since,
    until,
    a: { release: toDashRelease(a), counts: armCounts(rows, aId, since, until) },
    b: { release: toDashRelease(b), counts: armCounts(rows, bId, since, until) },
    days: windowDays(now, days).map((day) => ({
      day,
      releases: { [aId]: armCounts(rows, aId, day, day), [bId]: armCounts(rows, bId, day, day) },
    })),
  }
  return json(body)
}

/** What `BINARY_SELECT` returns for a row of `binaries`. */
export interface BinaryRow {
  framework_id: string
  binary_version: string
  first_seen: string
  launched: number
  min_seq: number
  registered_at: string | null
  framework: string
  engine: string | null
  bytecode_version: number | null
  reported_bytecode_version: number | null
  bundle_sha256: string | null
  registered_channel: string | null
  registration_id: string | null
  gets_now: string | null
}

/**
 * The dash read of `binaries`: ends before `WHERE`, and binds the asked channel as `?1`. `getsNow` is the newest enabled,
 * unpaused release above the row's `min_seq` on that channel. Binaries keep their
 * framework (migration 0013), so only releases of the binary's framework count. A row not launched yet was registered
 * for the channels in `binary_channels` (migration 0019), and its devices never ask another, so it gets nothing from
 * the others. When the build is registered for the asked channel, the channel, bundle hash, time and registration are
 * that channel's own; otherwise they are the first registration's. Channel rows count only for a row that is registered:
 * ones left by a hand-deleted row wait, unread, until the next registration replaces them. A row a console Worker built before 0019
 * registered while 0019 was already applied has no `binary_channels` row, so its `registered_channel` stands in for it.
 */
export const BINARY_SELECT = `SELECT b.framework_id, b.binary_version, b.first_seen, b.launched, b.min_seq,
       IIF(ch.channel IS NULL, b.registered_at, ch.registered_at) AS registered_at,
       b.framework, b.engine, b.bytecode_version, b.reported_bytecode_version,
       IIF(ch.channel IS NULL, b.bundle_sha256, ch.bundle_sha256) AS bundle_sha256,
       COALESCE(ch.channel, b.registered_channel) AS registered_channel,
       IIF(ch.channel IS NULL, b.registration_id, ch.registration_id) AS registration_id,
       (SELECT r.id FROM releases r WHERE r.app_id = b.app_id AND r.platform = b.platform AND r.channel = ?1
          AND r.framework_id = b.framework_id AND r.framework = b.framework AND r.enabled = 1 AND r.paused = 0 AND r.seq > b.min_seq
          AND (b.launched = 1 OR ch.channel IS NOT NULL
               OR (b.registered_channel = ?1 AND b.registered_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM binary_channels c
                 WHERE c.app_id = b.app_id AND c.platform = b.platform AND c.framework_id = b.framework_id
                 AND c.binary_version = b.binary_version)))
        ORDER BY r.seq DESC LIMIT 1) AS gets_now
     FROM binaries b
     LEFT JOIN binary_channels ch ON ch.app_id = b.app_id AND ch.platform = b.platform
       AND ch.framework_id = b.framework_id AND ch.binary_version = b.binary_version AND ch.channel = ?1
       AND b.registered_at IS NOT NULL`

export function toDashBinary(r: BinaryRow): DashBinary {
  return {
    frameworkId: r.framework_id,
    binaryVersion: r.binary_version,
    // A registration puts its own time in `first_seen`; it is the first launch only once `launched` is 1.
    firstSeen: r.launched === 1 ? r.first_seen : null,
    getsNow: r.gets_now,
    source: r.launched === 1 ? 'reported' : 'registered',
    registeredAt: r.registered_at,
    framework: r.framework,
    engine: r.engine,
    bytecodeVersion: r.bytecode_version,
    reportedBytecodeVersion: r.reported_bytecode_version,
    bundleSha256: r.bundle_sha256,
    channel: r.registered_channel,
  }
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** The `group=framework` form: one entry per framework id, with no row limit, because `publish` must see every id. */
async function binaryFrameworks(
  db: D1Database,
  appId: string,
  platform: Platform,
): Promise<DashBinaryFrameworksResponse> {
  const { results } = await db
    .prepare(
      // One entry per registered channel of a version, and one for a version nobody registered.
      `SELECT b.framework_id, MIN(CASE WHEN b.launched = 1 THEN b.first_seen END) AS first_seen,
         MAX(b.launched) AS launched, MIN(b.registered_at) AS registered_at, MAX(b.signed_answers) AS signed_answers,
         json_group_array(json_object('binaryVersion', b.binary_version,
           'firstSeen', CASE WHEN b.launched = 1 THEN b.first_seen END,
           'registeredAt', IIF(c.channel IS NULL, b.registered_at, c.registered_at),
           'channel', COALESCE(c.channel, b.registered_channel),
           'commit', IIF(c.channel IS NULL, b.registered_commit, c.registered_commit))) AS versions
       FROM binaries b
       LEFT JOIN binary_channels c ON c.app_id = b.app_id AND c.platform = b.platform
         AND c.framework_id = b.framework_id AND c.binary_version = b.binary_version AND b.registered_at IS NOT NULL
       WHERE b.app_id = ? AND b.platform = ? GROUP BY b.framework_id
       ORDER BY MIN(b.first_seen) DESC, b.framework_id`,
    )
    .bind(appId, platform)
    .all<{
      framework_id: string
      first_seen: string | null
      launched: number
      registered_at: string | null
      signed_answers: number
      versions: string
    }>()
  return {
    frameworks: results.map((r) => ({
      frameworkId: r.framework_id,
      firstSeen: r.first_seen,
      registeredAt: r.registered_at,
      source: r.launched === 1 ? 'reported' : 'registered',
      // `json_group_array` keeps no order.
      versions: (JSON.parse(r.versions) as DashBinaryFrameworksResponse['frameworks'][number]['versions']).sort(
        (a, b) => byText(a.binaryVersion, b.binaryVersion) || byText(a.channel ?? '', b.channel ?? ''),
      ),
      signedAnswers: r.signed_answers === 1,
    })),
  }
}

export async function binaries({ env, url }: DashContext): Promise<Response> {
  const appId = requireQuery(url, 'appId')
  const platform = platformQuery(url)
  if (url.searchParams.get('group') === 'framework') return json(await binaryFrameworks(env.DB, appId, platform))
  // A binary is known by its framework id and version, which no channel owns. With a channel, `getsNow` says which
  // release a new install of that binary gets there.
  const channel = url.searchParams.get('channel')
  const { results } = await env.DB.prepare(
    `${BINARY_SELECT} WHERE b.app_id = ?2 AND b.platform = ?3
     ORDER BY b.first_seen DESC, b.framework_id, b.binary_version LIMIT ${MAX_LIMIT}`,
  )
    .bind(channel ?? '', appId, platform)
    .all<BinaryRow>()
  const body: DashBinariesResponse = { binaries: results.map(toDashBinary) }
  return json(body)
}
