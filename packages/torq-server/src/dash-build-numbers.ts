// The console's route that hands out store build numbers (docs/designs/ship.md, D7). The device Worker never imports
// this file.
import {
  ValidationError,
  parseBuildNumberRequest,
  type BuildNumberRequest,
  type BuildNumberResponse,
} from 'torq-protocol'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { readObject } from './dash-team'
import { HttpError, badRequest, json } from './http'
import { actorOf, can } from './permissions'
import { AUDIT_INSERT } from './releases'

/** Play's largest `versionCode` is 2,100,000,000: the server never hands out that number or a higher one. */
const BUILD_NUMBER_LIMIT = 2_100_000_000
/** How far above its own highest number the server accepts a floor without `raise`. */
const FLOOR_MARGIN = 1000

/** The build part of `<version>/<build>`: the text after the last `/`, when it is only digits. Otherwise null. */
export function buildPartOf(binaryVersion: string): number | null {
  const part = binaryVersion.slice(binaryVersion.lastIndexOf('/') + 1)
  // 15 digits keep the value exact. A longer one is a number no store takes, so it is not a build number.
  return binaryVersion.includes('/') && /^\d{1,15}$/.test(part) ? Number(part) : null
}

/**
 * The highest build number among the app's registered builds on a platform, or 0. Only registered rows count: a row a
 * launch made comes from an unauthenticated request, and counting it would let anyone push the counter toward Play's
 * limit.
 */
async function registeredMax(db: D1Database, req: BuildNumberRequest): Promise<number> {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT binary_version FROM binaries
       WHERE app_id = ? AND platform = ? AND registered_at IS NOT NULL AND binary_version LIKE '%/%'`,
    )
    .bind(req.appId, req.platform)
    .all<{ binary_version: string }>()
  let max = 0
  for (const row of results) max = Math.max(max, buildPartOf(row.binary_version) ?? 0)
  return max
}

/**
 * `POST /v1/dash/build-numbers`: takes the next build number for an app and platform. The answer is one above the
 * highest of the request's floor, the counter and the registered builds' numbers. One statement writes the counter, so
 * requests that run together each get a different number. Numbers skipped by a failed build are not reused.
 */
export async function takeBuildNumber({ env, request, principal }: DashContext): Promise<Response> {
  let req: BuildNumberRequest
  try {
    req = parseBuildNumberRequest(await readObject(request))
  } catch (error) {
    if (error instanceof ValidationError) throw badRequest(error.message)
    throw error
  }
  if (req.raise === true && !can('build_number.raise', principal)) {
    throw new HttpError('forbidden', 'only an owner or the admin token can raise a build number')
  }
  const at = requestNow(env, request).toISOString()
  const [counter, registered] = await Promise.all([
    env.DB.prepare('SELECT last FROM build_numbers WHERE app_id = ? AND platform = ?')
      .bind(req.appId, req.platform)
      .first<number>('last'),
    registeredMax(env.DB, req),
  ])
  const high = Math.max(counter ?? 0, registered)
  const raised = req.floor > high + FLOOR_MARGIN
  if (raised && req.raise !== true) {
    throw new HttpError(
      'conflict',
      `floor ${req.floor} is more than ${FLOOR_MARGIN} above this server's highest build number (${high}). Check the number, or raise it on purpose`,
    )
  }
  // The guards are in the statement, so a result at the limit stores nothing: the insert selects no row, and the
  // update does not run. Either way no row comes back.
  const start = Math.max(req.floor, registered) + 1
  const taken = await env.DB.prepare(
    `INSERT INTO build_numbers (app_id, platform, last, updated_at) SELECT ?1, ?2, ?3, ?4 WHERE ?3 < ?5
     ON CONFLICT (app_id, platform) DO UPDATE
       SET last = max(build_numbers.last + 1, excluded.last), updated_at = excluded.updated_at
       WHERE max(build_numbers.last + 1, excluded.last) < ?5
     RETURNING last`,
  )
    .bind(req.appId, req.platform, start, at, BUILD_NUMBER_LIMIT)
    .first<number>('last')
  if (taken === null) {
    throw new HttpError(
      'conflict',
      `this app's next build number would be ${BUILD_NUMBER_LIMIT} or more, which Play refuses`,
    )
  }
  await env.DB.prepare(`${AUDIT_INSERT} VALUES (?, ?, ?, ?, ?)`)
    .bind(
      at,
      actorOf(principal),
      raised ? 'build_number.raised' : 'build_number.taken',
      `${req.appId}/${req.platform}`,
      JSON.stringify(
        raised
          ? { floor: req.floor, from: high, to: taken, buildNumber: taken }
          : { floor: req.floor, buildNumber: taken },
      ),
    )
    .run()
  const body: BuildNumberResponse = { buildNumber: taken }
  return json(body)
}
