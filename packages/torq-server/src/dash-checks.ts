// The checks' routes (dashboard.md, "Console API"): the owner's settings, and the dry run that shows what the next run
// would do.
import type { CheckSetting, CheckSettingsResponse } from 'torq-protocol'
import { dryRunResponse, runChecks } from './checks/run'
import { SETTINGS_SQL, effectiveSettings, parseSettings, type SettingsRow } from './checks/settings'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { HttpError, json, readJson } from './http'
import { actorOf } from './permissions'

/** `GET /v1/dash/check-settings`: every kind's settings in force. */
export async function getCheckSettings({ env }: DashContext): Promise<Response> {
  const { results } = await env.DB.prepare(SETTINGS_SQL).all<SettingsRow>()
  const body: CheckSettingsResponse = effectiveSettings(results)
  return json(body)
}

const FIELDS = ['enabled', 'threshold', 'minSample', 'autoPause'] as const

/**
 * `PUT /v1/dash/check-settings`: replaces the settings of the kinds it lists. Only what changes is written, and the one
 * `check_settings.changed` audit row says what each kind went from and to; a body that changes nothing writes no row.
 */
export async function putCheckSettings({ env, request, principal }: DashContext): Promise<Response> {
  const wanted = parseSettings(await readJson(request, { requireJsonType: true }))
  const { results } = await env.DB.prepare(SETTINGS_SQL).all<SettingsRow>()
  const current = effectiveSettings(results)
  const before = new Map(current.map((setting) => [setting.kind, setting]))

  const changes: Record<string, Record<string, [unknown, unknown]>> = {}
  const upserts: D1PreparedStatement[] = []
  const after = new Map(before)
  for (const next of wanted) {
    const old = before.get(next.kind) as CheckSetting
    const diff: Record<string, [unknown, unknown]> = {}
    for (const field of FIELDS) if (old[field] !== next[field]) diff[field] = [old[field], next[field]]
    if (Object.keys(diff).length === 0) continue
    changes[next.kind] = diff
    after.set(next.kind, next)
    upserts.push(
      env.DB.prepare(
        `INSERT INTO check_settings (kind, enabled, threshold, min_sample, auto_pause) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (kind) DO UPDATE SET enabled = excluded.enabled, threshold = excluded.threshold,
           min_sample = excluded.min_sample, auto_pause = excluded.auto_pause`,
      ).bind(next.kind, next.enabled ? 1 : 0, next.threshold, next.minSample, next.autoPause ? 1 : 0),
    )
  }
  if (upserts.length > 0) {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, 'check_settings.changed', NULL, ?)",
      ).bind(requestNow(env, request).toISOString(), actorOf(principal), JSON.stringify({ changes })),
      ...upserts,
    ])
  }
  const body: CheckSettingsResponse = [...after.values()]
  return json(body)
}

/**
 * `POST /v1/dash/checks/run?dryRun=1`: what a run would open, update, resolve and pause, from the same reads and rules
 * as a real one. It writes nothing, not even the lease. A real run is the cron trigger's alone: an on-demand one would
 * spend the free plan's database queries outside the schedule.
 */
export async function runChecksNow({ env, request, url }: DashContext): Promise<Response> {
  if (url.searchParams.get('dryRun') !== '1') {
    throw new HttpError('invalid_request', 'only dryRun=1 is supported: the checks run on their own every 15 minutes')
  }
  const result = await runChecks(env, requestNow(env, request), { dryRun: true })
  if (!result.ran || !result.dryRun) throw new Error('a dry run answers with its plan')
  return json(dryRunResponse(result.plan))
}
