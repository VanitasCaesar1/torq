// D1 reports `meta.rows_read`; the SQLite adapter reports 0 (see `d1-sqlite.ts`), so the cost bound is checked on Cloudflare only.
import { describe, expect, it } from 'vitest'
import { BINARY_UPSERT_SQL, STATS_UPSERT_SQL, queryCandidates, readStatement } from '../../src/launch'
import { env } from '../target'
import { arms, started } from '../experiments-helpers'
import { binaryRow, register, registerBody } from '../binary-helpers'
import { FRAMEWORK, freshApp, launchBody, patchRelease, publish, uuidv4 } from '../helpers'

describe('launch query cost (A7)', () => {
  it('reads about 21 rows for a known binary with 25 enabled releases, and few for an unknown one', async () => {
    const app = freshApp()
    for (let i = 0; i < 25; i++) await publish({ appId: app })
    const known = launchBody({ appId: app }) // binaryVersion 1.0.0, registered by the first publish
    const knownResult = await queryCandidates(env as never, known)
    expect(knownResult.results).toHaveLength(20)
    expect(knownResult.meta.rows_read).toBeLessThanOrEqual(23)
    const unknown = launchBody({ appId: app }, { binaryVersion: '9.9.9/9' })
    const unknownResult = await queryCandidates(env as never, unknown)
    expect(unknownResult.results).toHaveLength(0)
    expect(unknownResult.meta.rows_read).toBeLessThanOrEqual(4)
  })

  it('still reads at most 23 rows with the 5 newest releases paused, and offers none of them', async () => {
    const app = freshApp()
    for (let i = 0; i < 25; i++) await publish({ appId: app })
    const pausedIds: string[] = []
    for (let i = 0; i < 5; i++) {
      const { id } = await publish({ appId: app })
      expect((await patchRelease(id, { paused: true })).status).toBe(200)
      pausedIds.push(id)
    }
    const result = await queryCandidates(env as never, launchBody({ appId: app }))
    expect(result.results).toHaveLength(20)
    expect(result.results.filter((r) => pausedIds.includes(r.id))).toEqual([])
    expect(result.meta.rows_read).toBeLessThanOrEqual(23)
  })
})

describe('launch query cost with a running experiment', () => {
  it('still reads at most 23 rows with two arms on top, and returns their experiment columns', async () => {
    const app = freshApp()
    for (let i = 0; i < 25; i++) await publish({ appId: app })
    const ids = await arms(app)
    const { experiment } = await started(app, ids, { percent: 40 })
    const result = await queryCandidates(env as never, launchBody({ appId: app }))
    expect(result.results).toHaveLength(20)
    expect(
      result.results.slice(0, 2).map((r) => [r.id, r.experiment_id, r.arm_lo, r.arm_hi, r.rollout_percent]),
    ).toEqual([
      [ids[1], experiment.id, 50, 100, 40],
      [ids[0], experiment.id, 0, 50, 40],
    ])
    expect(result.meta.rows_read).toBeLessThanOrEqual(23)
  })
})

