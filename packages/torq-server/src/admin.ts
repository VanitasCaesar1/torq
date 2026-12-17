import {
  ManifestError,
  SLUG,
  ValidationError,
  keyIdOf,
  parseManifest,
  sha256Hex,
  validateServerStatement,
  type Release,
} from 'torq-protocol'
import type { DeviceEnv, Env } from './env'
import { HttpError, badRequest, json, readJson } from './http'
import { serverKeys } from './server-key'
import {
  endExperiment,
  getExperiment,
  listExperiments,
  parseEndBody,
  parseRaiseBody,
  parseStartBody,
  raiseExperiment,
  startExperiment,
} from './experiments'
import {
  changeRelease,
  experimentWords,
  runningExperimentOn,
  isPercent,
  parseChannelKey,
  parseReleaseChange,
  releaseById,
  rollBack,
  type ReleaseRow,
} from './releases'

/** A row with its snake_case columns as camelCase fields. The admin API's rows are named for their columns. */
const camel = <T>(row: object): T =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key.replace(/_(.)/g, (_, c) => c.toUpperCase()), value]),
  ) as T

const toRelease = (row: ReleaseRow): Release => ({
  ...camel<Release>(row),
  enabled: row.enabled === 1,
  paused: row.paused === 1,
})

function requireQuery(url: URL, key: string): string {
  const value = url.searchParams.get(key)
  if (!value) throw badRequest(`${key} is required`)
  return value
}

function requirePlatform(url: URL): 'ios' | 'android' {
  const platform = requireQuery(url, 'platform')
  if (platform !== 'ios' && platform !== 'android') throw badRequest('platform must be ios or android')
  return platform
}

function intParam(url: URL, key: string, fallback: number, max: number): number {
  const raw = url.searchParams.get(key)
  if (raw === null) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw badRequest(`${key} must be an integer from 1 to ${max}`)
  }
  return value
}

