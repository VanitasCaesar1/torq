import { env, exec } from './target'
import { describe, expect, it } from 'vitest'
import { admin, freshApp, publish } from './helpers'

// The device Worker's admin routes keep their v4.1 bodies and write audit rows for what they change (dashboard.md,
// PR 11). Each release's rows have its id as `target`, and the actor is `admin-token`.

interface AuditRow {
  id: number
  at: string
  actor: string
  action: string
  target: string
  detail: Record<string, unknown> | null
}

/** The change rows for these releases. Publishing writes `release.created`, which has its own test below. */
async function rowsFor(...ids: string[]): Promise<AuditRow[]> {
  const marks = ids.map(() => '?').join(',')
  const { results } = await env.DB.prepare(
    `SELECT id, at, actor, action, target, detail FROM audit
     WHERE target IN (${marks}) AND action != 'release.created' ORDER BY id`,
  )
    .bind(...ids)
    .all<Omit<AuditRow, 'detail'> & { detail: string | null }>()
  return results.map((row) => ({
    ...row,
    detail: row.detail === null ? null : (JSON.parse(row.detail) as Record<string, unknown>),
  }))
}

/** Rows for the releases a rollback stopped, in a fixed order: the order a rollback writes them in is not part of the contract. */
function byTarget(rows: AuditRow[]): AuditRow[] {
  return [...rows].sort((a, b) => a.target.localeCompare(b.target))
}

/** The rows as `action detail` strings, which read like the sentences they become. */
async function log(...ids: string[]): Promise<string[]> {
  return (await rowsFor(...ids)).map((row) => `${row.action} ${row.detail === null ? '-' : JSON.stringify(row.detail)}`)
}

function patch(id: string, body: unknown): Promise<Response> {
  return admin(`/v1/admin/releases/${id}`, { method: 'PATCH', body: JSON.stringify(body) })
}

function rollbackCall(body: unknown): Promise<Response> {
  return admin('/v1/admin/rollback', { method: 'POST', body: JSON.stringify(body) })
}

async function state(id: string): Promise<{ rollout_percent: number; enabled: number; paused: number }> {
  return (await env.DB.prepare('SELECT rollout_percent, enabled, paused FROM releases WHERE id = ?')
    .bind(id)
    .first()) as never
}

describe('audit rows for publishing', () => {
  it('writes release.created with the starting percent', async () => {
    const app = freshApp()
    const { id } = await publish({ appId: app, rolloutPercent: 10 })
    const { results } = await env.DB.prepare('SELECT actor, action, target, detail FROM audit WHERE target = ?')
      .bind(id)
      .all<{ actor: string; action: string; target: string; detail: string }>()
    expect(results).toEqual([
      { actor: 'admin-token', action: 'release.created', target: id, detail: JSON.stringify({ percent: 10 }) },
    ])
  })
})

