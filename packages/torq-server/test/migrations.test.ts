import { applyD1Migrations } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

/**
 * Upgrade tests run on `DB_UPGRADE`, a second database that the setup file leaves empty. Each case applies the
 * migrations before its own, inserts rows shaped like the previous version, applies its migration, and checks what
 * the rows look like afterwards. Cases run in order on the same database, so a later migration adds its case below
 * and applies only its own file.
 */
const db = env.DB_UPGRADE

/** Applies the migrations whose name sorts before `end`, or all of them when `end` is omitted. */
function migrateBefore(end?: string): Promise<void> {
  return applyD1Migrations(
    db,
    end === undefined ? env.TEST_MIGRATIONS : env.TEST_MIGRATIONS.filter((m) => m.name < end),
  )
}

interface Columns {
  name: string
  notnull: number
  dflt_value: string | null
}

async function columns(table: string): Promise<Columns[]> {
  const { results } = await db
    .prepare(`SELECT name, "notnull", dflt_value FROM pragma_table_info(?)`)
    .bind(table)
    .all<Columns>()
  return results
}

describe('0003_release_state over v4.1 rows', () => {
  const manifest = '{}'
  const insert = (id: string, extra: { enabled?: number; rollout?: number } = {}) =>
    db
      .prepare(
        `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature,
           bundle_sha256, bundle_size, rollout_percent, enabled, message, created_at)
         VALUES (?, 'upgrade-app', 'ios', 'production', ?, ?, 'sig', ?, 5, ?, ?, NULL, '2026-11-01T00:00:00.000Z')`,
      )
      .bind(id, 'a'.repeat(64), manifest, 'b'.repeat(64), extra.rollout ?? 100, extra.enabled ?? 1)

  it('keeps every row, defaults the new columns and indexes the launch lookup', async () => {
    await migrateBefore('0003')
    expect((await columns('releases')).map((c) => c.name)).not.toContain('paused')

    // Rows as v4.1 wrote them, with the tables a launch fills in as well.
    await db.batch([
      insert('old-live'),
      insert('old-staged', { rollout: 25 }),
      insert('old-stopped', { enabled: 0 }),
      db
        .prepare(
          "INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq) VALUES ('upgrade-app', 'ios', ?, '1.0.0', '2026-11-01T00:00:00.000Z', 0)",
        )
        .bind('a'.repeat(64)),
      db.prepare(
        "INSERT INTO stats (release_id, day, event, reason, count) VALUES ('old-live', '2026-11-02', 'active', '', 7)",
      ),
    ])

    await migrateBefore()

    const { results } = await db
      .prepare(
        "SELECT id, rollout_percent, enabled, paused, updated_at FROM releases WHERE app_id = 'upgrade-app' ORDER BY seq",
      )
      .all<{ id: string; rollout_percent: number; enabled: number; paused: number; updated_at: string | null }>()
    expect(results).toEqual([
      { id: 'old-live', rollout_percent: 100, enabled: 1, paused: 0, updated_at: null },
      { id: 'old-staged', rollout_percent: 25, enabled: 1, paused: 0, updated_at: null },
      { id: 'old-stopped', rollout_percent: 100, enabled: 0, paused: 0, updated_at: null },
    ])
    expect(await db.prepare("SELECT count FROM stats WHERE release_id = 'old-live'").first('count')).toBe(7)
    expect(await db.prepare('SELECT COUNT(*) AS n FROM binaries').first('n')).toBe(1)

    const paused = (await columns('releases')).find((c) => c.name === 'paused')
    expect(paused).toMatchObject({ notnull: 1, dflt_value: '0' })
    const updatedAt = (await columns('releases')).find((c) => c.name === 'updated_at')
    expect(updatedAt).toMatchObject({ notnull: 0 })

    const { results: index } = await db
      .prepare("SELECT name FROM pragma_index_info('releases_target_v2') ORDER BY seqno")
      .all<{ name: string }>()
    expect(index.map((c) => c.name)).toEqual([
      'app_id',
      'platform',
      'channel',
      'framework_id',
      'enabled',
      'paused',
      'seq',
    ])
  })

  it('still takes a v4.1 insert, which names neither new column, and the v4.1 launch lookup still finds rows', async () => {
    await insert('v41-insert').run()
    expect(await db.prepare("SELECT paused FROM releases WHERE id = 'v41-insert'").first('paused')).toBe(0)
    // The lookup the running v4.1 Worker issues has no `paused` term and must be unaffected by the new column.
    const { results } = await db
      .prepare(
        `SELECT id FROM releases
         WHERE app_id = 'upgrade-app' AND platform = 'ios' AND channel = 'production' AND framework_id = ? AND enabled = 1
         ORDER BY seq DESC LIMIT 20`,
      )
      .bind('a'.repeat(64))
      .all<{ id: string }>()
    expect(results.map((r) => r.id)).toEqual(['v41-insert', 'old-staged', 'old-live'])
  })
})
