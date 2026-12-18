import { env } from './target'
import { describe, expect, it } from 'vitest'
import { seedChecks } from './checks-seed'
import { STATS_SQL } from '../src/checks/run'
import { counting, itemsOf, markPruned, run } from './checks-helpers'
import { daysAgo } from './helpers'

/**
 * The cost of one run over 100 enabled releases with 14 days of stats each (`scripts/seed-checks.ts` writes the same
 * rows as SQL for a real deployment). It measures what the local test database can: queries, the rows D1 says it read and
 * wrote, and the wall time in this runtime. The CPU a deployed Worker spends is not measurable here.
 */
describe('a run over the seed', () => {
  it('opens items for the failing releases, stays within 13 queries, and reads about twice the raw stats rows', async () => {
    const data = seedChecks()
    expect(data.releases).toHaveLength(100)
    await env.DB.batch(
      data.releases.map((r) =>
        env.DB.prepare(
          `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature, bundle_sha256, bundle_size,
             rollout_percent, enabled, paused, message, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, '{}', 'seed', ?, 1, ?, 1, 0, NULL, ?, ?)`,
        ).bind(
          r.id,
          r.appId,
          r.platform,
          r.channel,
          r.frameworkId,
          'a'.repeat(64),
          r.rolloutPercent,
          r.createdAt,
          r.updatedAt,
        ),
      ),
    )
    for (let i = 0; i < data.stats.length; i += 400) {
      await env.DB.batch(
        data.stats
          .slice(i, i + 400)
          .map((s) =>
            env.DB.prepare('INSERT INTO stats (release_id, day, event, reason, count) VALUES (?, ?, ?, ?, ?)').bind(
              s.releaseId,
              s.day,
              s.event,
              s.reason,
              s.count,
            ),
          ),
      )
    }

    const measure = async (label: string, at: Date) => {
      await markPruned(at)
      const meter = counting(env.DB)
      const start = performance.now()
      const result = await run(at, {}, { DB: meter.db })
      const ms = performance.now() - start
      const rows = meter.rows()
      console.info(
        `[checks seed] ${label}: ${ms.toFixed(1)} ms, ${meter.queries()} queries, ${rows.read} rows read, ${rows.written} rows written, opened ${result.opened}, resolved ${result.resolved}, skipped ${result.skipped}`,
      )
      return { result, queries: meter.queries(), rows }
    }

    const first = await measure('first run (opens every item)', new Date())
    const steady = await measure('second run (refreshes them)', new Date(Date.now() + 15 * 60_000))

    expect(first.result.ok).toBe(true)
    expect(first.result.opened).toBeGreaterThan(20)
    const opened = (
      await Promise.all(['seed-app-0', 'seed-app-1', 'seed-app-2', 'seed-app-3', 'seed-app-4'].map(itemsOf))
    ).flat()
    expect(opened).toHaveLength(first.result.opened)
    expect(new Set(opened.map((i) => i.kind))).toEqual(
      new Set(['failure_rate', 'regression', 'no_healthy_launches', 'rollout_waiting']),
    )
    expect(steady.result.opened).toBe(0)
    // The day's first run also prunes feedback (3 more queries, 15 in all, as the design counts, the ramp read included); once
    // that is done, the runs after it read one setting and stay within 13 (the new_error_group read is the 13th).
    expect(first.queries).toBeLessThanOrEqual(15)
    expect(steady.queries).toBeLessThanOrEqual(13)
    // The grouped read returns about 5 rows per release, but D1 counts the raw rows it scans to group them: each stats row
    // is read from the primary-key index and from the table, so a run reads about twice the raw rows.
    const grouped = await env.DB.prepare(STATS_SQL).bind(100, daysAgo(13), daysAgo(0), 3000).all()
    expect(grouped.results.length).toBeLessThan(800)
    expect(steady.rows.read).toBeLessThan(2.5 * data.stats.length)
  })
})