export async function createRelease(env: Env, request: Request, actor: string): Promise<Response> {
  let form: FormData
  try {
    form = await request.formData()
  } catch {
    throw badRequest('body must be multipart form data')
  }
  const manifestText = form.get('manifest')
  const signature = form.get('signature')
  const bundle = form.get('bundle')
  if (typeof manifestText !== 'string' || typeof signature !== 'string' || signature.length === 0) {
    throw badRequest('manifest and signature are required text fields')
  }
  if (typeof bundle === 'string' || bundle === null) throw badRequest('bundle must be a file')

  const rawPercent = form.get('rolloutPercent')
  let rolloutPercent = 100
  if (rawPercent !== null && rawPercent !== '') {
    // A file part is not a number: `Number` of it is NaN.
    const parsed = Number(rawPercent)
    if (!isPercent(parsed)) throw badRequest('rolloutPercent must be an integer from 1 to 100')
    rolloutPercent = parsed
  }

  // A stopped release is offered to no device, so it is safe at any time: the arms of an experiment are published so.
  const stopped = form.get('stopped') === '1'
  if (stopped && rawPercent !== null && rawPercent !== '') {
    throw badRequest('stopped can not be combined with rolloutPercent')
  }
  const published = stopped ? 1 : rolloutPercent

  let manifest
  try {
    manifest = parseManifest(manifestText)
  } catch (error) {
    if (error instanceof ManifestError) throw badRequest(error.message)
    throw error
  }

  const bytes = new Uint8Array(await bundle.arrayBuffer())
  if (bytes.byteLength !== manifest.bundle.size) {
    throw new HttpError('size_mismatch', 'bundle size does not match the manifest')
  }
  if ((await sha256Hex(bytes)) !== manifest.bundle.sha256) {
    throw new HttpError('hash_mismatch', 'bundle SHA-256 does not match the manifest')
  }

  const existing = await env.DB.prepare('SELECT 1 AS found FROM releases WHERE id = ?').bind(manifest.id).first()
  if (existing) throw new HttpError('duplicate_release', 'a release with this id exists')

  // A live release in front of a running experiment's arms would take their devices, so it is refused before the bundle is
  // stored. The insert below checks again, for a Start that commits in between.
  const channel = { appId: manifest.appId, platform: manifest.platform, channel: manifest.channel }
  if (!stopped) {
    const running = await runningExperimentOn(env.DB, channel, manifest.frameworkId)
    if (running) throw publishRefused(running)
  }

  if (!(await env.BUNDLES.head(manifest.bundle.sha256))) await env.BUNDLES.put(manifest.bundle.sha256, bytes)
  const createdAt = new Date().toISOString()
  let results: D1Result[]
  try {
    // The release and its `release.created` audit row commit together: a duplicate id writes neither.
    results = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO releases (id, app_id, platform, channel, framework_id, framework, manifest, signature,
           bundle_sha256, bundle_size, rollout_percent, enabled, message, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE ${
           stopped
             ? '1'
             : `NOT EXISTS (SELECT 1 FROM experiments WHERE app_id = ? AND platform = ? AND channel = ?
                  AND framework_id = ? AND state = 'running')`
         }`,
      ).bind(
        manifest.id,
        manifest.appId,
        manifest.platform,
        manifest.channel,
        manifest.frameworkId,
        // The manifest leaves `nitro-ui` out, and `parseManifest` has already refused a value outside `FRAMEWORKS`.
        manifest.framework ?? 'nitro-ui',
        manifestText,
        signature,
        manifest.bundle.sha256,
        manifest.bundle.size,
        published,
        stopped ? 0 : 1,
        manifest.message ?? null,
        createdAt,
        ...(stopped ? [] : [manifest.appId, manifest.platform, manifest.channel, manifest.frameworkId]),
      ),
      // The actor is who made the request: `admin-token`, `pat:<id>` or `svc:<id>`. It selects the release, so a
      // refused insert writes no row.
      env.DB.prepare(
        `INSERT INTO audit (at, actor, action, target, detail)
         SELECT ?, ?, 'release.created', id, json_object('percent', rollout_percent${stopped ? ", 'stopped', json('true')" : ''})
         FROM releases WHERE id = ?`,
      ).bind(createdAt, actor, manifest.id),
    ])
  } catch (error) {
    // Only the id's own unique constraint is a duplicate. Any other one, such as `releases_label`, is a fault.
    if (error instanceof Error && /UNIQUE constraint failed: releases\.id\b/i.test(error.message)) {
      throw new HttpError('duplicate_release', 'a release with this id exists')
    }
    throw error
  }
  if (results[0]?.meta.changes === 0) {
    // A Start committed since the read. The bundle this request stored stays, even with no release using it yet:
    // another publish of the same bytes may have skipped its own put and be about to commit. An orphan costs little.
    const running = await runningExperimentOn(env.DB, channel, manifest.frameworkId)
    if (running) throw publishRefused(running)
    throw new HttpError('conflict', 'the release was not stored; try again')
  }
  // Read the row back: the `releases_label_assign` trigger sets `label` after the insert. `RETURNING` would report the
  // values from before the trigger ran, so it would show no label.
  const row = await releaseById(env.DB, manifest.id)
  if (!row) throw new Error('release missing after insert')
  return json({ release: toRelease(row) })
}

const publishRefused = (running: Parameters<typeof experimentWords>[0]): HttpError =>
  new HttpError(
    'experiment_running',
    `${experimentWords(running)} is running on this framework id; publishing is refused until it ends. Publish with --stopped, or end the experiment first`,
  )

/**
 * The SQL of `GET /v1/admin/releases`. With `bytes`, only the releases of one bundle hash, each with `failed_count`: its
 * `failed` events without the reason `incompatible`, the same sum the ramp check reads (`FAILED_ROWS` in `ramps.ts`,
 * which the device Worker must not import). With `enabledOnly`, only enabled releases. One text for every case, because
 * the device Worker has a size limit.
 */
export const releasesSql = (bytes: boolean, enabledOnly = false): string =>
  `SELECT r.*, e.name AS experiment_name${bytes ? ", (SELECT COALESCE(SUM(s.count), 0) FROM stats s WHERE s.release_id = r.id AND s.event = 'failed' AND s.reason != 'incompatible') AS failed_count" : ''} FROM releases r LEFT JOIN experiments e ON e.id = r.experiment_id WHERE r.app_id = ? AND r.platform = ? AND r.channel = ?${bytes ? ' AND r.bundle_sha256 = ?' : ''}${enabledOnly ? ' AND r.enabled = 1' : ''} ORDER BY r.seq DESC LIMIT ?`

export async function listReleases(env: Env, url: URL): Promise<Response> {
  const appId = requireQuery(url, 'appId')
  const platform = requirePlatform(url)
  const channel = requireQuery(url, 'channel')
  const limit = intParam(url, 'limit', 20, 100)
  // `bundleSha256` narrows the list to releases of those bytes and adds each one's `failedCount`, which `torq publish`
  // reads before it stores the same bytes again. A server without the parameter answers the plain list.
  const sha = url.searchParams.get('bundleSha256')
  if (sha !== null && !/^[0-9a-f]{64}$/.test(sha)) throw badRequest('bundleSha256 must be 64 lowercase hex characters')
  // `enabled=1` keeps only enabled releases, so a live release behind many stopped ones is still found.
  const { results } = await env.DB.prepare(releasesSql(sha !== null, url.searchParams.get('enabled') === '1'))
    .bind(appId, platform, channel, ...(sha !== null ? [sha] : []), limit)
    .all<ReleaseRow & { experiment_name: string | null; failed_count?: number }>()
  return json({ releases: results.map(toRelease) })
}

export async function patchRelease(env: Env, request: Request, id: string, actor: string): Promise<Response> {
  const change = parseReleaseChange(await readJson(request, { requireJsonType: true }), { single: false })
  return json({ release: toRelease(await changeRelease(env.DB, actor, new Date(), id, change)) })
}

export async function rollback(env: Env, request: Request, actor: string): Promise<Response> {
  const body = await readJson(request, { requireJsonType: true })
  const channel = parseChannelKey(body)
  const { to, newest } = body as Record<string, unknown>
  if (to !== undefined && typeof to !== 'string') throw badRequest('to must be a release id')
  // `newest` belongs to the console's route. Ignoring it here would stop every release, which is not what it asks.
  if (newest !== undefined) throw badRequest('newest is only supported by /v1/dash/rollback')
  // With no `to` this stops every enabled release, as the v4.1 CLI's `--embedded` expects.
  const result = await rollBack(env.DB, actor, new Date(), channel, to === undefined ? { embedded: true } : { to })
  return json(result)
}

// ---- Experiments (experiments.md, "Admin API"). The numbers come from the insights rows, so these carry metadata only.

export async function adminListExperiments(env: Env, url: URL): Promise<Response> {
  const platform = url.searchParams.get('platform')
  if (platform !== null && platform !== 'ios' && platform !== 'android') {
    throw badRequest('platform must be ios or android')
  }
  const experiments = await listExperiments(env.DB, {
    appId: requireQuery(url, 'appId'),
    channel: requireQuery(url, 'channel'),
    ...(platform === null ? {} : { platform }),
    ...(url.searchParams.get('name') ? { name: url.searchParams.get('name') as string } : {}),
    running: url.searchParams.get('running') === '1',
  })
  return json({ experiments })
}

export async function adminGetExperiment(env: Env, id: string): Promise<Response> {
  const experiment = await getExperiment(env.DB, id)
  if (!experiment) throw new HttpError('experiment_not_found', 'no such experiment')
  return json({ experiment })
}

export async function adminStartExperiment(env: Env, request: Request, actor: string): Promise<Response> {
  const input = parseStartBody(await readJson(request, { requireJsonType: true }))
  return json(await startExperiment(env.DB, actor, new Date(), input))
}

export async function adminRaiseExperiment(env: Env, request: Request, id: string, actor: string): Promise<Response> {
  const percent = parseRaiseBody(await readJson(request, { requireJsonType: true }))
  return json(await raiseExperiment(env.DB, actor, new Date(), id, percent))
}

export async function adminEndExperiment(env: Env, request: Request, id: string, actor: string): Promise<Response> {
  const input = parseEndBody(await readJson(request, { requireJsonType: true }))
  return json(await endExperiment(env.DB, actor, new Date(), id, input))
}

export async function listBinaries(env: Env, url: URL): Promise<Response> {
  const appId = requireQuery(url, 'appId')
  const platform = requirePlatform(url)
  const { results } = await env.DB.prepare(
    `SELECT framework_id, MIN(first_seen) AS first_seen, MAX(signed_answers) AS signed_answers FROM binaries
     WHERE app_id = ? AND platform = ? GROUP BY framework_id ORDER BY first_seen, framework_id`,
  )
    .bind(appId, platform)
    .all<{ framework_id: string; first_seen: string; signed_answers: number }>()
  return json({
    binaries: results.map(({ signed_answers, ...row }) => ({
      ...camel<{ frameworkId: string; firstSeen: string }>(row),
      signedAnswers: signed_answers === 1,
    })),
  })
}

export async function insights(env: Env, url: URL): Promise<Response> {
  const appId = requireQuery(url, 'appId')
  const platform = requirePlatform(url)
  const channel = requireQuery(url, 'channel')
  const days = intParam(url, 'days', 14, 90)
  const since = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10)
  const { results } = await env.DB.prepare(
    `SELECT stats.release_id, stats.day, stats.event, stats.reason, stats.count, r.label FROM stats
     LEFT JOIN releases r ON r.id = stats.release_id
     WHERE stats.day >= ? AND (stats.release_id = ? OR stats.release_id IN
       (SELECT id FROM releases WHERE app_id = ? AND platform = ? AND channel = ?))
     ORDER BY stats.release_id, stats.day, stats.event, stats.reason`,
  )
    .bind(since, `embedded:${appId}:${platform}:${channel}`, appId, platform, channel)
    .all<{ release_id: string; day: string; event: string; reason: string; count: number; label: number | null }>()
  return json({ rows: results.map((row) => camel(row)) })
}

/** A statement may be signed at most this far ahead of the server's clock. */
const MAX_SEQ_AHEAD_S = 86_400

/** `<releaseKeyId>.<base64url r||s>`: an 8-character key id, a dot, and a 64-byte signature. The device checks it. */
const STATEMENT_SIG = /^[0-9a-f]{8}\.[A-Za-z0-9_-]{86}$/

export async function listServerStatements(env: Env): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT app_id, seq, key_id, substr(signature, 1, instr(signature, '.') - 1) AS signer_key_id, uploaded_at
     FROM server_statements ORDER BY app_id`,
  ).all<{ app_id: string; seq: number; key_id: string; signer_key_id: string; uploaded_at: string }>()
  return json({ statements: results.map((row) => camel(row)) })
}

/**
 * Stores an app's statement (protocol-v2.md, "The statement"). The server holds no release key, so it can't check the
 * signature; it checks what it can, and the device checks the rest.
 */
export async function putServerStatement(
  env: DeviceEnv,
  request: Request,
  appId: string,
  actor: string,
): Promise<Response> {
  if (!SLUG.test(appId)) throw badRequest('appId is invalid')
  const body = await readJson(request, { requireJsonType: true })
  const { statement: text, signature } = (typeof body === 'object' && body !== null ? body : {}) as Record<
    string,
    unknown
  >
  if (typeof text !== 'string' || typeof signature !== 'string') {
    throw badRequest('statement and signature are required text fields')
  }
  if (!STATEMENT_SIG.test(signature)) throw badRequest('signature must be <keyId>.<base64url signature>')
  let parsed
  try {
    parsed = validateServerStatement(text)
  } catch (error) {
    if (error instanceof ValidationError) throw badRequest(error.message)
    throw error
  }
  if (parsed.appId !== appId) throw badRequest('statement appId does not match the path')

  const keys = await serverKeys(env)
  if (!keys.current) throw new HttpError('conflict', 'this server holds no current server key')
  const keyId = await keyIdOf(Uint8Array.from(atob(parsed.key), (char) => char.charCodeAt(0)))
  if (keyId !== keys.current.keyId) throw new HttpError('conflict', 'statement names a key other than the current one')

  const nowSeconds = Math.floor(Date.now() / 1000)
  if (parsed.seq > nowSeconds + MAX_SEQ_AHEAD_S) throw badRequest('statement seq is more than a day ahead')

  const at = new Date().toISOString()
  // The seq rule is in the write: two uploads that run together can not leave the lower one stored, because a device
  // that saw the higher seq would then reject every answer. The audit row is written only when the statement was.
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO server_statements (app_id, seq, key_id, statement, signature, uploaded_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (app_id) DO UPDATE SET seq = excluded.seq, key_id = excluded.key_id, statement = excluded.statement,
         signature = excluded.signature, uploaded_at = excluded.uploaded_at
       WHERE excluded.seq > server_statements.seq
         OR (excluded.seq = server_statements.seq AND excluded.statement = server_statements.statement)`,
    ).bind(appId, parsed.seq, keyId, text, signature, at),
    env.DB.prepare(
      `INSERT INTO audit (at, actor, action, target, detail)
       SELECT ?, ?, 'server_statement.upload', ?, json_object('seq', ?, 'keyId', ?) WHERE changes() = 1`,
    ).bind(at, actor, appId, parsed.seq, keyId),
  ])
  if (results[0]?.meta.changes === 0) {
    throw new HttpError('conflict', 'statement seq is lower than the stored one, or equal with different text')
  }
  return json({ appId, seq: parsed.seq, keyId })
}
