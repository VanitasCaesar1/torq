// The console's ramp routes (guarded-rollouts.md, section 5). Console Worker only.
import type { CancelRampResponse, PutRampResponse, ResumeRampResponse } from 'torq-protocol'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { RELEASE_READ_SQL, channelQuery } from './dash-reads'
import { HttpError, json, readJson } from './http'
import { actorOf } from './permissions'
import { toDashRelease, type ReleaseReadRow } from './releases'
import { cancelRamp, parsePutBody, putRamp, rampsRead, resumeRamp } from './ramps'

const releaseId = (match: RegExpExecArray): string => decodeURIComponent(match[1] ?? '')

/** The release as the read routes show it, with its ramp. */
async function readRelease({ env }: DashContext, id: string) {
  const row = await env.DB.prepare(`${RELEASE_READ_SQL} WHERE r.id = ?`).bind(id).first<ReleaseReadRow>()
  if (!row) throw new HttpError('not_found', 'no such release')
  return toDashRelease(row)
}

/** `PUT /v1/dash/releases/:id/ramp`: starts a ramp, or edits the active one. */
export async function putDashRamp(context: DashContext, match: RegExpExecArray): Promise<Response> {
  const { env, request, principal } = context
  const body = parsePutBody(await readJson(request, { requireJsonType: true }))
  const id = releaseId(match)
  const result = await putRamp(env.DB, actorOf(principal), requestNow(env, request), id, body)
  const response: PutRampResponse = { release: await readRelease(context, id), ...result }
  return json(response)
}

/** `DELETE /v1/dash/releases/:id/ramp`. */
export async function cancelDashRamp(
  { env, request, principal }: DashContext,
  match: RegExpExecArray,
): Promise<Response> {
  const ramp = await cancelRamp(env.DB, actorOf(principal), requestNow(env, request), releaseId(match))
  const response: CancelRampResponse = { ramp }
  return json(response)
}

/** `POST /v1/dash/releases/:id/ramp/resume`. */
export async function resumeDashRamp(context: DashContext, match: RegExpExecArray): Promise<Response> {
  const { env, request, principal } = context
  const id = releaseId(match)
  const ramp = await resumeRamp(env.DB, actorOf(principal), requestNow(env, request), id)
  const response: ResumeRampResponse = { release: await readRelease(context, id), ramp }
  return json(response)
}

/** `GET /v1/dash/ramps?appId&platform&channel[&frameworkId][&releases=<id,…>]`. */
export async function listDashRamps({ env, url }: DashContext): Promise<Response> {
  const channel = channelQuery(url)
  const frameworkId = url.searchParams.get('frameworkId')
  const listed = url.searchParams.get('releases')
  const ids = listed === null || listed === '' ? [] : listed.split(',')
  return json(await rampsRead(env.DB, channel, frameworkId === '' ? null : frameworkId, ids))
}
