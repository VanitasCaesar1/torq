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
    db
      .prepare(
        `${AUDIT_INSERT} SELECT ?, ?, 'binary.registered', ?,
           json_object('binaryVersion', ?, 'frameworkId', ?, 'bundleSha256', ?, 'channel', ?, 'commit', ?)
         WHERE EXISTS (SELECT 1 FROM binaries WHERE ${BINARY_KEY} AND registration_id = ?)`,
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
        registrationId,
      ),
  ])

  const row = await readBinary(db, key, req.channel)
  if (!row) throw new HttpError('internal', 'the registered build could not be read back')
  if (row.bundle_sha256 !== req.bundleSha256) {
    throw new HttpError(
      'binary_conflict',
      `${req.binaryVersion} is already registered with framework id ${req.frameworkId.slice(0, 4)}… and another embedded bundle`,
    )
  }
  const others = await db
    .prepare(
      'SELECT framework_id, launched FROM binaries WHERE app_id = ? AND platform = ? AND binary_version = ? AND framework_id != ?',
    )
    .bind(req.appId, req.platform, req.binaryVersion, req.frameworkId)
    .all<{ framework_id: string; launched: number }>()
  const created = row.registration_id === registrationId
  const body: RegisterBinaryResponse = {
    binary: toDashBinary(row),
    minSeq: row.min_seq,
    alreadyRegistered: !created,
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
  const [, removed] = await env.DB.batch([
    env.DB.prepare(
      `${AUDIT_INSERT} SELECT ?, ?, 'binary.unregistered', app_id || '/' || platform || '/' || framework_id,
         json_object('binaryVersion', binary_version, 'frameworkId', framework_id, 'bundleSha256', bundle_sha256,
           'channel', registered_channel, 'commit', registered_commit)
       FROM binaries WHERE ${BINARY_KEY} AND launched = 0`,
    ).bind(at, actorOf(principal), ...key),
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
