// Reading `stats` for the console, and turning the rows into the numbers `torq insights` shows.
import {
  activeOnDay,
  latestCompleteDay,
  summarize,
  type InsightsRow,
  type Platform,
  type ReleaseSummary,
} from 'torq-protocol'

/** The window the console's numbers cover, as `torq insights` does by default. */
export const SUMMARY_DAYS = 14

const DAY_MS = 86_400_000

export interface Channel {
  appId: string
  platform: Platform
  channel: string
}

export function embeddedId(channel: Channel): string {
  return `embedded:${channel.appId}:${channel.platform}:${channel.channel}`
}

/** The first UTC day of a window of `days` days that ends today: `days` 14 is today and the 13 days before it. */
export function windowStart(now: Date, days: number): string {
  return new Date(now.getTime() - (days - 1) * DAY_MS).toISOString().slice(0, 10)
}

/** Every UTC day of the window, oldest first. */
export function windowDays(now: Date, days: number): string[] {
  return Array.from({ length: days }, (_, i) =>
    new Date(now.getTime() - (days - 1 - i) * DAY_MS).toISOString().slice(0, 10),
  )
}

interface StatRow {
  release_id: string
  day: string
  event: string
  reason: string
  count: number
}

function toRows(rows: StatRow[]): InsightsRow[] {
  return rows.map((r) => ({ releaseId: r.release_id, day: r.day, event: r.event, reason: r.reason, count: r.count }))
}

const CHANNEL_IDS = 'SELECT id FROM releases WHERE app_id = ? AND platform = ? AND channel = ?'

/** Every stats row of a channel in the window: its releases and its embedded bundle. Same rows as `/v1/admin/insights`. */
export async function channelRows(db: D1Database, channel: Channel, since: string): Promise<InsightsRow[]> {
  const { results } = await db
    .prepare(
      `SELECT release_id, day, event, reason, count FROM stats
       WHERE day >= ? AND (release_id = ? OR release_id IN (${CHANNEL_IDS}))`,
    )
    .bind(since, embeddedId(channel), channel.appId, channel.platform, channel.channel)
    .all<StatRow>()
  return toRows(results)
}

/**
 * The rows `summarize` needs for just these releases: their own rows in the window, the embedded bundle's rows (its
 * `hook_not_run` count feeds a warning), and every other release's `active` count on the adoption day (the adoption
 * denominator). The summaries equal the ones computed from every row of the channel, at a fraction of the reads.
 */
async function releaseRows(db: D1Database, channel: Channel, ids: string[], since: string, adoptionDay: string) {
  const marks = ids.map(() => '?').join(',')
  const { results } = await db
    .prepare(
      `SELECT release_id, day, event, reason, count FROM stats
       WHERE day >= ? AND (release_id IN (${marks}) OR release_id = ?
         OR (day = ? AND event = 'active' AND release_id IN (${CHANNEL_IDS})))`,
    )
    .bind(since, ...ids, embeddedId(channel), adoptionDay, channel.appId, channel.platform, channel.channel)
    .all<StatRow>()
  return toRows(results)
}

/**
 * Summaries for releases that may have no stats at all: such a release gets a zero count, so it has a summary like any
 * other, and adoption 0 (or null when nothing was active that day).
 */
export function summariesOf(rows: InsightsRow[], ids: string[], now: Date): Map<string, ReleaseSummary> {
  const day = latestCompleteDay(now)
  const have = new Set(rows.map((r) => r.releaseId))
  const padded = [
    ...rows,
    ...ids
      .filter((id) => !have.has(id))
      .map((releaseId) => ({ releaseId, day, event: 'active', reason: '', count: 0 })),
  ]
  return new Map(summarize(padded, now).map((s) => [s.releaseId, s]))
}

/** Summaries for these releases of one channel, over the last 14 UTC days. */
export async function releaseSummaries(
  db: D1Database,
  channel: Channel,
  ids: string[],
  now: Date,
): Promise<Map<string, ReleaseSummary>> {
  if (ids.length === 0) return new Map()
  const rows = await releaseRows(db, channel, ids, windowStart(now, SUMMARY_DAYS), latestCompleteDay(now))
  return summariesOf(rows, ids, now)
}

/** Devices (not device-days) on the latest complete UTC day: the total over the channel, and the embedded bundle's. */
export function activeTotals(rows: InsightsRow[], channel: Channel, now: Date) {
  const day = latestCompleteDay(now)
  const active = activeOnDay(rows, day)
  let total = 0
  for (const count of active.values()) total += count
  return { day, total, embedded: active.get(embeddedId(channel)) ?? 0 }
}
