// The console's error-group routes (error-reports.md, "Console routes"): a release's groups, and clearing them. The
// device Worker writes the groups (`error-groups.ts`); nothing here is imported by it.
import type { ClearErrorsResponse, ErrorGroup, ErrorsResponse } from 'torq-protocol'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { readSourceMap } from './dash-maps'
import { HttpError, json } from './http'
import { actorOf } from './permissions'
import { AUDIT_INSERT } from './releases'

interface GroupRow {
  key: string
  top: number
  sample: string
  reports: number
  failed: number
  err: number
  first_day: string
  last_day: string
}

const frames = (list: string) => list.split('.').map(Number)

function toGroup(row: GroupRow): ErrorGroup {
  return {
    key: frames(row.key),
    top: row.top,
    sample: frames(row.sample),
    reports: row.reports,
    failed: row.failed,
    err: row.err,
    firstDay: row.first_day,
    lastDay: row.last_day,
  }
}

async function requireRelease({ env }: DashContext, match: RegExpExecArray): Promise<string> {
  const id = decodeURIComponent(match[1] ?? '')
  const release = await env.DB.prepare('SELECT 1 AS found FROM releases WHERE id = ?').bind(id).first()
  if (!release) throw new HttpError('not_found', 'no such release')
  return id
}

/** `GET /v1/dash/releases/:id/errors`: the release's groups, most reports first, and its source map's details. */
export async function getErrors(context: DashContext, match: RegExpExecArray): Promise<Response> {
  const id = await requireRelease(context, match)
  const { env } = context
  const [{ results }, sourceMap] = await Promise.all([
    env.DB.prepare(
      `SELECT key, top, sample, reports, failed, err, first_day, last_day FROM error_groups
       WHERE release_id = ? ORDER BY reports DESC, last_day DESC, key`,
    )
      .bind(id)
      .all<GroupRow>(),
    readSourceMap(env.DB, id),
  ])
  return json({ groups: results.map(toGroup), sourceMap } satisfies ErrorsResponse)
}

/**
 * `DELETE /v1/dash/releases/:id/errors`: deletes the release's groups and today's `eg:` counter for it, so new groups
 * can form at once. The audit row counts the groups first, in the same batch.
 */
export async function clearErrors(context: DashContext, match: RegExpExecArray): Promise<Response> {
  const id = await requireRelease(context, match)
  const { env, request, principal } = context
  const at = requestNow(env, request).toISOString()
  const [, deleted] = await env.DB.batch([
    env.DB.prepare(
      `${AUDIT_INSERT} SELECT ?, ?, 'release.errors_cleared', ?, json_object('cleared', COUNT(*))
       FROM error_groups WHERE release_id = ?`,
    ).bind(at, actorOf(principal), id, id),
    env.DB.prepare('DELETE FROM error_groups WHERE release_id = ?').bind(id),
    env.DB.prepare("DELETE FROM usage WHERE day = ? AND key = 'eg:' || ?").bind(at.slice(0, 10), id),
  ])
  return json({ cleared: deleted?.meta.changes ?? 0 } satisfies ClearErrorsResponse)
}
