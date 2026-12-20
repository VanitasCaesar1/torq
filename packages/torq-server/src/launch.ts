import {
  ANSWER_REJECTED_REASONS,
  ERROR_CODES,
  FAILURE_REASONS,
  SLUG,
  ValidationError,
  experimentDraw,
  inExperiment,
  inRollout,
  parseLaunchRequest,
  signLaunchAnswer,
  type LaunchEnvelope,
  type LaunchRequest,
} from 'torq-protocol'
import { announcementsFor } from './announcements'
import type { DeviceEnv, Env } from './env'
import { recordErrorGroups, type ErrorReport } from './error-groups'
import { readCapped } from './body-cap'
import { badRequest, json } from './http'
import { clientIp } from './rate-limit'
import { serverKeys } from './server-key'

/** The server only looks at this many of the newest enabled releases. */
const CANDIDATE_LIMIT = 20

interface CandidateRow {
  id: string
  manifest: string
  signature: string
  seq: number
  bundle_sha256: string
  rollout_percent: number
  label: number
  /** Set on an arm, and on a winner, which keeps its range at full width: such a row is tested with `inExperiment`. */
  experiment_id: string | null
  arm_lo: number | null
  arm_hi: number | null
}

/** The device's current release, read by primary key. `enabled` is kept so a stopped release still gives its label. */
interface CurrentRow extends CandidateRow {
  enabled: number
}

/** What `server_statements` holds for an app: the latest statement as uploaded, and what the device needs to check it. */
export interface StatementRow {
  app_id: string
  seq: number
  key_id: string
  statement: string
  signature: string
}

/** The framework of a request that does not name one. */
const DEFAULT_FRAMEWORK = 'nitro-ui'

/**
 * The app's statement: one read by primary key. It returns D1's `meta` as well, for the cost test. It never rejects: a
 * failed read gives no statement, so the answer goes out unsigned and a binary with signed answers ignores it.
 */
export async function readStatement(
  env: Pick<Env, 'DB'>,
  appId: string,
): Promise<{ row: StatementRow | null; meta: { rows_read: number } }> {
  try {
    const { results, meta } = await env.DB.prepare(
      'SELECT app_id, seq, key_id, statement, signature FROM server_statements WHERE app_id = ?',
    )
      .bind(appId)
      .all<StatementRow>()
    return { row: results[0] ?? null, meta: { rows_read: meta.rows_read } }
  } catch {
    return { row: null, meta: { rows_read: 0 } }
  }
}

export function embeddedReleaseId(req: Pick<LaunchRequest, 'appId' | 'platform' | 'channel'>): string {
  return `embedded:${req.appId}:${req.platform}:${req.channel}`
}

const COLUMNS = 'id, seq, manifest, signature, bundle_sha256, rollout_percent, label, experiment_id, arm_lo, arm_hi'

/**
 * The first read: the newest live (enabled, not paused) releases newer than the binary's `min_seq`. It names its
 * index, so SQLite can't fall back to an older plan that ignores `paused`. The binary's `min_seq` may come from a
 * registration (`torq binaries register`), so a build that has not launched yet already has its floor. Exported for the
 * plan test.
 */
export const NEWER_CANDIDATES_SQL = `SELECT ${COLUMNS} FROM releases INDEXED BY releases_target_v2
       WHERE app_id = ? AND platform = ? AND channel = ? AND framework_id = ? AND framework = ?
         AND enabled = 1 AND paused = 0 AND seq > COALESCE(
           (SELECT min_seq FROM binaries
            WHERE app_id = ? AND platform = ? AND framework_id = ? AND binary_version = ?),
           (SELECT COALESCE(MAX(seq), 0) FROM releases))
       ORDER BY seq DESC LIMIT ${CANDIDATE_LIMIT}`

