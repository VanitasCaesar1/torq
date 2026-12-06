import { ValidationError, inRollout, parseLaunchRequest, type LaunchRequest } from 'torq-protocol'
import { announcementsFor } from './announcements'
import type { Env } from './env'
import { badRequest, json, readJson } from './http'

/** The server only looks at this many of the newest enabled releases. */
const CANDIDATE_LIMIT = 20

interface CandidateRow {
  id: string
  manifest: string
  signature: string
  seq: number
  bundle_sha256: string
  rollout_percent: number
}

export function embeddedReleaseId(req: Pick<LaunchRequest, 'appId' | 'platform' | 'channel'>): string {
  return `embedded:${req.appId}:${req.platform}:${req.channel}`
}

const COLUMNS = 'id, seq, manifest, signature, bundle_sha256, rollout_percent'

/**
 * The first read: the newest live (enabled, not paused) releases newer than the binary's `min_seq`. It names its
 * index, so SQLite can't fall back to an older plan that ignores `paused`. Exported for the plan test.
 */
export const NEWER_CANDIDATES_SQL = `SELECT ${COLUMNS} FROM releases INDEXED BY releases_target_v2
       WHERE app_id = ? AND platform = ? AND channel = ? AND framework_id = ? AND enabled = 1 AND paused = 0
         AND seq > COALESCE(
           (SELECT min_seq FROM binaries
            WHERE app_id = ? AND platform = ? AND framework_id = ? AND binary_version = ?),
           (SELECT COALESCE(MAX(seq), 0) FROM releases))
       ORDER BY seq DESC LIMIT ${CANDIDATE_LIMIT}`

/**
 * The one launch query: the newest live releases newer than the binary's `min_seq`,
 * plus, in a parallel read, the device's current release if it is still enabled (one primary-key read), so the
 * `min_seq` floor never rolls back an update the device already runs. That second read does not look at `paused`,
 * so a paused release stays the answer for a device that runs it or has it staged. Exported for the cost test.
 */
export async function queryCandidates(env: Env, req: LaunchRequest) {
  const [newer, current] = await Promise.all([
    env.DB.prepare(NEWER_CANDIDATES_SQL)
      .bind(
        req.appId,
        req.platform,
        req.channel,
        req.frameworkId,
        req.appId,
        req.platform,
        req.frameworkId,
        req.binaryVersion,
      )
      .all<CandidateRow>(),
    env.DB.prepare(
      `SELECT ${COLUMNS} FROM releases
       WHERE id = ? AND app_id = ? AND platform = ? AND channel = ? AND framework_id = ? AND enabled = 1`,
    )
      .bind(req.currentUpdateId ?? '', req.appId, req.platform, req.channel, req.frameworkId)
      .all<CandidateRow>(),
  ])
  const rows = [...(newer?.results ?? [])]
  for (const row of current?.results ?? []) if (!rows.some((r) => r.id === row.id)) rows.push(row)
  rows.sort((x, y) => y.seq - x.seq)
  return { results: rows, meta: { rows_read: (newer?.meta.rows_read ?? 0) + (current?.meta.rows_read ?? 0) } }
}

async function findTarget(env: Env, req: LaunchRequest): Promise<CandidateRow | null> {
  const { results } = await queryCandidates(env, req)
  const failed = new Set(req.failedUpdateIds)
  for (const row of results) {
    if (failed.has(row.id)) continue
    if (await inRollout(req.installId, row.id, row.rollout_percent)) return row
  }
  return null
}

/** The decision table from "Choosing the response". */
type Decision =
  | { action: 'none' | 'rollBackToEmbedded' }
  | { action: 'update'; manifest: string; signature: string; bundleUrl: string }

