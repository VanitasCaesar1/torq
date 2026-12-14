// D1 reports `meta.rows_read`; the SQLite adapter reports 0, so the cost of the console home page's stats read is
// checked on Cloudflare only.
import { describe, expect, it } from 'vitest'
import { PROJECT_STATS_SQL } from '../../src/dash-reads'
import { daysAgo, freshApp } from '../helpers'
import { env } from '../target'

describe('what the projects stats read costs', () => {
  it('reads the window’s rows by primary key, not every row the table holds', async () => {
    const appId = freshApp()
    const id = crypto.randomUUID()
    await env.DB.prepare(
      `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature, bundle_sha256, bundle_size,
         rollout_percent, enabled, paused, message, created_at)
       VALUES (?, ?, 'ios', 'production', 'f', '{}', 'sig', ?, 1, 100, 1, 0, NULL, ?)`,
    )
      .bind(id, appId, 'a'.repeat(64), new Date().toISOString())
      .run()
    // 400 old rows for this release, and 400 for releases that are gone: a scan of the table reads all of them.
    const old = (releaseId: string, i: number) =>
      env.DB.prepare("INSERT INTO stats VALUES (?, ?, 'active', ?, 1)").bind(
        releaseId,
        daysAgo(30 + (i % 200)),
        `r${i}`,
      )
    await env.DB.batch([
      ...Array.from({ length: 400 }, (_, i) => old(id, i)),
      ...Array.from({ length: 400 }, (_, i) => old(crypto.randomUUID(), i)),
      env.DB.prepare("INSERT INTO stats VALUES (?, ?, 'active', '', 3)").bind(id, daysAgo(1)),
    ])
    const releases = (await env.DB.prepare('SELECT COUNT(*) AS n FROM releases').first<{ n: number }>())?.n as number
    const result = await env.DB.prepare(PROJECT_STATS_SQL).bind(daysAgo(13)).all<{ release_id: string }>()
    expect(result.results.filter((r) => r.release_id === id)).toHaveLength(1)
    // The id lists (twice, with the union's temporary index) and a few index entries per release.
    expect(result.meta.rows_read).toBeLessThanOrEqual(releases * 6 + 20)
  })
})
