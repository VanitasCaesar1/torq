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
    const result = await env.DB.prepare(PROJECT_STATS_SQL).bind(daysAgo(13), daysAgo(1)).all<{ release_id: string }>()
    expect(result.results.filter((r) => r.release_id === id)).toHaveLength(1)
    // The id lists (twice, with the union's temporary index) and a few index entries per release.
    expect(result.meta.rows_read).toBeLessThanOrEqual(releases * 6 + 20)
  })

  it('does not grow with the rows a stopped or superseded release keeps getting', async () => {
    const appId = freshApp()
    const insert = (id: string, enabled: number, percent: number) =>
      env.DB.prepare(
        `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature, bundle_sha256,
           bundle_size, rollout_percent, enabled, paused, message, created_at)
         VALUES (?, ?, 'ios', 'production', 'f', '{}', 'sig', ?, 1, ?, ?, 0, NULL, ?)`,
      ).bind(id, appId, 'a'.repeat(64), percent, enabled, new Date().toISOString())
    const old = Array.from({ length: 50 }, () => crypto.randomUUID())
    const live = crypto.randomUUID()
    await env.DB.batch([...old.map((id, i) => insert(id, i % 2, 100)), insert(live, 1, 100)])
    // Every old release has rows on each of the 14 days, in three events, as a release some device still runs does.
    const row = (id: string, day: string, event: string) =>
      env.DB.prepare("INSERT INTO stats VALUES (?, ?, ?, '', 2)").bind(id, day, event)
    const rows = old.flatMap((id) =>
      Array.from({ length: 14 }, (_, d) =>
        ['active', 'downloaded', 'applied'].map((e) => row(id, daysAgo(d), e)),
      ).flat(),
    )
    for (let i = 0; i < rows.length; i += 90) await env.DB.batch(rows.slice(i, i + 90))
    await env.DB.batch([row(live, daysAgo(1), 'active'), row(live, daysAgo(2), 'downloaded')])
    const releases = (await env.DB.prepare('SELECT COUNT(*) AS n FROM releases').first<{ n: number }>())?.n as number
    const result = await env.DB.prepare(PROJECT_STATS_SQL).bind(daysAgo(13), daysAgo(1)).all<{ release_id: string }>()
    const mine = result.results.filter((r) => r.release_id === live || old.includes(r.release_id))
    // The live release's two rows, and one `active` row on the latest day for each old release: not the 2,100 held.
    // (Reading every release's window rows, as the page once did, read 2,369 rows here; this reads about 520.)
    expect(mine).toHaveLength(2 + old.length)
    expect(result.meta.rows_read).toBeLessThanOrEqual(releases * 10 + old.length + 40)
  })
})
