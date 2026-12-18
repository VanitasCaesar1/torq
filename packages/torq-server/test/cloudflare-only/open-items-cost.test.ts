// D1 reports `meta.rows_read`; the SQLite adapter reports 0, so the cost of the reads that must not follow the open
// feedback reports is checked on Cloudflare only. The reads are the checks' items and notify statements, the Feedback
// page's lists, and the releases page's alert read (migration 0020).
import { beforeEach, describe, expect, it } from 'vitest'
import { notifyStatements } from '../../src/checks/alerts'
import { ITEMS_SQL, runChecks } from '../../src/checks/run'
import { CHANNEL_ALERTS_SQL } from '../../src/dash-reads'
import { clearChecks, counting } from '../checks-helpers'
import { env } from '../target'

beforeEach(clearChecks)

const OPEN_REPORTS = 2000
const RESOLVED_ALERTS = 500

const report = (i: number, notifiedAt: string | null) =>
  env.DB.prepare(
    `INSERT INTO items (app_id, number, kind, severity, state, title, first_at, last_at, last_notified_at, platform, channel)
     VALUES ('cost-app', ?, 'feedback', 'report', 'open', 't', '2026-01-01', '2026-01-01', ?, 'ios', 'production')`,
  ).bind(i, notifiedAt)

const alert = (i: number, state: string, notifiedAt: string | null) =>
  env.DB.prepare(
    `INSERT INTO items (app_id, number, kind, severity, fingerprint, state, title, first_at, last_at, last_notified_at, platform, channel, release_id)
     VALUES ('cost-app', ?, 'failure_rate', 'alert', ?, ?, 't', '2026-12-17', '2026-12-17', ?, 'ios', 'production', ?)`,
  ).bind(i, `failure_rate:r${i}`, state, notifiedAt, `r${i}`)

async function seedReports(notifiedAt: string | null): Promise<void> {
  for (let start = 0; start < OPEN_REPORTS; start += 500)
    await env.DB.batch(Array.from({ length: 500 }, (_, i) => report(start + i, notifiedAt)))
}

