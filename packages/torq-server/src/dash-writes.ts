// The console's write routes (dashboard.md, "Console API"). They run the same rules as the device Worker's admin routes
// (`releases.ts`), and write the audit rows with the caller as the actor.
import type { DashRollbackResponse, PatchDashReleaseResponse } from 'torq-protocol'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { HttpError, json, readJson } from './http'
import { actorOf } from './permissions'
import { changeRelease, parseChannelKey, parseReleaseChange, rollBack, toDashRelease, type Rollback } from './releases'

/** `PATCH /v1/dash/releases/:id`: one of `{ rolloutPercent }`, `{ paused }` and `{ enabled }`. */
export async function patchRelease(
  { env, request, principal }: DashContext,
  match: RegExpExecArray,
): Promise<Response> {
  const id = decodeURIComponent(match[1] ?? '')
  const change = parseReleaseChange(await readJson(request, { requireJsonType: true }), { single: true })
  const row = await changeRelease(env.DB, actorOf(principal), requestNow(env, request), id, change)
  const body: PatchDashReleaseResponse = { release: toDashRelease(row) }
  return json(body)
}

/** `POST /v1/dash/rollback`: the channel, and exactly one of `to`, `newest: true` and `embedded: true`. */
export async function rollback({ env, request, principal }: DashContext): Promise<Response> {
  const body = await readJson(request, { requireJsonType: true })
  const channel = parseChannelKey(body)
  const { to, newest, embedded } = body as Record<string, unknown>
  if (to !== undefined && (typeof to !== 'string' || to === '')) {
    throw new HttpError('invalid_request', 'to must be a release id')
  }
  if ((newest !== undefined && newest !== true) || (embedded !== undefined && embedded !== true)) {
    throw new HttpError('invalid_request', 'newest and embedded must be true')
  }
  const modes: Rollback[] = []
  if (to !== undefined) modes.push({ to: to as string })
  if (newest === true) modes.push({ newest: true })
  if (embedded === true) modes.push({ embedded: true })
  const [mode] = modes
  if (modes.length !== 1 || !mode) throw new HttpError('invalid_request', 'give exactly one of to, newest and embedded')
  const result: DashRollbackResponse = await rollBack(
    env.DB,
    actorOf(principal),
    requestNow(env, request),
    channel,
    mode,
  )
  return json(result)
}