describe('audit rows for each admin action', () => {
  it('writes one row per real change, with the release as target and the admin token as actor', async () => {
    const app = freshApp()
    const { id } = await publish({ appId: app, rolloutPercent: 10 })
    expect((await patch(id, { rolloutPercent: 40 })).status).toBe(200)
    expect((await patch(id, { paused: true })).status).toBe(200)
    expect((await patch(id, { paused: false })).status).toBe(200)
    expect((await patch(id, { enabled: false })).status).toBe(200)
    expect((await patch(id, { enabled: true })).status).toBe(200)
    expect(await log(id)).toEqual([
      'release.rollout {"from":10,"to":40}',
      'release.paused {"percent":40}',
      'release.unpaused {"percent":40}',
      'release.stopped -',
      'release.enabled {"percent":40}',
    ])
    for (const row of await rowsFor(id)) {
      expect(row.actor).toBe('admin-token')
      expect(row.target).toBe(id)
    }
  })

  it('stamps the audit row with the time the change set on the release', async () => {
    const { id } = await publish({ appId: freshApp(), rolloutPercent: 10 })
    await patch(id, { rolloutPercent: 20 })
    const stamp = (
      await env.DB.prepare('SELECT updated_at FROM releases WHERE id = ?').bind(id).first<{ updated_at: string }>()
    )?.updated_at
    expect((await rowsFor(id))[0]?.at).toBe(stamp)
  })

  it('writes nothing for a request that changes nothing', async () => {
    const { id } = await publish({ appId: freshApp(), rolloutPercent: 50 })
    // Live: an equal raise, an unpause and a re-enable are no-ops.
    for (const body of [{ rolloutPercent: 50 }, { paused: false }, { enabled: true }]) {
      expect((await patch(id, body)).status, JSON.stringify(body)).toBe(200)
    }
    await patch(id, { paused: true })
    expect((await patch(id, { paused: true })).status).toBe(200)
    await patch(id, { enabled: false })
    expect((await patch(id, { enabled: false })).status).toBe(200)
    expect(await log(id)).toEqual(['release.paused {"percent":50}', 'release.stopped -'])
  })

  it('writes nothing for a refused request, and nothing of a refused combined body', async () => {
    const { id } = await publish({ appId: freshApp(), rolloutPercent: 50 })
    expect((await patch(id, { rolloutPercent: 20 })).status).toBe(409)
    expect((await patch(id, { rolloutPercent: 20, enabled: false })).status).toBe(409)
    expect((await patch(id, { rolloutPercent: 60, enabled: false, paused: true })).status).toBe(409)
    expect((await patch(id, { rolloutPercent: 0 })).status).toBe(400)
    expect((await patch(id, {})).status).toBe(400)
    expect(await log(id)).toEqual([])
    expect(await state(id)).toEqual({ rollout_percent: 50, enabled: 1, paused: 0 })
    // A stopped release can't be paused.
    await patch(id, { enabled: false })
    expect((await patch(id, { paused: true })).status).toBe(409)
    expect(await log(id)).toEqual(['release.stopped -'])
  })

  it("writes a row for each part of a combined body that changes something, in the batch's order", async () => {
    const { id } = await publish({ appId: freshApp(), rolloutPercent: 10 })
    await patch(id, { enabled: false })
    // The release is stopped, so `enabled: false` is a no-op here. Raising and pausing in one body is still two rows,
    // and the pause is the third write only if the release is enabled: re-enable and pause in the same body.
    expect((await patch(id, { rolloutPercent: 30, enabled: true, paused: true })).status).toBe(200)
    expect(await log(id)).toEqual([
      'release.stopped -',
      'release.rollout {"from":10,"to":30}',
      'release.enabled {"percent":30}',
      'release.paused {"percent":30}',
    ])
    expect(await state(id)).toEqual({ rollout_percent: 30, enabled: 1, paused: 1 })
    // Raising a stopped, paused release never unpauses it.
    await patch(id, { rolloutPercent: 70 })
    expect((await log(id)).at(-1)).toBe('release.rollout {"from":30,"to":70}')
    expect((await state(id)).paused).toBe(1)
  })

  it('records a re-enable of a paused release as release.enabled and leaves it live', async () => {
    const { id } = await publish({ appId: freshApp() })
    await patch(id, { paused: true })
    expect((await patch(id, { enabled: true })).status).toBe(200)
    expect(await log(id)).toEqual(['release.paused {"percent":100}', 'release.enabled {"percent":100}'])
    expect(await state(id)).toEqual({ rollout_percent: 100, enabled: 1, paused: 0 })
  })

  it('records `from` as the value the raise replaced, however raises race', async () => {
    const { id } = await publish({ appId: freshApp(), rolloutPercent: 5 })
    const answers = await Promise.all([20, 60, 40, 60, 90].map((rolloutPercent) => patch(id, { rolloutPercent })))
    expect(answers.every((r) => r.status === 200 || r.status === 409)).toBe(true)
    expect((await state(id)).rollout_percent).toBe(90)
    // The rows form one chain from 5 up to 90: each starts where the one before ended, and each is a real raise.
    const chain = (await rowsFor(id)).map((row) => row.detail as { from: number; to: number })
    expect(chain.length).toBeGreaterThan(0)
    let at = 5
    for (const { from, to } of chain) {
      expect(from).toBe(at)
      expect(to).toBeGreaterThan(from)
      at = to
    }
    expect(at).toBe(90)
  })

  it("is atomic: a change whose audit row can't be written is not made", async () => {
    const { id } = await publish({ appId: freshApp(), rolloutPercent: 10 })
    // The pool shares storage between tests, so the trigger is dropped in `finally`.
    await exec(
      `CREATE TRIGGER audit_refuses_${id.replaceAll('-', '_')} BEFORE INSERT ON audit WHEN NEW.target = '${id}' BEGIN SELECT RAISE(ABORT, 'audit refused'); END`,
    )
    try {
      expect((await patch(id, { rolloutPercent: 60 })).status).toBe(500)
      expect((await state(id)).rollout_percent).toBe(10)
    } finally {
      await exec(`DROP TRIGGER audit_refuses_${id.replaceAll('-', '_')}`)
    }
    expect(await log(id)).toEqual([])
  })
})

