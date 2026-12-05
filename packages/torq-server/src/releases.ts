// Release rules shared by the console's routes and, from PR 11, the device Worker's admin routes: what state a release is
// in, and which release is the previous one. PR 11 adds the write rules (raise, pause, stop, roll back) here.
import type { DashRelease, Platform, ReleaseState } from 'torq-protocol'

export interface ReleaseRow {
  seq: number
  id: string
  app_id: string
  platform: Platform
  channel: string
  framework_id: string
  manifest: string
  signature: string
  bundle_sha256: string
  bundle_size: number
  rollout_percent: number
  enabled: number
  paused: number
  message: string | null
  created_at: string
  updated_at: string | null
}

/** What `pickPrevious` needs of a release: where it is, and where it sits in the order. */
export interface Positioned {
  seq: number
  app_id: string
  platform: string
  channel: string
  framework_id: string
  enabled: number
}

/**
 * The state a badge shows. When states overlap the first that applies wins: stopped, then paused, then rolling out,
 * then live.
 */
export function releaseState(row: Pick<ReleaseRow, 'enabled' | 'paused' | 'rollout_percent'>): ReleaseState {
  if (row.enabled !== 1) return 'stopped'
  if (row.paused === 1) return 'paused'
  return row.rollout_percent < 100 ? 'rolling_out' : 'live'
}

export function toDashRelease(row: ReleaseRow): DashRelease {
  return {
    seq: row.seq,
    id: row.id,
    appId: row.app_id,
    platform: row.platform,
    channel: row.channel,
    frameworkId: row.framework_id,
    manifest: row.manifest,
    signature: row.signature,
    bundleSha256: row.bundle_sha256,
    bundleSize: row.bundle_size,
    rolloutPercent: row.rollout_percent,
    enabled: row.enabled === 1,
    message: row.message,
    createdAt: row.created_at,
    state: releaseState(row),
    paused: row.paused === 1,
    updatedAt: row.updated_at,
  }
}

/**
 * The previous release (dashboard.md, Terms): among the candidates on the same app, platform, channel and framework id
 * that are enabled and have a lower `seq`, the one with the highest `seq`, or null.
 *
 * A stopped release is skipped, because a stopped release is usually a bad one and a bad baseline flatters. A paused
 * one is used. Another framework id is another binary, so it is no fair comparison. The embedded bundle is never a
 * candidate: it has no `releases` row. This is the pure rule; `previousRelease` is the same rule as a query.
 */
export function pickPrevious<C extends Positioned>(release: Positioned, candidates: readonly C[]): C | null {
  let best: C | null = null
  for (const candidate of candidates) {
    if (
      candidate.app_id === release.app_id &&
      candidate.platform === release.platform &&
      candidate.channel === release.channel &&
      candidate.framework_id === release.framework_id &&
      candidate.enabled === 1 &&
      candidate.seq < release.seq &&
      (best === null || candidate.seq > best.seq)
    ) {
      best = candidate
    }
  }
  return best
}

export interface PreviousRow {
  id: string
  seq: number
  enabled: number
  paused: number
  rollout_percent: number
}

/** The two index reads of `previousRelease`, exported so a test can show they use `releases_target_v2`. */
export const PREVIOUS_SQL = (paused: 0 | 1): string =>
  `SELECT id, seq, enabled, paused, rollout_percent FROM releases
   WHERE app_id = ? AND platform = ? AND channel = ? AND framework_id = ? AND enabled = 1 AND paused = ${paused}
     AND seq < ?
   ORDER BY seq DESC LIMIT 1`

/**
 * `pickPrevious` as two reads of `releases_target_v2`: the newest unpaused and the newest paused enabled release below
 * this one, then the higher of the two. One index entry each, however long the channel's history is.
 */
export async function previousRelease(db: D1Database, release: Positioned): Promise<PreviousRow | null> {
  const bind = (paused: 0 | 1) =>
    db
      .prepare(PREVIOUS_SQL(paused))
      .bind(release.app_id, release.platform, release.channel, release.framework_id, release.seq)
  const [unpaused, paused] = await db.batch<PreviousRow>([bind(0), bind(1)])
  const rows = [unpaused?.results[0], paused?.results[0]].filter((row): row is PreviousRow => row !== undefined)
  return rows.sort((a, b) => b.seq - a.seq)[0] ?? null
}
