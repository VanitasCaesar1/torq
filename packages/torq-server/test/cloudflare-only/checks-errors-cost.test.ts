// D1 reports `meta.rows_read`; the SQLite adapter reports 0, so the cost bound of error-reports.md "Cost" (the
// `new_error_group` check) is checked on Cloudflare only.
import { beforeEach, describe, expect, it } from 'vitest'
import { GROUPS_SQL } from '../../src/checks/run'
import { clearChecks } from '../checks-helpers'
import { daysAgo } from '../helpers'
import { env } from '../target'

beforeEach(clearChecks)

const insert = (release: string, count: number, firstDay: string) =>
  Array.from({ length: count }, (_, i) =>
    env.DB.prepare('INSERT INTO error_groups VALUES (?, ?, ?, ?, 5, 0, 0, ?, ?)').bind(
      release,
      `${1000 + i}`,
      1000 + i,
      `${1000 + i}`,
      firstDay,
      firstDay,
    ),
  )

describe('what the new_error_group read costs', () => {
  it('reads at most 100 rows and a few of the index per release, about 2,000 for 20, and none of another release', async () => {
    const releases = Array.from({ length: 20 }, () => crypto.randomUUID())
    const other = crypto.randomUUID()
    await env.DB.batch([...releases.flatMap((id) => insert(id, 100, daysAgo(0))), ...insert(other, 100, daysAgo(0))])
    const result = await env.DB.prepare(GROUPS_SQL).bind(JSON.stringify(releases), daysAgo(1)).all()
    expect(result.results).toHaveLength(2000)
    expect(result.meta.rows_read).toBeLessThanOrEqual(releases.length * 103)
  })

  it('reads a release’s rows by its primary key, so older groups cost a read each but never a scan of the table', async () => {
    const id = crypto.randomUUID()
    await env.DB.batch([...insert(id, 100, daysAgo(5)), ...insert(crypto.randomUUID(), 100, daysAgo(0))])
    const result = await env.DB.prepare(GROUPS_SQL)
      .bind(JSON.stringify([id]), daysAgo(1))
      .all()
    expect(result.results).toEqual([])
    expect(result.meta.rows_read).toBeLessThanOrEqual(103)
  })
})