describe('launch query cost with a current release and its label', () => {
  /** What the primary-key read of the current release adds, by its `rows_read`, over a launch that names none. */
  async function extraRows(app: string, currentUpdateId: string | null): Promise<number> {
    const base = await queryCandidates(env as never, launchBody({ appId: app }))
    const named = await queryCandidates(env as never, launchBody({ appId: app }, { currentUpdateId }))
    return named.meta.rows_read - base.meta.rows_read
  }

  it('adds the same few rows whether the current release is a candidate, older than the candidates or stopped', async () => {
    const app = freshApp()
    const ids: string[] = []
    for (let i = 0; i < 25; i++) ids.push((await publish({ appId: app })).id)
    const newest = ids[24] as string
    const oldest = ids[0] as string
    const stopped = ids[10] as string
    expect((await patchRelease(stopped, { enabled: false })).status).toBe(200)

    const unknown = await extraRows(app, uuidv4())
    const candidate = await extraRows(app, newest)
    const older = await extraRows(app, oldest)
    const disabled = await extraRows(app, stopped)
    // One unique-index entry and one row, at most: the same cost as before labels, whatever state the row is in.
    expect(candidate).toBeLessThanOrEqual(2)
    expect(older).toBeLessThanOrEqual(2)
    expect(disabled).toBeLessThanOrEqual(2)
    expect(older).toBe(candidate)
    expect(disabled).toBe(candidate)
    expect(unknown).toBeLessThanOrEqual(1)

    // The stopped release is read, labelled and still not offered.
    const result = await queryCandidates(env as never, launchBody({ appId: app }, { currentUpdateId: stopped }))
    expect(result.currentLabel).toBe(11)
    expect(result.results.map((r) => r.id)).not.toContain(stopped)
    expect(result.results).toHaveLength(20)
    expect(result.meta.rows_read).toBeLessThanOrEqual(25)
  })
})

describe('statement read cost', () => {
  it('reads one row by primary key, whether the app has a statement or not', async () => {
    const app = freshApp()
    expect((await readStatement(env, app)).meta.rows_read).toBeLessThanOrEqual(1)
    await env.DB.prepare(
      "INSERT INTO server_statements (app_id, seq, key_id, statement, signature, uploaded_at) VALUES (?, 1, 'k', 's', 'g', 'now')",
    )
      .bind(app)
      .run()
    for (let i = 0; i < 20; i++) {
      await env.DB.prepare(
        "INSERT INTO server_statements (app_id, seq, key_id, statement, signature, uploaded_at) VALUES (?, 1, 'k', 's', 'g', 'now')",
      )
        .bind(freshApp())
        .run()
    }
    const found = await readStatement(env, app)
    expect(found.row?.app_id).toBe(app)
    expect(found.meta.rows_read).toBe(1)
  })
})

describe('binary upsert cost', () => {
  // What a launch wrote before registration existed: the statement the upsert replaced.
  const OLD_SQL = `INSERT OR IGNORE INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq, signed_answers)
    SELECT ?, ?, ?, ?, ?, COALESCE(MAX(seq), 0), ? FROM releases`
  const at = '2026-12-01T00:00:00.000Z'

  const upsert = (app: string, version: string) =>
    env.DB.prepare(BINARY_UPSERT_SQL).bind(app, 'ios', FRAMEWORK, version, at, 0, 'nitro-ui', null).run()
  const before = (app: string, version: string) =>
    env.DB.prepare(OLD_SQL).bind(app, 'ios', FRAMEWORK, version, at, 0).run()

  it('reads the same rows for a launch of a registered and of a launched build, one more than the statement it replaced', async () => {
    const app = freshApp()
    for (let i = 0; i < 25; i++) await publish({ appId: app })
    // A launched build: the old statement ignores it, the upsert matches the conflict and its WHERE fails.
    const launched = await before(app, '1.0.0')
    const launchedNow = await upsert(app, '1.0.0')
    // The conflict check reads the existing row to test `WHERE launched = 0`, and the budget's `EXISTS` probe reads it
    // once more: two rows more than the old statement.
    expect(launchedNow.meta.rows_read).toBeLessThanOrEqual(launched.meta.rows_read + 2)
    expect(launchedNow.meta.rows_written).toBe(0)
    // A registered build's first launch reads the same rows as a launch of a launched build, and updates one row.
    expect((await register(registerBody(app))).status).toBe(201)
    const registered = await upsert(app, '2.0.0/7')
    expect(registered.meta.rows_read).toBe(launchedNow.meta.rows_read)
    expect(registered.meta.rows_written).toBeGreaterThan(0)
    expect((await binaryRow(app))?.launched).toBe(1)
  })

  it('writes no row for the second launch of a build', async () => {
    const app = freshApp()
    await publish({ appId: app })
    expect((await upsert(app, '3.0.0/1')).meta.rows_written).toBeGreaterThan(0)
    expect((await upsert(app, '3.0.0/1')).meta.rows_written).toBe(0)
    expect((await register(registerBody(app, { binaryVersion: '3.0.0/2' }))).status).toBe(201)
    expect((await upsert(app, '3.0.0/2')).meta.rows_written).toBeGreaterThan(0)
    expect((await upsert(app, '3.0.0/2')).meta.rows_written).toBe(0)
  })

  it("writes a reported bytecode version once in a build's life", async () => {
    const app = freshApp()
    await publish({ appId: app })
    const reporting = (version: string, bytecode: number | null) =>
      env.DB.prepare(BINARY_UPSERT_SQL).bind(app, 'ios', FRAMEWORK, version, at, 0, 'nitro-ui', bytecode).run()
    // A launch from an older SDK first, then the first one that reports: one fill, then nothing.
    expect((await reporting('4.0.0/1', null)).meta.rows_written).toBeGreaterThan(0)
    const fill = await reporting('4.0.0/1', 99)
    expect(fill.meta.rows_written).toBeGreaterThan(0)
    expect(fill.meta.rows_read).toBeLessThanOrEqual(4)
    expect((await reporting('4.0.0/1', 100)).meta.rows_written).toBe(0)
    expect((await reporting('4.0.0/1', null)).meta.rows_written).toBe(0)
  })
})