/**
 * The one launch query: the newest live releases newer than the binary's `min_seq`,
 * plus, in a parallel read, the device's current release (one primary-key read), so the `min_seq` floor never rolls
 * back an update the device already runs. That second read does not look at `paused`, so a paused release stays the
 * answer for a device that runs it or has it staged. It does not filter `enabled` either: a stopped current release is
 * left out of the candidates in JavaScript, and its label still comes back as `currentLabel`. Exported for the cost
 * test.
 */
export async function queryCandidates(env: Env, req: LaunchRequest) {
  const [newer, current] = await Promise.all([
    env.DB.prepare(NEWER_CANDIDATES_SQL)
      .bind(
        req.appId,
        req.platform,
        req.channel,
        req.frameworkId,
        req.framework ?? DEFAULT_FRAMEWORK,
        req.appId,
        req.platform,
        req.frameworkId,
        req.binaryVersion,
      )
      .all<CandidateRow>(),
    env.DB.prepare(
      `SELECT ${COLUMNS}, enabled FROM releases
       WHERE id = ? AND app_id = ? AND platform = ? AND channel = ? AND framework_id = ? AND framework = ?`,
    )
      .bind(
        req.currentUpdateId ?? '',
        req.appId,
        req.platform,
        req.channel,
        req.frameworkId,
        req.framework ?? DEFAULT_FRAMEWORK,
      )
      .all<CurrentRow>(),
  ])
  const rows = [...(newer?.results ?? [])]
  const currentRow = current?.results[0]
  if (currentRow?.enabled === 1 && !rows.some((r) => r.id === currentRow.id)) rows.push(currentRow)
  rows.sort((x, y) => y.seq - x.seq)
  return {
    results: rows,
    // The label of the release the request names, whether or not it is still enabled; undefined for none.
    currentLabel: currentRow?.label ?? undefined,
    meta: { rows_read: (newer?.meta.rows_read ?? 0) + (current?.meta.rows_read ?? 0) },
  }
}

async function findTarget(
  env: Env,
  req: LaunchRequest,
): Promise<{ target: CandidateRow | null; currentLabel: number | undefined }> {
  const { results, currentLabel } = await queryCandidates(env, req)
  const failed = new Set(req.failedUpdateIds)
  // One draw per experiment id seen. A device has one bucket and the arms' ranges don't overlap, so it matches at most one
  // arm. When it failed that one, no other arm matches and it gets what it would run outside the experiment.
  const draws = new Map<string, Awaited<ReturnType<typeof experimentDraw>>>()
  for (const row of results) {
    if (failed.has(row.id)) continue
    let matched: boolean
    if (row.arm_lo !== null && row.arm_hi !== null && row.experiment_id !== null) {
      let draw = draws.get(row.experiment_id)
      if (!draw) {
        draw = await experimentDraw(req.installId, row.experiment_id)
        draws.set(row.experiment_id, draw)
      }
      matched = inExperiment(draw, row.rollout_percent, row.arm_lo, row.arm_hi)
    } else {
      matched = await inRollout(req.installId, row.id, row.rollout_percent)
    }
    if (matched) return { target: row, currentLabel }
  }
  return { target: null, currentLabel }
}

/** The decision table from "Choosing the response". */
type Decision =
  | { action: 'none' | 'rollBackToEmbedded' }
  | { action: 'update'; manifest: string; signature: string; bundleUrl: string; label?: number }

function decide(target: CandidateRow | null, currentUpdateId: string | null): Decision {
  if (!target) return currentUpdateId === null ? { action: 'none' } : { action: 'rollBackToEmbedded' }
  if (target.id === currentUpdateId) return { action: 'none' }
  return {
    action: 'update',
    manifest: target.manifest,
    signature: target.signature,
    bundleUrl: `/v1/bundles/${target.bundle_sha256}`,
    // A row the migration has not numbered would give null; the field is left out then.
    ...(typeof target.label === 'number' ? { label: target.label } : {}),
  }
}

