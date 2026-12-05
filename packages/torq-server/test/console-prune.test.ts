import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { PRUNE_LIMIT, pruneFeedback } from '../src/checks/prune'
import { DAY, clearChecks, counting, run } from './checks-helpers'
import { clearFeedback, count, png, screenshotKeys, setSetting } from './feedback-helpers'
import { freshApp } from './helpers'
import { outbox, sunk, target } from './notify-helpers'

beforeEach(async () => {
  await clearChecks()
  await clearFeedback()
  await sunk()
})

const NOW = new Date('2026-12-05T12:00:00.000Z')
const daysBefore = (days: number, from = NOW) => new Date(from.getTime() - days * DAY)

interface Seed {
  appId?: string
  /** How old the report is. */
  days: number
  screenshot?: boolean
  tags?: string[]
}

/** A report written directly, with its thread, an optional screenshot (the row and the object) and tags. */
async function seed(options: Seed): Promise<{ appId: string; number: number; itemId: number; key: string | null }> {
  const appId = options.appId ?? freshApp()
  const at = daysBefore(options.days).toISOString()
  const number =
    ((
      await env.DB.prepare('SELECT MAX(number) AS n FROM items WHERE app_id = ?')
        .bind(appId)
        .first<{ n: number | null }>()
    )?.n ?? 0) + 1
  const key = options.screenshot ? `feedback/${crypto.randomUUID()}` : null
  if (key) await env.BUNDLES.put(key, png(), { httpMetadata: { contentType: 'image/png' } })
  const item = await env.DB.prepare(
    `INSERT INTO items (app_id, number, kind, severity, title, first_at, last_at) VALUES (?, ?, 'feedback', 'report', 't', ?, ?)`,
  )
    .bind(appId, number, at, at)
    .run()
  const itemId = item.meta.last_row_id
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO feedback (item_id, install_id, reply_token_hash, platform, channel, binary_version, message, screenshot_key, screenshot_bytes, created_at)
       VALUES (?, ?, ?, 'ios', 'production', '1.0.0', 'm', ?, ?, ?)`,
    ).bind(itemId, crypto.randomUUID(), crypto.randomUUID(), key, key ? 64 : 0, at),
    env.DB.prepare(
      "INSERT INTO feedback_messages (item_id, author, body, created_at) VALUES (?, 'app-user', 'm', ?)",
    ).bind(itemId, at),
    env.DB.prepare(
      "INSERT INTO feedback_messages (item_id, author, body, created_at) VALUES (?, 'user:x', 'r', ?)",
    ).bind(itemId, at),
    ...(options.tags ?? []).map((tag) =>
      env.DB.prepare('INSERT INTO item_tags (item_id, tag) VALUES (?, ?)').bind(itemId, tag),
    ),
  ])
  return { appId, number, itemId, key }
}

const reports = () => count('SELECT COUNT(*) AS n FROM feedback')
const day = (when: Date) => when.toISOString().slice(0, 10)

describe('the prune step', () => {
  it('deletes reports older than the retention period (180 days by default) with everything that belongs to them', async () => {
    const old = await seed({ days: 181, screenshot: true, tags: ['billing', 'crash'] })
    const fresh = await seed({ days: 179, screenshot: true })
    const edge = await seed({ days: 10 })
    expect(await pruneFeedback(env, NOW)).toBe(1)
    expect(await count('SELECT COUNT(*) AS n FROM items WHERE id = ?', old.itemId)).toBe(0)
    expect(await count('SELECT COUNT(*) AS n FROM feedback WHERE item_id = ?', old.itemId)).toBe(0)
    expect(await count('SELECT COUNT(*) AS n FROM feedback_messages WHERE item_id = ?', old.itemId)).toBe(0)
    expect(await count('SELECT COUNT(*) AS n FROM item_tags WHERE item_id = ?', old.itemId)).toBe(0)
    expect(await env.BUNDLES.head(old.key as string)).toBeNull()
    // The newer ones keep everything.
    for (const kept of [fresh, edge]) {
      expect(await count('SELECT COUNT(*) AS n FROM items WHERE id = ?', kept.itemId)).toBe(1)
      expect(await count('SELECT COUNT(*) AS n FROM feedback_messages WHERE item_id = ?', kept.itemId)).toBe(2)
    }
    expect(await env.BUNDLES.head(fresh.key as string)).not.toBeNull()
    expect(await reports()).toBe(2)
  })

  it('follows the retention setting', async () => {
    await setSetting('retention_days', '30')
    const old = await seed({ days: 31, screenshot: true })
    const fresh = await seed({ days: 29 })
    expect(await pruneFeedback(env, NOW)).toBe(1)
    expect(await count('SELECT COUNT(*) AS n FROM items WHERE id = ?', old.itemId)).toBe(0)
    expect(await count('SELECT COUNT(*) AS n FROM items WHERE id = ?', fresh.itemId)).toBe(1)
    expect(await screenshotKeys()).toEqual([])
  })

  it('falls back to 180 days when the setting is not a whole number of days', async () => {
    await setSetting('retention_days', 'soon')
    const old = await seed({ days: 181 })
    const fresh = await seed({ days: 100 })
    await pruneFeedback(env, NOW)
    expect(await count('SELECT COUNT(*) AS n FROM items WHERE id = ?', old.itemId)).toBe(0)
    expect(await count('SELECT COUNT(*) AS n FROM items WHERE id = ?', fresh.itemId)).toBe(1)
  })

  it('runs once a UTC day and records the day', async () => {
    await seed({ days: 200 })
    expect(await pruneFeedback(env, NOW)).toBe(1)
    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_prune_day'").first('value')).toBe(
      day(NOW),
    )

    // Another expired report, the same day: left for tomorrow, and the step only reads one setting.
    const later = await seed({ days: 200 })
    const meter = counting(env.DB)
    expect(await pruneFeedback({ DB: meter.db, BUNDLES: env.BUNDLES }, new Date(NOW.getTime() + 3 * 3_600_000))).toBe(0)
    expect(meter.queries()).toBe(1)
    expect(await count('SELECT COUNT(*) AS n FROM items WHERE id = ?', later.itemId)).toBe(1)

    const tomorrow = new Date(NOW.getTime() + DAY)
    expect(await pruneFeedback(env, tomorrow)).toBe(1)
    expect(await count('SELECT COUNT(*) AS n FROM items WHERE id = ?', later.itemId)).toBe(0)
    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_prune_day'").first('value')).toBe(
      day(tomorrow),
    )
  })

  it('records the day even when nothing had expired', async () => {
    await seed({ days: 5 })
    expect(await pruneFeedback(env, NOW)).toBe(0)
    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_prune_day'").first('value')).toBe(
      day(NOW),
    )
    expect(await reports()).toBe(1)
  })

  it('deletes at most 200 reports a step, and the next run carries on until the day is done', async () => {
    const app = freshApp()
    const at = daysBefore(300).toISOString()
    const statements = Array.from({ length: PRUNE_LIMIT + 50 }, (_, i) => [
      env.DB.prepare(
        `INSERT INTO items (app_id, number, kind, severity, title, first_at, last_at) VALUES (?, ?, 'feedback', 'report', 't', ?, ?)`,
      ).bind(app, i + 1, at, at),
      env.DB.prepare(
        `INSERT INTO feedback (item_id, install_id, reply_token_hash, platform, channel, binary_version, message, created_at)
         VALUES (last_insert_rowid(), 'i', ?, 'ios', 'production', '1.0.0', 'm', ?)`,
      ).bind(`old-${app}-${i}`, at),
    ])
    await env.DB.batch(statements.flat())
    expect(await pruneFeedback(env, NOW)).toBe(PRUNE_LIMIT)
    expect(await reports()).toBe(50)
    // The backlog is not done, so the day is not recorded and the next run (15 minutes on) takes the rest.
    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_prune_day'").first()).toBeNull()
    expect(await pruneFeedback(env, new Date(NOW.getTime() + 900_000))).toBe(50)
    expect(await reports()).toBe(0)
    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_prune_day'").first('value')).toBe(
      day(NOW),
    )
    expect(await pruneFeedback(env, new Date(NOW.getTime() + 1_800_000))).toBe(0)
  })

  it('costs at most 3 queries and one R2 call, and one query once the day is done', async () => {
    for (let i = 0; i < 5; i += 1) await seed({ days: 400, screenshot: true })
    const meter = counting(env.DB)
    const calls: string[][] = []
    const bucket = {
      delete: async (keys: string | string[]) => {
        calls.push(Array.isArray(keys) ? keys : [keys])
        return env.BUNDLES.delete(keys)
      },
    } as unknown as R2Bucket
    expect(await pruneFeedback({ DB: meter.db, BUNDLES: bucket }, NOW)).toBe(5)
    expect(meter.queries()).toBeLessThanOrEqual(3)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toHaveLength(5)
    expect(await screenshotKeys()).toEqual([])
  })

  it('makes no R2 call when no expired report has a screenshot', async () => {
    await seed({ days: 400 })
    let calls = 0
    const bucket = {
      delete: async () => {
        calls += 1
      },
    } as unknown as R2Bucket
    expect(await pruneFeedback({ DB: env.DB, BUNDLES: bucket }, NOW)).toBe(1)
    expect(calls).toBe(0)
  })

  it('keeps the rows when the screenshots can’t be deleted, so the next run tries again', async () => {
    const old = await seed({ days: 400, screenshot: true })
    const broken = {
      delete: async () => {
        throw new Error('r2 is down')
      },
    } as unknown as R2Bucket
    await expect(pruneFeedback({ DB: env.DB, BUNDLES: broken }, NOW)).rejects.toThrow('r2 is down')
    expect(await count('SELECT COUNT(*) AS n FROM feedback WHERE item_id = ?', old.itemId)).toBe(1)
    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_prune_day'").first()).toBeNull()
    expect(await pruneFeedback(env, NOW)).toBe(1)
    expect(await env.BUNDLES.head(old.key as string)).toBeNull()
  })

  it('leaves check items alone, whatever their age', async () => {
    const app = freshApp()
    await env.DB.prepare(
      `INSERT INTO items (app_id, number, kind, severity, fingerprint, title, first_at, last_at)
       VALUES (?, 1, 'failure_rate', 'alert', ?, 'old alert', ?, ?)`,
    )
      .bind(app, `failure_rate:${app}`, daysBefore(900).toISOString(), daysBefore(900).toISOString())
      .run()
    await seed({ days: 900 })
    await pruneFeedback(env, NOW)
    expect(await count('SELECT COUNT(*) AS n FROM items WHERE app_id = ?', app)).toBe(1)
  })

  it('drops the daily counters older than two days and keeps the recent ones', async () => {
    await env.DB.batch(
      [0, 1, 2, 3, 10].map((ago) =>
        env.DB.prepare("INSERT INTO usage (day, key, value) VALUES (?, 'reports', 1)").bind(day(daysBefore(ago))),
      ),
    )
    await pruneFeedback(env, NOW)
    const { results } = await env.DB.prepare('SELECT day FROM usage ORDER BY day').all<{ day: string }>()
    expect(results.map((r) => r.day)).toEqual([day(daysBefore(2)), day(daysBefore(1)), day(daysBefore(0))])
  })
})

describe('the prune step inside a run', () => {
  it('runs with the checks, once a day', async () => {
    const old = await seed({ days: 200, screenshot: true })
    const result = await run(NOW)
    expect(result.ok).toBe(true)
    expect(result.error).toBeNull()
    expect(await count('SELECT COUNT(*) AS n FROM items WHERE id = ?', old.itemId)).toBe(0)
    expect(await screenshotKeys()).toEqual([])

    const again = await seed({ days: 200 })
    await run(new Date(NOW.getTime() + 15 * 60_000))
    expect(await count('SELECT COUNT(*) AS n FROM items WHERE id = ?', again.itemId)).toBe(1)
    await run(new Date(NOW.getTime() + DAY))
    expect(await count('SELECT COUNT(*) AS n FROM items WHERE id = ?', again.itemId)).toBe(0)
  })

  it('does not run in a dry run', async () => {
    const old = await seed({ days: 200 })
    const { runChecks } = await import('../src/checks/run')
    const result = await runChecks({ DB: env.DB, BUNDLES: env.BUNDLES, DEVICE: env.DEVICE }, NOW, { dryRun: true })
    expect(result.ran).toBe(true)
    expect(await count('SELECT COUNT(*) AS n FROM items WHERE id = ?', old.itemId)).toBe(1)
  })

  it('notes a failed prune in the run, and the checks still count as done', async () => {
    await seed({ days: 200, screenshot: true })
    const broken = {
      delete: async () => {
        throw new Error('r2 is down')
      },
    } as unknown as R2Bucket
    const result = await run(NOW, {}, { BUNDLES: broken })
    expect(result.ok).toBe(true)
    expect(result.error).toBe('prune: r2 is down')
    expect(await env.DB.prepare('SELECT ok, error FROM check_runs ORDER BY id DESC LIMIT 1').first()).toEqual({
      ok: 1,
      error: 'prune: r2 is down',
    })
    // The lease is given back, so the next run is not held up.
    expect(await count('SELECT COUNT(*) AS n FROM lease')).toBe(0)
  })

  it('closes the outbox rows of the reports it deleted', async () => {
    const slack = await target({ kind: 'slack', severities: 'report' })
    const old = await seed({ days: 200 })
    // A retry that is not due yet, for an item the prune is about to delete.
    await env.DB.prepare('INSERT INTO outbox (item_id, target_id, next_at) VALUES (?, ?, ?)')
      .bind(old.itemId, slack, new Date(NOW.getTime() + 2 * 3_600_000).toISOString())
      .run()
    await run(NOW)
    // The run's closing batch runs after the prune, so the row that can never be sent is closed at once.
    expect(await outbox(slack)).toMatchObject([{ error: 'item_gone' }])
    expect(await outbox(slack)).toMatchObject([{ sent_at: expect.any(String) }])
    expect(await sunk()).toEqual([])
  })
})