describe('budgeted upsert cost', () => {
  const at = '2026-12-01T00:00:00.000Z'
  const upsert = (app: string, version: string) =>
    env.DB.prepare(BINARY_UPSERT_SQL).bind(app, 'ios', FRAMEWORK, version, at, 0, 'nitro-ui', null).run()
  const count = (releaseId: string, event = 'active') =>
    env.DB.prepare(STATS_UPSERT_SQL).bind(releaseId, '2026-12-01', event, '', 1).run()

  it('reads a few rows for a new, an existing and a refused build, whatever the releases', async () => {
    const app = freshApp()
    for (let i = 0; i < 25; i++) await publish({ appId: app })
    // An existing build: the lookup of its row, the `EXISTS` probe and the conflict check.
    const created = await upsert(app, '8.0.0/1')
    expect(created.meta.rows_written).toBeGreaterThan(0)
    // A new build: those, and one `usage` row and one `settings` row for the budget.
    expect(created.meta.rows_read).toBeLessThanOrEqual(4)
    const existing = await upsert(app, '8.0.0/1')
    expect(existing.meta.rows_read).toBeLessThanOrEqual(4)
    expect(existing.meta.rows_written).toBe(0)
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('launch_new_binaries', '1')").run()
    try {
      const refused = await upsert(app, '8.0.0/2')
      expect(refused.meta.rows_read).toBeLessThanOrEqual(3)
      expect(refused.meta.rows_written).toBe(0)
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key = 'launch_new_binaries'").run()
    }
  })

  it('reads a few rows for an embedded count, new, existing, refused or for a real release', async () => {
    const app = freshApp()
    const embedded = `embedded:${app}:ios:production`
    const created = await count(embedded)
    expect(created.meta.rows_read).toBeLessThanOrEqual(3)
    // The row, its index entries and the `usage` row the trigger counts it in.
    expect(created.meta.rows_written).toBeGreaterThan(0)
    const existing = await count(embedded)
    expect(existing.meta.rows_read).toBeLessThanOrEqual(3)
    const real = await count(`real-${app}`)
    expect(real.meta.rows_read).toBeLessThanOrEqual(1)
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('launch_new_embedded_rows', '1')").run()
    try {
      const refused = await count(`embedded:${app}:ios:staging`)
      expect(refused.meta.rows_read).toBeLessThanOrEqual(3)
      expect(refused.meta.rows_written).toBe(0)
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key = 'launch_new_embedded_rows'").run()
    }
  })
})
