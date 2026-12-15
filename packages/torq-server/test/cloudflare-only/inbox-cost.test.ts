// D1 reports `meta.rows_read`; the SQLite adapter reports 0, so the cost bound of the inbox's per-severity lists is
// checked on Cloudflare only.
import { beforeEach, describe, expect, it } from 'vitest'
import { clearChecks } from '../checks-helpers'
import { env } from '../target'

beforeEach(clearChecks)

// The two statements `listItems` batches for `?state=open&severity=...`: the page, and the tags of the same page.
const PAGE = 'SELECT i.id FROM items i WHERE i.state = ? AND i.severity = ? ORDER BY i.id DESC LIMIT ?'
const TAGS = `SELECT t.item_id, t.tag FROM item_tags t
  WHERE t.item_id IN (SELECT i.id FROM items i WHERE i.state = ? AND i.severity = ? ORDER BY i.id DESC LIMIT ?)`

describe('what an inbox list costs when many reports are open', () => {
  it('reads about 100 rows for the alerts, not every open row', async () => {
    const insert = (i: number, severity: string) =>
      env.DB.prepare(
        `INSERT INTO items (app_id, number, kind, severity, state, title, first_at, last_at)
         VALUES ('cost-app', ?, 'feedback', ?, 'open', 't', '2026-01-01', '2026-01-01')`,
      ).bind(i, severity)
    await env.DB.batch([
      ...Array.from({ length: 1000 }, (_, i) => insert(i, 'report')),
      ...Array.from({ length: 3 }, (_, i) => insert(1000 + i, 'alert')),
    ])
    const page = await env.DB.prepare(PAGE).bind('open', 'alert', 100).all()
    expect(page.results).toHaveLength(3)
    expect(page.meta.rows_read).toBeLessThanOrEqual(10)
    const tags = await env.DB.prepare(TAGS).bind('open', 'alert', 100).all()
    expect(tags.meta.rows_read).toBeLessThanOrEqual(10)

    const reports = await env.DB.prepare(PAGE).bind('open', 'report', 100).all()
    expect(reports.results).toHaveLength(100)
    expect(reports.meta.rows_read).toBeLessThanOrEqual(110)
  })
})