/**
 * The ids among the request's events that name one of this app's releases, read by `handleLaunch` beside its other reads
 * because it needs only the request. It never rejects: a failed read gives `null`, and the events are then not accepted.
 * No events, or only the embedded bundle's, read nothing.
 */
async function readKnownReleaseIds(env: Pick<Env, 'DB'>, req: LaunchRequest): Promise<Set<string> | null> {
  const known = new Set<string>()
  const releaseIds = [...new Set(req.events.map((e) => e.updateId).filter((id) => id !== 'embedded'))]
  if (releaseIds.length === 0) return known
  try {
    const marks = releaseIds.map(() => '?').join(',')
    const { results } = await env.DB.prepare(`SELECT id FROM releases WHERE app_id = ? AND id IN (${marks})`)
      .bind(req.appId, ...releaseIds)
      .all<{ id: string }>()
    for (const row of results) known.add(row.id)
    return known
  } catch {
    return null
  }
}

/**
 * An event's day must be within this many days before the server's UTC today, and at most one day after it (clock skew).
 * The console reads at most 90 days (`GET /v1/admin/insights`, docs/designs/torq.md), so an older row is never shown,
 * and a device queues at most 200 events with no age limit. Without a window, one request could write 40 rows on any
 * day from 0000 to 9999.
 */
const EVENT_DAYS_BACK = 90

/** The reasons an honest device sends (`FAILURE_REASONS`, `ANSWER_REJECTED_REASONS`, the asset check's). Others count as `other`. */
const KNOWN_REASONS = new Set<string>([...FAILURE_REASONS, ...ANSWER_REJECTED_REASONS, 'assets:resolver'])

/**
 * Sums events per (release, day, event, reason), dropping updates that are not this app's (`known`) and days outside the
 * window above. A reason that no device sends is counted as `other`, so a stranger cannot multiply rows. An error whose
 * reason carries frames (`js_error@3217.3301`) is counted in `stats` as a plain `js_error` event, as before frames
 * existed, and, unless it is the embedded bundle's, goes on `errors` for the group write.
 */
function groupEvents(
  req: LaunchRequest,
  known: Set<string>,
): { groups: [string, string, string, string, number][]; errors: ErrorReport[]; dropped: number } {
  if (req.events.length === 0) return { groups: [], errors: [], dropped: 0 }
  const groups = new Map<string, [string, string, string, string, number]>()
  const errors: ErrorReport[] = []
  let dropped = 0
  const now = Date.now()
  const first = new Date(now - EVENT_DAYS_BACK * 864e5).toISOString().slice(0, 10)
  const last = new Date(now + 864e5).toISOString().slice(0, 10)
  for (const event of req.events) {
    if (event.day < first || event.day > last) {
      dropped += 1
      continue
    }
    const releaseId = event.updateId === 'embedded' ? embeddedReleaseId(req) : event.updateId
    if (event.updateId !== 'embedded' && !known.has(event.updateId)) {
      dropped += 1
      continue
    }
    let reason = event.reason ?? ''
    const failed = event.type === 'failed'
    if (reason.startsWith('js_error@') && (failed || event.type === 'js_error')) {
      if (releaseId === event.updateId) errors.push([releaseId, reason, failed])
      reason = failed ? 'js_error' : ''
    }
    if (reason && !KNOWN_REASONS.has(reason)) reason = 'other'
    const key = JSON.stringify([releaseId, event.day, event.type, reason])
    const group = groups.get(key)
    if (group) group[4] += 1
    else groups.set(key, [releaseId, event.day, event.type, reason, 1])
  }
  return { groups: [...groups.values()], errors, dropped }
}