async function targets(): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO alert_targets (id, kind, name, url, severities, created_by) VALUES
       ('t1', 'slack', 's', 'https://hooks.example/x', 'alert,report', 'u'), ('t2', 'webhook', 'w', 'https://hooks.example/y', 'alert', 'u')`,
  ).run()
}

const plan = async (sql: string, ...binds: unknown[]) =>
  (
    await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...binds)
      .all<{ detail: string }>()
  ).results
    .map((row) => row.detail)
    .join(' | ')

describe('what the checks cost when many feedback reports are open', () => {
  it('reads the check items and not the reports, in the items read and in both notify statements', async () => {
    await seedReports('2026-01-01T00:00:00.000Z')
    await env.DB.batch(Array.from({ length: 3 }, (_, i) => alert(OPEN_REPORTS + i, 'open', '2026-12-17T12:00:00.000Z')))
    await targets()

    const items = await env.DB.prepare(ITEMS_SQL).bind('[]').all()
    expect(items.results).toHaveLength(3)
    expect(items.meta.rows_read).toBeLessThanOrEqual(20)

    // Nothing needs a message: the three alerts were sent 12 hours ago and every report has been sent.
    const [outbox, marked] = await env.DB.batch(notifyStatements(env.DB, new Date('2026-12-18T00:00:00.000Z')))
    expect(outbox!.meta.changes).toBe(0)
    expect(marked!.meta.changes).toBe(0)
    expect(outbox!.meta.rows_read).toBeLessThanOrEqual(20)
    expect(marked!.meta.rows_read).toBeLessThanOrEqual(20)
  })

  it('still reads only what needs a message when some do', async () => {
    await seedReports('2026-01-01T00:00:00.000Z')
    await env.DB.batch([
      alert(OPEN_REPORTS, 'open', null),
      alert(OPEN_REPORTS + 1, 'open', '2026-12-16T00:00:00.000Z'),
      alert(OPEN_REPORTS + 2, 'open', '2026-12-17T12:00:00.000Z'),
      report(OPEN_REPORTS + 3, null),
    ])
    await targets()
    const [outbox, marked] = await env.DB.batch(notifyStatements(env.DB, new Date('2026-12-18T00:00:00.000Z')))
    // Two alerts and a report for the first target, the two alerts for the second.
    expect(outbox!.meta.changes).toBe(5)
    expect(marked!.meta.changes).toBe(3)
    expect(outbox!.meta.rows_read).toBeLessThanOrEqual(40)
    expect(marked!.meta.rows_read).toBeLessThanOrEqual(40)
  })

  it('adds a few rows to a whole check run for 2,000 open reports, not thousands', async () => {
    const run = async () => {
      const meter = counting(env.DB)
      const result = await runChecks({ ...env, DB: meter.db } as never, new Date(), {
        fetch: async () => new Response('ok'),
      })
      expect(result.ran).toBe(true)
      return meter.rows().read
    }
    await targets()
    await runChecks(env as never, new Date(Date.now() - 15 * 60_000), { fetch: async () => new Response('ok') })
    const none = await run()
    await seedReports('2026-01-01T00:00:00.000Z')
    expect(await run()).toBeLessThanOrEqual(none + 20)
  })

  it('plans the items read and the notify statements on the new indexes', async () => {
    expect(await plan(ITEMS_SQL, '[]')).toMatch(/INDEX items_state_kind \(state=\? AND kind<\?\)/)
    expect(await plan(ITEMS_SQL, '[]')).toMatch(/INDEX items_state_kind \(state=\? AND kind>\?\)/)
    expect(await plan(ITEMS_SQL, '[]')).toMatch(/INDEX items_state_kind \(state=\? AND kind>\? AND kind<\?\)/)
    expect(await plan(ITEMS_SQL, '[]')).toMatch(/SEARCH i USING INDEX sqlite_autoindex_items_\d \(fingerprint=\?\)/)
    const notify = notifyStatements(env.DB, new Date())
    expect(notify).toHaveLength(2)
    const sql = await plan(
      "SELECT id FROM items WHERE state = 'open' AND severity = 'alert' AND last_notified_at <= ?",
      'x',
    )
    expect(sql).toMatch(/INDEX items_notify \(state=\? AND severity=\? AND last_notified_at<\?\)/)
  })
})

describe('what the console reads cost when many reports are open', () => {
  it('reads one page of the Feedback list, not every open report', async () => {
    await seedReports(null)
    // The two statements `listItems` batches for `?kind=feedback&state=open`: the page, and the tags of the same page.
    const filter = 'WHERE i.state = ? AND i.kind = ?'
    const page = await env.DB.prepare(`SELECT i.id FROM items i ${filter} ORDER BY i.id DESC LIMIT ?`)
      .bind('open', 'feedback', 100)
      .all()
    expect(page.results).toHaveLength(100)
    expect(page.meta.rows_read).toBeLessThanOrEqual(110)
    const tags = await env.DB.prepare(
      `SELECT t.item_id, t.tag FROM item_tags t
       WHERE t.item_id IN (SELECT i.id FROM items i ${filter} ORDER BY i.id DESC LIMIT ?) ORDER BY t.tag`,
    )
      .bind('open', 'feedback', 100)
      .all()
    expect(tags.meta.rows_read).toBeLessThanOrEqual(210)
    expect(
      await plan(`SELECT i.id FROM items i ${filter} ORDER BY i.id DESC LIMIT ?`, 'open', 'feedback', 100),
    ).toMatch(/INDEX items_state_kind \(state=\? AND kind=\?\)(?!.*TEMP B-TREE)/)
  })

  it("reads a channel's open alerts, not every item its app ever had", async () => {
    await seedReports(null)
    await env.DB.batch([
      ...Array.from({ length: RESOLVED_ALERTS }, (_, i) => alert(OPEN_REPORTS + i, 'resolved', null)),
      ...Array.from({ length: 3 }, (_, i) => alert(OPEN_REPORTS + RESOLVED_ALERTS + i, 'open', null)),
    ])
    const alerts = await env.DB.prepare(CHANNEL_ALERTS_SQL).bind('cost-app', 'ios', 'production').all()
    expect(alerts.results.map((row) => row.number)).toEqual([2502, 2501, 2500])
    expect(alerts.meta.rows_read).toBeLessThanOrEqual(20)
    expect(await plan(CHANNEL_ALERTS_SQL, 'cost-app', 'ios', 'production')).toMatch(
      /INDEX items_(state_severity|notify) \(state=\? AND severity=\?\)(?!.*autoindex)/,
    )
  })
})
