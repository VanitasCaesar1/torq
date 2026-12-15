// The console's routes that register and unregister a store build (binary-registration.md, "Server routes"). The device
// Worker never imports this file: it has no room for it, and a launch does not need it.
import {
  ValidationError,
  parseRegisterBinary,
  type RegisterBinaryRequest,
  type RegisterBinaryResponse,
} from 'torq-protocol'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { BINARY_SELECT, platformQuery, requireQuery, toDashBinary, type BinaryRow } from './dash-reads'
import { readObject } from './dash-team'
import { randomToken } from './encoding'
import { HttpError, badRequest, json } from './http'
import { actorOf } from './permissions'
import { AUDIT_INSERT } from './releases'

const BINARY_KEY = 'app_id = ? AND platform = ? AND framework_id = ? AND binary_version = ?'

/** The row as the list reads it, with `getsNow` worked out for `channel`. */
function readBinary(db: D1Database, key: string[], channel: string): Promise<BinaryRow | null> {
  return db
    .prepare(
      `${BINARY_SELECT} WHERE b.app_id = ?2 AND b.platform = ?3 AND b.framework_id = ?4 AND b.binary_version = ?5`,
    )
    .bind(channel, ...key)
    .first<BinaryRow>()
}

/**
 * `POST /v1/dash/binaries`: records a store build before any device launches it. One batch inserts the row and its
 * audit row; on a conflict it only fills in the registration facts of a row that has none. `db` is a parameter so a test
 * can run another request between this one's start and its write.
 */
export async function registerBinary(
  { env, request, principal }: DashContext,
  db: D1Database = env.DB,
): Promise<Response> {
  let req: RegisterBinaryRequest
  try {
    req = parseRegisterBinary(await readObject(request))
  } catch (error) {
    if (error instanceof ValidationError) throw badRequest(error.message)
    throw error
  }
  const at = requestNow(env, request).toISOString()
  // The audit row checks this token, so a request that lost a race writes none.
  const registrationId = randomToken(12)
  const key = [req.appId, req.platform, req.frameworkId, req.binaryVersion]
  await db.batch([
    db
      .prepare(
        `INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq, signed_answers,
           launched, registered_at, framework, engine, bytecode_version, bundle_sha256, registered_channel,
           registered_commit, registration_id)
         SELECT ?1, ?2, ?3, ?4, ?5, COALESCE(MAX(seq), 0), ?6, 0, ?5, ?7, ?8, ?9, ?10, ?11, ?12, ?13
         FROM releases WHERE true
         ON CONFLICT (app_id, platform, framework_id, binary_version) DO UPDATE
           SET registered_at = excluded.registered_at, framework = excluded.framework, engine = excluded.engine,
             bytecode_version = excluded.bytecode_version, bundle_sha256 = excluded.bundle_sha256,
             registered_channel = excluded.registered_channel, registered_commit = excluded.registered_commit,
             registration_id = excluded.registration_id
           WHERE binaries.bundle_sha256 IS NULL`,
      )
      .bind(
        ...key,
        at,
        req.signedAnswers ? 1 : 0,
        req.framework,
        req.engine,
        req.bytecodeVersion,
        req.bundleSha256,
        req.channel,
        req.commit,
        registrationId,
      ),
    // When this request filled in the row (a new row, or a launched one that had no registration), any channel row
    // already there is left by an earlier registration whose `binaries` row was deleted by hand. It must not stand in
    // for this one. This keys on the request's token, not on time, so registrations that commit out of clock order
    // keep their rows.
    db
      .prepare(
        `DELETE FROM binary_channels WHERE ${BINARY_KEY}
           AND EXISTS (SELECT 1 FROM binaries WHERE ${BINARY_KEY} AND registration_id = ?)`,
      )
      .bind(...key, ...key, registrationId),
    // A console Worker built from main before 0019 that ran after the migration wrote only `registered_channel`. Copy it here.
    db
      .prepare(
        `INSERT INTO binary_channels (app_id, platform, framework_id, binary_version, channel, bundle_sha256,
           registered_at, registered_commit, registration_id)
         SELECT app_id, platform, framework_id, binary_version, registered_channel, bundle_sha256, registered_at,
           registered_commit, COALESCE(registration_id, '')
         FROM binaries WHERE ${BINARY_KEY} AND registered_channel IS NOT NULL AND bundle_sha256 IS NOT NULL
           AND registered_at IS NOT NULL
         ON CONFLICT DO NOTHING`,
      )
      .bind(...key),
    // One row per channel, so two variants of a version (staging and production) each register. A channel that is
    // already there keeps its row. The build's signed answers, bytecode version and framework are the first
    // registration's and are not stored per channel, so a later channel is recorded only when its artifact agrees.
    db
      .prepare(
        `INSERT INTO binary_channels (app_id, platform, framework_id, binary_version, channel, bundle_sha256,
           registered_at, registered_commit, registration_id)
         SELECT app_id, platform, framework_id, binary_version, ?, ?, ?, ?, ? FROM binaries WHERE ${BINARY_KEY}
           AND (registration_id = ? OR (signed_answers = ? AND bytecode_version IS ? AND framework = ?))
         ON CONFLICT DO NOTHING`,
      )
      .bind(
        req.channel,
        req.bundleSha256,
        at,
        req.commit,
        registrationId,
        ...key,
        registrationId,
        req.signedAnswers ? 1 : 0,
        req.bytecodeVersion,
        req.framework,
      ),
    db
      .prepare(
        `${AUDIT_INSERT} SELECT ?, ?, 'binary.registered', ?,
           json_object('binaryVersion', ?, 'frameworkId', ?, 'bundleSha256', ?, 'channel', ?, 'commit', ?)
         WHERE EXISTS (SELECT 1 FROM binary_channels WHERE ${BINARY_KEY} AND channel = ? AND registration_id = ?)`,
      )
      .bind(
        at,
        actorOf(principal),
        `${req.appId}/${req.platform}/${req.frameworkId}`,
        req.binaryVersion,
        req.frameworkId,
        req.bundleSha256,
        req.channel,
        req.commit,
        ...key,
        req.channel,
        registrationId,
      ),
  ])

  const row = await readBinary(db, key, req.channel)
  if (!row) throw new HttpError('internal', 'the registered build could not be read back')
  const registered = await db
    .prepare(`SELECT bundle_sha256, registration_id FROM binary_channels WHERE ${BINARY_KEY} AND channel = ?`)
    .bind(...key, req.channel)
    .first<{ bundle_sha256: string; registration_id: string }>()
  if (!registered) {
    // The row exists, so the channel was refused: its artifact differs from the build's first registration.
    throw new HttpError(
      'binary_conflict',
      `${req.binaryVersion} is already registered with framework id ${req.frameworkId.slice(0, 4)}… and other build facts (signed answers, Hermes bytecode version or framework), so channel ${req.channel} cannot be added`,
    )
  }
  if (registered.bundle_sha256 !== req.bundleSha256) {
    throw new HttpError(
      'binary_conflict',
      `${req.binaryVersion} is already registered on channel ${req.channel} with framework id ${req.frameworkId.slice(0, 4)}… and another embedded bundle`,
    )
  }
  const others = await db
    .prepare(
      'SELECT framework_id, launched FROM binaries WHERE app_id = ? AND platform = ? AND binary_version = ? AND framework_id != ?',
    )
    .bind(req.appId, req.platform, req.binaryVersion, req.frameworkId)
    .all<{ framework_id: string; launched: number }>()
  const created = registered.registration_id === registrationId
  // The floor is taken when the build's row is inserted. A later channel, or a registration over a launched row, keeps
  // the one the row had, so the CLI must not call it new.
  const build = await db
    .prepare(`SELECT first_seen, registered_at, registration_id, launched FROM binaries WHERE ${BINARY_KEY}`)
    .bind(...key)
    .first<{ first_seen: string; registered_at: string | null; registration_id: string | null; launched: number }>()
  const floorSet = build !== null && build.registration_id === registrationId && build.launched === 0
  const body: RegisterBinaryResponse = {
    binary: toDashBinary(row),
    minSeq: row.min_seq,
    alreadyRegistered: !created,
    floorSet,
    floorAt: floorTakenAt(build, at),
    sameVersion: others.results.map((r) => ({
      frameworkId: r.framework_id,
      source: r.launched === 1 ? 'reported' : 'registered',
    })),
  }
  return json(body, created ? 201 : 200)
}