/**
 * Records a build's first launch. A new build is inserted with `min_seq` at the newest release `seq`, so it never gets
 * older releases, and `launched` takes its default 1. `signed_answers` is 1 when that first request carried
 * `statementSeq`, which only a binary with signed answers sends. `framework` is stored as the request sent it.
 *
 * A build `torq binaries register` recorded already has a row with `launched = 0`. Its first launch matches the
 * conflict and the `WHERE` holds, so the row is updated once: it is now launched, `first_seen` becomes the launch time,
 * and `signed_answers` comes from the request. `min_seq` is not in the `SET` list, because the floor taken at
 * registration is what lets a release published after it reach the build. A launch of a known launched build matches
 * the conflict, fails the `WHERE` and writes nothing, as `INSERT OR IGNORE` did, so a build is still written at most
 * once, apart from the one fill below.
 *
 * `reported_bytecode_version` (migration 0025, reported-bytecode.md) is the Hermes bytecode version the device sent.
 * The first value wins: a row that has none is filled by the first launch that carries one, which is one more write in
 * the build's life, and the `IIF`s keep that write from moving a launched row's `first_seen` or `signed_answers`.
 * Launches are unsigned, so the value never goes into `bytecode_version`, which `register` proves and CLIs refuse on.
 *
 * A build with no row is inserted only while today's count of new rows (`new:binaries` in `usage`, kept by the
 * `binaries_new` trigger) is under the `launch_new_binaries` setting, 1000 when unset. Anyone who knows an app id can
 * send a launch, so this bounds the rows they can add. The aggregate is a scalar subquery and the `SELECT` has no
 * `FROM`: an aggregate `SELECT` with no `GROUP BY` always yields one row, so a `WHERE` on it could not refuse the
 * insert. (A subquery in `FROM` would refuse it, but SQLite then scans every release for `MAX(seq)`.) An
 * existing row passes the `EXISTS` test whatever the budget, so a registered build is still marked launched. A refused
 * build gets no row and is offered nothing, because with no row its floor is the newest `seq` at each launch. Exported
 * for the cost test.
 *
 * `handleLaunch` sends it beside the candidate read, not after it, because the order cannot change what the read
 * returns. The read takes `COALESCE(the row's min_seq, MAX(seq))`. For a build with no row that is the newest `seq`
 * when the read runs, and the insert writes the same value, so a read that sees the new row gets the floor the
 * fallback would have given. For a build with a row, the statement never writes `min_seq`.
 */
export const BINARY_UPSERT_SQL = `INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq, signed_answers, framework,
    reported_bytecode_version)
  SELECT ?1, ?2, ?3, ?4, ?5, COALESCE((SELECT MAX(seq) FROM releases), 0), ?6, ?7, ?8
  WHERE EXISTS (SELECT 1 FROM binaries WHERE app_id = ?1 AND platform = ?2 AND framework_id = ?3 AND binary_version = ?4)
    OR IFNULL((SELECT value FROM usage WHERE day = date('now') AND key = 'new:binaries'), 0)
      < IFNULL((SELECT value + 0 FROM settings WHERE key = 'launch_new_binaries'), 1000)
  ON CONFLICT (app_id, platform, framework_id, binary_version) DO UPDATE
    SET launched = 1,
      first_seen = IIF(binaries.launched = 0, excluded.first_seen, binaries.first_seen),
      signed_answers = IIF(binaries.launched = 0, excluded.signed_answers, binaries.signed_answers),
      reported_bytecode_version = COALESCE(binaries.reported_bytecode_version, excluded.reported_bytecode_version)
    WHERE binaries.launched = 0
      OR (binaries.reported_bytecode_version IS NULL AND excluded.reported_bytecode_version IS NOT NULL)`

/**
 * Counts one event group. A row for a real release id, or one that exists, is always written. A new row for an
 * `embedded:` id is written only while today's count of new embedded rows (`new:embedded` in `usage`, kept by the
 * `stats_new_embedded` trigger) is under the `launch_new_embedded_rows` setting, 5000 when unset. Rows, not ids, are
 * counted, because `stats` rows are never pruned. A refused row is not written and the events are still accepted.
 * Exported for the cost test.
 */