describe('audit rows for rollback', () => {
  async function channel(percents: number[] = [100, 100, 100, 100]) {
    const appId = freshApp()
    const ids: string[] = []
    for (const rolloutPercent of percents) ids.push((await publish({ appId, rolloutPercent })).id)
    return { appId, ids, body: { appId, platform: 'ios', channel: 'production' } }
  }

  it('to: an effect stopped row for each release it stops, paused or not, and an effect enabled row for the target', async () => {
    const { ids, body } = await channel()
    const [r1, r2, r3, r4] = ids as [string, string, string, string]
    await patch(r3, { paused: true })
    await patch(r4, { enabled: false }) // already stopped: a rollback leaves it alone
    await patch(r1, { enabled: false }) // the target is stopped, so it comes back
    const before = (await rowsFor(r1, r2, r3, r4)).length
    const response = await rollbackCall({ ...body, to: r1 })
    expect(await response.json()).toEqual({ disabled: 2, enabledId: r1, endedExperiments: [] })
    const rows = (await rowsFor(r1, r2, r3, r4)).slice(before)
    // The stopped rows come first, then the target's own.
    expect(byTarget(rows.slice(0, 2)).map((r) => [r.target, r.action, r.detail])).toEqual([
      [r2, 'release.rollback', { to: r1, effect: 'stopped' }],
      [r3, 'release.rollback', { to: r1, effect: 'stopped' }],
    ])
    expect([rows[2]?.target, rows[2]?.action, rows[2]?.detail]).toEqual([
      r1,
      'release.rollback',
      { to: r1, effect: 'enabled' },
    ])
    expect(rows).toHaveLength(3)
    expect(rows.every((r) => r.actor === 'admin-token')).toBe(true)
    expect(await state(r1)).toEqual({ rollout_percent: 100, enabled: 1, paused: 0 })
    expect((await state(r3)).enabled).toBe(0)
  })

  it('to a paused release makes it live, and an effect enabled row says so', async () => {
    const { ids, body } = await channel([100, 100])
    const [r1, r2] = ids as [string, string]
    await patch(r1, { paused: true })
    await rollbackCall({ ...body, to: r1 })
    expect(await state(r1)).toEqual({ rollout_percent: 100, enabled: 1, paused: 0 })
    expect(await log(r1)).toEqual([
      'release.paused {"percent":100}',
      'release.rollback {"to":"' + r1 + '","effect":"enabled"}',
    ])
    expect(await log(r2)).toEqual(['release.rollback {"to":"' + r1 + '","effect":"stopped"}'])
  })

  it('to a release that is already live writes only the rows for the releases it stops', async () => {
    const { ids, body } = await channel([100, 100, 100])
    const [r1, r2, r3] = ids as [string, string, string]
    expect(await (await rollbackCall({ ...body, to: r2 })).json()).toEqual({
      disabled: 1,
      enabledId: r2,
      endedExperiments: [],
    })
    expect(await log(r1)).toEqual([])
    expect(await log(r2)).toEqual([])
    expect(await log(r3)).toHaveLength(1)
    // Again: nothing newer is enabled and the target is live, so nothing is written.
    expect(await (await rollbackCall({ ...body, to: r2 })).json()).toEqual({
      disabled: 0,
      enabledId: r2,
      endedExperiments: [],
    })
    expect(await log(r1, r2, r3)).toHaveLength(1)
  })

  it("with no `to` still stops every enabled release, as the v4.1 CLI's --embedded expects", async () => {
    const { ids, body } = await channel([100, 100, 100])
    const [r1, r2, r3] = ids as [string, string, string]
    await patch(r2, { paused: true })
    await patch(r1, { enabled: false })
    const before = (await rowsFor(r1, r2, r3)).length
    expect(await (await rollbackCall(body)).json()).toEqual({ disabled: 2, enabledId: null, endedExperiments: [] })
    const rows = (await rowsFor(r1, r2, r3)).slice(before)
    expect(byTarget(rows).map((r) => [r.target, r.action, r.detail])).toEqual([
      [r2, 'release.rollback', { to: 'embedded', effect: 'stopped' }],
      [r3, 'release.rollback', { to: 'embedded', effect: 'stopped' }],
    ])
    for (const id of ids) expect((await state(id)).enabled).toBe(0)
    // Nothing left to stop: no rows.
    expect(await (await rollbackCall(body)).json()).toEqual({ disabled: 0, enabledId: null, endedExperiments: [] })
    expect((await rowsFor(r1, r2, r3)).length).toBe(before + 2)
  })

  it('only touches its own channel, and a `to` from another channel is 404 with no rows', async () => {
    const one = await channel([100, 100])
    const other = await channel([100, 100])
    expect((await rollbackCall({ ...one.body, to: other.ids[0] })).status).toBe(404)
    await rollbackCall(one.body)
    expect(await log(...other.ids)).toEqual([])
  })

  it("refuses `newest`, which only the console's route has, instead of stopping everything", async () => {
    const { ids, body } = await channel([100, 100])
    const response = await rollbackCall({ ...body, newest: true })
    expect(response.status).toBe(400)
    for (const id of ids) expect((await state(id)).enabled).toBe(1)
    expect(await log(...ids)).toEqual([])
  })
})