/**
 * `DELETE /v1/dash/binaries`: removes a registered build no device has launched. The delete and its audit row both
 * check `launched = 0`, so a launch that lands first keeps the row.
 */
export async function unregisterBinary({ env, request, url, principal }: DashContext): Promise<Response> {
  const key = [
    requireQuery(url, 'appId'),
    platformQuery(url),
    requireQuery(url, 'frameworkId'),
    requireQuery(url, 'binaryVersion'),
  ]
  const at = requestNow(env, request).toISOString()
  const [, , removed] = await env.DB.batch([
    env.DB.prepare(
      `${AUDIT_INSERT} SELECT ?, ?, 'binary.unregistered', app_id || '/' || platform || '/' || framework_id,
         json_object('binaryVersion', binary_version, 'frameworkId', framework_id, 'bundleSha256', bundle_sha256,
           'channel', registered_channel, 'commit', registered_commit,
           'channels', json((SELECT json_group_array(channel) FROM (SELECT channel FROM binary_channels
             WHERE ${BINARY_KEY} ORDER BY channel))))
       FROM binaries WHERE ${BINARY_KEY} AND launched = 0`,
    ).bind(at, actorOf(principal), ...key, ...key),
    env.DB.prepare(
      `DELETE FROM binary_channels WHERE ${BINARY_KEY}
         AND EXISTS (SELECT 1 FROM binaries WHERE ${BINARY_KEY} AND launched = 0)`,
    ).bind(...key, ...key),
    env.DB.prepare(`DELETE FROM binaries WHERE ${BINARY_KEY} AND launched = 0`).bind(...key),
  ])
  if (removed?.meta.changes === 1) return json({ ok: true })
  const left = await env.DB.prepare(`SELECT 1 AS found FROM binaries WHERE ${BINARY_KEY}`)
    .bind(...key)
    .first()
  if (left) {
    throw new HttpError(
      'binary_reported',
      'devices have launched this build; see "Remove a wrong binary row" in the self-hosting docs',
    )
  }
  throw new HttpError('not_found', 'no such binary')
}

/** When the row's `min_seq` was taken: the earlier of its registration and its first launch. A launch moves `first_seen` only. */
function floorTakenAt(build: { first_seen: string; registered_at: string | null } | null, fallback: string): string {
  if (build === null) return fallback
  return build.registered_at !== null && build.registered_at < build.first_seen ? build.registered_at : build.first_seen
}