function decide(target: CandidateRow | null, currentUpdateId: string | null): Decision {
  if (!target) return currentUpdateId === null ? { action: 'none' } : { action: 'rollBackToEmbedded' }
  if (target.id === currentUpdateId) return { action: 'none' }
  return {
    action: 'update',
    manifest: target.manifest,
    signature: target.signature,
    bundleUrl: `/v1/bundles/${target.bundle_sha256}`,
  }
}

/** Sums events per (release, day, event, reason), dropping updates that are not this app's. */
async function groupEvents(
  env: Env,
  req: LaunchRequest,
): Promise<{ groups: [string, string, string, string, number][]; dropped: number }> {
  if (req.events.length === 0) return { groups: [], dropped: 0 }
  const releaseIds = [...new Set(req.events.map((e) => e.updateId).filter((id) => id !== 'embedded'))]
  const known = new Set<string>()
  if (releaseIds.length > 0) {
    const marks = releaseIds.map(() => '?').join(',')
    const { results } = await env.DB.prepare(`SELECT id FROM releases WHERE app_id = ? AND id IN (${marks})`)
      .bind(req.appId, ...releaseIds)
      .all<{ id: string }>()
    for (const row of results) known.add(row.id)
  }
  const groups = new Map<string, [string, string, string, string, number]>()
  let dropped = 0
  for (const event of req.events) {
    const releaseId = event.updateId === 'embedded' ? embeddedReleaseId(req) : event.updateId
    if (event.updateId !== 'embedded' && !known.has(event.updateId)) {
      dropped += 1
      continue
    }
    const reason = event.reason ?? ''
    const key = JSON.stringify([releaseId, event.day, event.type, reason])
    const group = groups.get(key)
    if (group) group[4] += 1
    else groups.set(key, [releaseId, event.day, event.type, reason, 1])
  }
  return { groups: [...groups.values()], dropped }
}

/** `dropped` counts events removed for naming an unknown release; the caller adds validation drops. */
async function recordEvents(env: Env, req: LaunchRequest): Promise<{ accepted: boolean; dropped: number }> {
  let dropped = 0
  try {
    const grouped = await groupEvents(env, req)
    dropped = grouped.dropped
    const { groups } = grouped
    const statements = [
      // min_seq is the newest release seq when this binary version is first seen: it never gets older releases.
      env.DB.prepare(
        `INSERT OR IGNORE INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq)
         SELECT ?, ?, ?, ?, ?, COALESCE(MAX(seq), 0) FROM releases`,
      ).bind(req.appId, req.platform, req.frameworkId, req.binaryVersion, new Date().toISOString()),
      ...groups.map(([releaseId, day, event, reason, count]) =>
        env.DB.prepare(
          `INSERT INTO stats (release_id, day, event, reason, count) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (release_id, day, event, reason) DO UPDATE SET count = count + excluded.count`,
        ).bind(releaseId, day, event, reason, count),
      ),
    ]
    await env.DB.batch(statements)
    return { accepted: true, dropped }
  } catch {
    return { accepted: false, dropped }
  }
}

export async function handleLaunch(env: Env, request: Request): Promise<Response> {
  const body = await readJson(request)
  let req: LaunchRequest
  let invalidEvents: number
  try {
    ;({ request: req, eventsDropped: invalidEvents } = parseLaunchRequest(body))
  } catch (error) {
    if (error instanceof ValidationError) throw badRequest(error.message)
    throw error
  }
  // The announcements read runs beside the release reads. It never rejects: a failed read gives none.
  const [target, announcements] = await Promise.all([findTarget(env, req), announcementsFor(env, req)])
  const answer = decide(target, req.currentUpdateId)
  const { accepted: eventsAccepted, dropped } = await recordEvents(env, req)
  const eventsDropped = invalidEvents + dropped
  return json(
    {
      ...answer,
      eventsAccepted,
      ...(eventsDropped > 0 ? { eventsDropped } : {}),
      ...(announcements.length > 0 ? { announcements } : {}),
    },
    200,
    { 'cache-control': 'private, max-age=0' },
  )
}
