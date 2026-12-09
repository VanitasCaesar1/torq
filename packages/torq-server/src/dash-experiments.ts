// The console's experiment routes (experiments.md, "Console API"). Writes run the same functions as the device Worker's
// admin routes, with the caller as the actor.
import { experimentData, type InsightsRow } from 'torq-protocol'
import { requestNow } from './clock'
import { deviceWorker, type DashContext } from './dash'
import { requireQuery } from './dash-reads'
import {
  EXPERIMENTS_SCHEMA,
  armRows,
  endExperiment,
  getExperiment,
  listExperiments,
  parseEndBody,
  parseRaiseBody,
  parseStartBody,
  raiseExperiment,
  requireExperiment,
  startExperiment,
} from './experiments'
import { HttpError, json, readJson } from './http'
import { actorOf } from './permissions'
import { previousRelease, releaseById } from './releases'

const DAY_MS = 86_400_000

/**
 * Start and Raise write columns an older device Worker does not know, and a launch it answers would ignore them. On
 * Cloudflare the console asks the device Worker for its schema first; Docker has one process, so there is nothing to ask.
 */
async function requireDeviceSchema(env: DashContext['env']): Promise<void> {
  if (!env.DEVICE) return
  const device = await deviceWorker(env)
  if (!device || device.schema < EXPERIMENTS_SCHEMA) {
    throw new HttpError('conflict', 'The device Worker is older than this console. Run `torq deploy` first.')
  }
}

export async function listDashExperiments({ env, url }: DashContext): Promise<Response> {
  const platform = requireQuery(url, 'platform')
  if (platform !== 'ios' && platform !== 'android') {
    throw new HttpError('invalid_request', 'platform must be ios or android')
  }
  const experiments = await listExperiments(env.DB, {
    appId: requireQuery(url, 'appId'),
    channel: requireQuery(url, 'channel'),
    platform,
  })
  return json({ experiments })
}

/** One experiment's numbers, built by the same functions the CLI uses, from the per-day rows of its arms. */
export async function getDashExperiment({ env, request }: DashContext, match: RegExpExecArray): Promise<Response> {
  const row = await requireExperiment(env.DB, decodeURIComponent(match[1] ?? ''))
  const experiment = await getExperiment(env.DB, row.id)
  if (!experiment) throw new HttpError('experiment_not_found', 'no such experiment')
  const today = requestNow(env, request).toISOString().slice(0, 10)
  const until = row.ended_at ? row.ended_at.slice(0, 10) : today
  const floor = new Date(Date.parse(until) - 89 * DAY_MS).toISOString().slice(0, 10)
  const started = row.started_at.slice(0, 10)
  const since = started > floor ? started : floor

  const arms = await armRows(env.DB, row)
  const newest = arms[arms.length - 1]
  // The outside release is the previous release of the newest arm, with the experiment's other arms skipped.
  const before = newest ? await previousRelease(env.DB, newest) : null
  const outside = before ? await releaseById(env.DB, before.id) : null
  const { results } = await env.DB.prepare(
    `SELECT release_id, day, event, reason, count FROM stats
     WHERE release_id IN (SELECT value FROM json_each(?)) AND day >= ?`,
  )
    .bind(JSON.stringify(arms.map((arm) => arm.id)), since)
    .all<{ release_id: string; day: string; event: string; reason: string; count: number }>()
  const rows: InsightsRow[] = results.map((r) => ({
    releaseId: r.release_id,
    day: r.day,
    event: r.event,
    reason: r.reason,
    count: r.count,
  }))
  return json(experimentData(experiment, outside ? [...arms, outside] : arms, rows, today))
}

export async function createExperiment({ env, request, principal }: DashContext): Promise<Response> {
  const input = parseStartBody(await readJson(request, { requireJsonType: true }))
  await requireDeviceSchema(env)
  return json(await startExperiment(env.DB, actorOf(principal), requestNow(env, request), input))
}

export async function raiseDashExperiment(
  { env, request, principal }: DashContext,
  match: RegExpExecArray,
): Promise<Response> {
  const percent = parseRaiseBody(await readJson(request, { requireJsonType: true }))
  await requireDeviceSchema(env)
  const id = decodeURIComponent(match[1] ?? '')
  return json(await raiseExperiment(env.DB, actorOf(principal), requestNow(env, request), id, percent))
}

export async function endDashExperiment(
  { env, request, principal }: DashContext,
  match: RegExpExecArray,
): Promise<Response> {
  const input = parseEndBody(await readJson(request, { requireJsonType: true }))
  const id = decodeURIComponent(match[1] ?? '')
  return json(await endExperiment(env.DB, actorOf(principal), requestNow(env, request), id, input))
}