export const STATS_UPSERT_SQL = `INSERT INTO stats (release_id, day, event, reason, count) SELECT ?1, ?2, ?3, ?4, ?5
  WHERE ?1 NOT LIKE 'embedded:%'
    OR EXISTS (SELECT 1 FROM stats WHERE release_id = ?1 AND day = ?2 AND event = ?3 AND reason = ?4)
    OR IFNULL((SELECT value FROM usage WHERE day = date('now') AND key = 'new:embedded'), 0)
      < IFNULL((SELECT value + 0 FROM settings WHERE key = 'launch_new_embedded_rows'), 5000)
  ON CONFLICT (release_id, day, event, reason) DO UPDATE SET count = count + excluded.count`

/**
 * Records a build's first launch. It reads nothing the launch reads, so `handleLaunch` sends it beside the reads and it
 * costs no round trip of its own. It never rejects: `false` means the write failed, and the events are then not
 * recorded or accepted, as when the two writes were one batch.
 */
async function writeBinary(env: Pick<DeviceEnv, 'DB'>, req: LaunchRequest): Promise<boolean> {
  try {
    await env.DB.prepare(BINARY_UPSERT_SQL)
      .bind(
        req.appId,
        req.platform,
        req.frameworkId,
        req.binaryVersion,
        new Date().toISOString(),
        req.statementSeq === undefined ? 0 : 1,
        req.framework ?? DEFAULT_FRAMEWORK,
        req.bytecodeVersion ?? null,
      )
      .run()
    return true
  } catch {
    return false
  }
}

/**
 * `dropped` counts events removed for naming an unknown release; the caller adds validation drops. With `keep` false the
 * events are not recorded and not accepted. `pending` holds the write and the read `handleLaunch` started with its first
 * reads; this waits for them, so the one round trip left is the `stats` batch, and only when an event survives. `ip` and
 * `ctx` go to the error groups' write.
 */
async function recordEvents(
  env: DeviceEnv,
  req: LaunchRequest,
  keep: boolean,
  ip: string,
  pending: { binary: Promise<boolean>; known: Promise<Set<string> | null> },
  ctx?: Pick<ExecutionContext, 'waitUntil'>,
): Promise<{ accepted: boolean; dropped: number }> {
  let dropped = 0
  try {
    // A failed binary write leaves the `stats` rows unwritten too, so the device keeps its events for the next launch.
    if (!(await pending.binary)) return { accepted: false, dropped }
    let groups: [string, string, string, string, number][] = []
    let errors: ErrorReport[] = []
    if (keep) {
      const known = await pending.known
      if (!known) return { accepted: false, dropped }
      const grouped = groupEvents(req, known)
      dropped = grouped.dropped
      ;({ groups, errors } = grouped)
    }
    if (groups.length > 0) {
      await env.DB.batch(
        groups.map(([releaseId, day, event, reason, count]) =>
          env.DB.prepare(STATS_UPSERT_SQL).bind(releaseId, day, event, reason, count),
        ),
      )
    }
    if (errors.length > 0) {
      // Best effort, and after `stats`: a failure here changes neither the counts nor `eventsAccepted`. With a context the
      // answer goes out first; without one (the Docker entry, the server tests) it waits for the writes.
      const work = recordErrorGroups(env, req.appId, ip, errors).catch(() => undefined)
      if (ctx) ctx.waitUntil(work)
      else await work
    }
    return { accepted: keep, dropped }
  } catch {
    return { accepted: false, dropped }
  }
}

/**
 * The v2 response body (protocol-v2.md, "The signed answer"): the answer as a string, and, when the server holds the key
 * the app's statement names, its signature, the statement and the statement's signature. Without that key it carries only
 * the answer, which a binary with signed answers rejects.
 */