describe("the v4.1 CLI's calls against the audit-writing server", () => {
  // The calls `torq rollout`, `torq releases` and `torq rollback` make in v4.1 (f91b853), with exactly the bodies it
  // sends, and the response fields it reads.
  it('raise, stop, resume and rollback behave and answer as they did', async () => {
    const appId = freshApp()
    const r1 = (await publish({ appId, rolloutPercent: 10 })).id
    const r2 = (await publish({ appId, rolloutPercent: 10 })).id
    const r3 = (await publish({ appId, rolloutPercent: 10 })).id
    const key = { appId, platform: 'ios', channel: 'production' }

    const raised = (await (await patch(r3, { rolloutPercent: 50 })).json()) as {
      release: { id: string; rolloutPercent: number; enabled: boolean }
    }
    expect([raised.release.id, raised.release.rolloutPercent, raised.release.enabled]).toEqual([r3, 50, true])
    const lower = await patch(r3, { rolloutPercent: 20 })
    expect([lower.status, ((await lower.json()) as { error: string }).error]).toEqual([409, 'rollout_decrease'])

    // `torq rollback` with no flag: list, then PATCH enabled:false on the newest enabled release.
    const list = (await (
      await admin(`/v1/admin/releases?appId=${appId}&platform=ios&channel=production&limit=100`)
    ).json()) as {
      releases: { id: string; enabled: boolean }[]
    }
    expect(list.releases.map((r) => r.id)).toEqual([r3, r2, r1])
    const newest = list.releases.find((r) => r.enabled)
    expect(newest?.id).toBe(r3)
    expect((await patch(newest?.id as string, { enabled: false })).status).toBe(200)
    expect([(await state(r1)).enabled, (await state(r2)).enabled, (await state(r3)).enabled]).toEqual([1, 1, 0])

    // `--resume`, then `--to` and `--embedded`.
    expect((await patch(r3, { enabled: true })).status).toBe(200)
    expect(await (await rollbackCall({ ...key, to: r1 })).json()).toEqual({
      disabled: 2,
      enabledId: r1,
      endedExperiments: [],
    })
    expect(await (await rollbackCall(key)).json()).toEqual({ disabled: 1, enabledId: null, endedExperiments: [] })
    expect([(await state(r1)).enabled, (await state(r2)).enabled, (await state(r3)).enabled]).toEqual([0, 0, 0])
  })
})
