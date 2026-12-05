// The prune step of a run (dashboard.md, "Background checks" and "Personal data"): feedback older than the retention
// period is deleted, once a UTC day. It reads at most 3 times and writes once, and makes one R2 call, so it fits in what
// is left of a run's budget on the free plan.

/** The reports one step deletes. A longer backlog takes the next runs, 15 minutes apart. */
export const PRUNE_LIMIT = 200
const DEFAULT_RETENTION_DAYS = 180
/** Counters older than this many days are of no use to the daily caps. */
const USAGE_KEPT_DAYS = 2

export interface PruneEnv {
  DB: D1Database
  BUNDLES: R2Bucket
}

/**
 * Deletes up to 200 reports older than `settings.retention_days` (180 by default), with their messages, tags, items and
 * screenshots, and, once the backlog is empty, records the day in `settings.last_prune_day` and drops old `usage` rows.
 * A day already pruned does nothing beyond the one read. Returns how many reports it deleted.
 *
 * The screenshots go first, in one bulk delete: if it fails, the rows stay and the next run tries again, whereas rows
 * deleted first would leave objects that nothing points to.
 */
export async function pruneFeedback(env: PruneEnv, now: Date): Promise<number> {
  const db = env.DB
  const today = now.toISOString().slice(0, 10)
  const { results: settings } = await db
    .prepare("SELECT key, value FROM settings WHERE key IN ('last_prune_day', 'retention_days')")
    .all<{ key: string; value: string }>()
  const setting = new Map(settings.map((row) => [row.key, row.value]))
  if (setting.get('last_prune_day') === today) return 0
  const days = Number(setting.get('retention_days'))
  const retention = Number.isSafeInteger(days) && days >= 1 ? days : DEFAULT_RETENTION_DAYS
  const cutoff = new Date(now.getTime() - retention * 86_400_000).toISOString()
  const { results: expired } = await db
    .prepare('SELECT item_id, screenshot_key FROM feedback WHERE created_at < ? ORDER BY created_at LIMIT ?')
    .bind(cutoff, PRUNE_LIMIT)
    .all<{ item_id: number; screenshot_key: string | null }>()
  const keys = expired.flatMap((row) => (row.screenshot_key === null ? [] : [row.screenshot_key]))
  if (keys.length > 0) await env.BUNDLES.delete(keys)
  const ids = JSON.stringify(expired.map((row) => row.item_id))
  const rows = 'IN (SELECT value FROM json_each(?))'
  const statements = [
    db.prepare(`DELETE FROM item_tags WHERE item_id ${rows}`).bind(ids),
    db.prepare(`DELETE FROM feedback_messages WHERE item_id ${rows}`).bind(ids),
    db.prepare(`DELETE FROM feedback WHERE item_id ${rows}`).bind(ids),
    db.prepare(`DELETE FROM items WHERE kind = 'feedback' AND id ${rows}`).bind(ids),
  ]
  if (expired.length < PRUNE_LIMIT) {
    // Nothing is left to prune, so the day is done.
    const oldest = new Date(now.getTime() - USAGE_KEPT_DAYS * 86_400_000).toISOString().slice(0, 10)
    statements.push(
      db
        .prepare(
          "INSERT INTO settings (key, value) VALUES ('last_prune_day', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        )
        .bind(today),
      db.prepare('DELETE FROM usage WHERE day < ?').bind(oldest),
    )
  }
  await db.batch(statements)
  return expired.length
}