async function envelope(
  signer: CryptoKey | null,
  statement: StatementRow | null,
  status: number,
  requestBytes: Uint8Array,
  answerBody: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  const answer = JSON.stringify(answerBody)
  const body: LaunchEnvelope = { answer }
  if (signer && statement) {
    body.sig = await signLaunchAnswer(signer, status, requestBytes, answer)
    body.statement = statement.statement
    body.statementSig = statement.signature
  }
  return json(body, status, headers)
}

/** The most a launch body may hold: 256 KiB. */
export const LAUNCH_BODY_MAX_BYTES = 262_144

export async function handleLaunch(
  env: DeviceEnv,
  request: Request,
  ctx?: Pick<ExecutionContext, 'waitUntil'>,
): Promise<Response> {
  // The request is read as bytes: the signature covers their hash, and the same bytes are parsed. The cap is far above
  // a real body (40 events, 50 ids and short strings come to a few KB; escaped at their longest, about 110 KB).
  const bytes = await readCapped(request, LAUNCH_BODY_MAX_BYTES, 'body')
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    // No JSON means no nonce and no app: a plain 400, as a v1 device gets.
    throw badRequest('body is not valid JSON')
  }
  const object =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  // A string `nonce` makes the request v2, whether or not the rest is valid.
  const v2 = typeof object?.nonce === 'string'

  let req: LaunchRequest
  let invalidEvents: number
  try {
    ;({ request: req, eventsDropped: invalidEvents } = parseLaunchRequest(raw))
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error
    if (!v2) throw badRequest(error.message)
    // The 400 is signed too, with the key of whichever app the raw body names. No usable `appId` gets no signature.
    const appId = typeof object?.appId === 'string' && SLUG.test(object.appId) ? object.appId : null
    const [{ row }, keys] = await Promise.all([
      appId === null ? { row: null } : readStatement(env, appId),
      serverKeys(env),
    ])
    const signer = row ? (keys.keyFor(row.key_id)?.key ?? null) : null
    return envelope(signer, row, ERROR_CODES.invalid_request, bytes, {
      error: 'invalid_request',
      message: error.message,
    })
  }
  // The announcements and statement reads run beside the release reads, and so do the events' known-ids read and the
  // binary's upsert: they need only the request. None rejects: a failed read gives none, a failed write is `false`.
  const binary = writeBinary(env, req)
  const known = readKnownReleaseIds(env, req)
  const [{ target, currentLabel }, announcements, { row: statement }] = await Promise.all([
    findTarget(env, req),
    announcementsFor(env, req),
    readStatement(env, req.appId),
  ])
  const answer = decide(target, req.currentUpdateId)
  const keys = v2 || req.statementSeq !== undefined ? await serverKeys(env) : null
  const signer = statement && keys ? (keys.keyFor(statement.key_id)?.key ?? null) : null
  // A device that sends `statementSeq` rejects every answer this server cannot sign, or that carries an older statement
  // than it has seen. It keeps those events for a launch that verifies, so recording them here would count them twice.
  const deviceRejects = req.statementSeq !== undefined && (!signer || !statement || statement.seq < req.statementSeq)
  const { accepted: eventsAccepted, dropped } = await recordEvents(
    env,
    req,
    !deviceRejects,
    clientIp(request),
    { binary, known },
    ctx,
  )
  const eventsDropped = invalidEvents + dropped
  const answerBody = {
    ...answer,
    ...(currentLabel === undefined ? {} : { currentLabel }),
    eventsAccepted,
    ...(eventsDropped > 0 ? { eventsDropped } : {}),
    ...(announcements.length > 0 ? { announcements } : {}),
  }
  const headers = { 'cache-control': 'private, max-age=0' }
  // Docker only: tells the notification code which release this install runs. It must never change the answer.
  try {
    env.NOTIFY_LAUNCH?.(req)
  } catch {}
  return v2 ? envelope(signer, statement, 200, bytes, answerBody, headers) : json(answerBody, 200, headers)
}
