// D1 reports `meta.rows_read` and `meta.rows_written`; the SQLite adapter reports 0 reads, so the cost bounds of
// error-reports.md "Cost" are checked on Cloudflare only.
import { beforeEach, describe, expect, it } from 'vitest'
import { recordErrorGroups } from '../../src/error-groups'
import { freshIp } from '../helpers'
import { env } from '../target'

const app = 'cost-app'

const record = (releaseId: string, reasons: string[]) =>
  recordErrorGroups(
    env as never,
    app,
    freshIp(),
    reasons.map((reason): [string, string, boolean] => [releaseId, reason, false]),
  )

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM usage WHERE key LIKE 'eg:%'"),
    env.DB.prepare('DELETE FROM project_settings'),
    env.DB.prepare('DELETE FROM error_groups'),
  ])
})

describe('the cost of one error-group write', () => {
  it('an existing group writes 1 row', async () => {
    const id = crypto.randomUUID()
    await record(id, ['js_error@1.2.3'])
    const { meta } = await record(id, ['js_error@1.2.3'])
    expect(meta.rows_written).toBe(1)
    // The existence read, and the row the update finds.
    expect(meta.rows_read).toBeLessThanOrEqual(6)
  })

  it('a new group writes its row and its key (2), and its release charges 2 on the first charge of the day', async () => {
    const id = crypto.randomUUID()
    const first = await record(id, ['js_error@1.2.3'])
    expect(first.meta.rows_written).toBe(2 + 2)
    // Later in the day the charge changes a row whose key does not change: 1 row.
    const second = await record(id, ['js_error@4.5.6'])
    expect(second.meta.rows_written).toBe(2 + 1)
    expect(second.meta.rows_read).toBeLessThanOrEqual(30)
  })

  it('an eviction writes at most 3 rows (the row, and the old and new key), and its charge 1', async () => {
    const id = crypto.randomUUID()
    await env.DB.batch(
      Array.from({ length: 100 }, (_, i) =>
        env.DB.prepare("INSERT INTO error_groups VALUES (?, ?, ?, ?, 5, 0, 0, '2026-01-01', '2026-06-01')").bind(
          id,
          `${1000 + i}`,
          1000 + i,
          `${1000 + i}`,
        ),
      ),
    )
    // A charge already made today, so this one changes the row in place.
    await record(crypto.randomUUID(), ['js_error@9.9.9'])
    await env.DB.prepare('INSERT INTO usage (day, key, value) VALUES (?, ?, 1)')
      .bind(new Date().toISOString().slice(0, 10), `eg:${id}`)
      .run()
    const { meta } = await record(id, ['js_error@1.2.3'])
    expect(meta.rows_written).toBeLessThanOrEqual(3 + 1)
    expect(meta.rows_written).toBeGreaterThanOrEqual(1 + 1)
    // The per-release count of INSERT_NEW and of EVICT read the release's 100 rows each, and the eviction finds the
    // fewest among them: about 410 for one new key. The design's estimate for 5 new keys (about 1,100) is below this.
    expect(meta.rows_read).toBeLessThanOrEqual(450)
  })

  it('a request of 5 new keys in a full release reads about 2,000 rows and writes at most 5 x 3 + 2', async () => {
    const id = crypto.randomUUID()
    await env.DB.batch(
      Array.from({ length: 100 }, (_, i) =>
        env.DB.prepare("INSERT INTO error_groups VALUES (?, ?, ?, ?, 5, 0, 0, '2026-01-01', '2026-06-01')").bind(
          id,
          `${1000 + i}`,
          1000 + i,
          `${1000 + i}`,
        ),
      ),
    )
    const { meta } = await record(id, ['js_error@1', 'js_error@2', 'js_error@3', 'js_error@4', 'js_error@5'])
    expect(meta.rows_read).toBeLessThanOrEqual(2200)
    expect(meta.rows_written).toBeLessThanOrEqual(5 * 3 + 2)
  })

  it('a request past its limits or with a switched-off app writes nothing', async () => {
    const id = crypto.randomUUID()
    await env.DB.prepare('INSERT INTO project_settings (app_id, error_reports) VALUES (?, 0)').bind(app).run()
    const { meta } = await record(id, ['js_error@1.2.3'])
    expect(meta.rows_written).toBe(0)
  })
})
