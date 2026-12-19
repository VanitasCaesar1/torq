import { applyMigrations, env } from './target'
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
  return applyMigrations(db, end === undefined ? env.TEST_MIGRATIONS : env.TEST_MIGRATIONS.filter((m) => m.name < end))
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

async function tables(): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all<{ name: string }>()
  return results.map((r) => r.name)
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

    await migrateBefore('0004')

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

describe('0004_accounts over 0003 rows', () => {
  const insertRelease = (id: string, extra: { paused?: number; updatedAt?: string | null } = {}) =>
    db
      .prepare(
        `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature,
           bundle_sha256, bundle_size, rollout_percent, enabled, paused, message, created_at, updated_at)
         VALUES (?, 'accounts-app', 'android', 'production', ?, '{}', 'sig', ?, 5, 40, 1, ?, NULL, '2026-11-01T00:00:00.000Z', ?)`,
      )
      .bind(id, 'a'.repeat(64), 'c'.repeat(64), extra.paused ?? 0, extra.updatedAt ?? null)

  it('adds the account tables beside the old ones and keeps every release, stat and binary row', async () => {
    await migrateBefore('0004')
    const before = await tables()
    for (const table of [
      'members',
      'claims',
      'invites',
      'audit',
      'settings',
      'project_settings',
      'users',
      'sessions',
    ]) {
      expect(before).not.toContain(table)
    }
    await db.batch([
      insertRelease('v3-live'),
      insertRelease('v3-paused', { paused: 1, updatedAt: '2026-11-02T00:00:00.000Z' }),
      db.prepare(
        "INSERT INTO stats (release_id, day, event, reason, count) VALUES ('v3-live', '2026-11-02', 'active', '', 3)",
      ),
    ])

    // Through 0004 only: later migrations have their own cases below and need the database as 0004 left it.
    await migrateBefore('0005')

    const after = await tables()
    for (const table of [
      'users',
      'passkeys',
      'sessions',
      'auth_challenges',
      'members',
      'claims',
      'invites',
      'audit',
      'settings',
      'project_settings',
    ]) {
      expect(after).toContain(table)
    }
    // Every table that was there is still there.
    for (const table of before) expect(after).toContain(table)

    const { results } = await db
      .prepare(
        "SELECT id, rollout_percent, paused, updated_at FROM releases WHERE app_id = 'accounts-app' ORDER BY seq",
      )
      .all()
    expect(results).toEqual([
      { id: 'v3-live', rollout_percent: 40, paused: 0, updated_at: null },
      { id: 'v3-paused', rollout_percent: 40, paused: 1, updated_at: '2026-11-02T00:00:00.000Z' },
    ])
    expect(await db.prepare("SELECT count FROM stats WHERE release_id = 'v3-live'").first('count')).toBe(3)
  })

  it('seeds nothing: a missing settings row means the default', async () => {
    for (const table of ['users', 'members', 'claims', 'invites', 'audit', 'settings', 'project_settings']) {
      expect(await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first('n')).toBe(0)
    }
  })

  it('reads the audit rows of a release through audit_target', async () => {
    const plan = await db
      .prepare("EXPLAIN QUERY PLAN SELECT * FROM audit WHERE target = 'r1' ORDER BY id DESC LIMIT 20")
      .all<{ detail: string }>()
    expect(plan.results.map((row) => row.detail).join(' ')).toMatch(/USING (COVERING )?INDEX audit_target/)
  })

  it('refuses a role outside viewer, releaser and owner, and a claim purpose outside owner and recover', async () => {
    const member = (role: string) =>
      db
        .prepare("INSERT INTO members (user_id, role, created_at) VALUES ('u1', ?, '2026-12-01T00:00:00.000Z')")
        .bind(role)
    await expect(member('admin').run()).rejects.toThrow(/CHECK/i)
    await member('owner').run()
    await expect(
      db
        .prepare(
          "INSERT INTO claims (token_hash, purpose, expires_at) VALUES ('h', 'other', '2026-12-01T00:00:00.000Z')",
        )
        .run(),
    ).rejects.toThrow(/CHECK/i)
    await expect(
      db
        .prepare(
          "INSERT INTO invites (id, token_hash, role, created_by, expires_at) VALUES ('i', 'h', 'boss', 'u1', '2026-12-01T00:00:00.000Z')",
        )
        .run(),
    ).rejects.toThrow(/CHECK/i)
  })

  it('gives a project no display name and feedback off, and numbers audit rows in order', async () => {
    await db.prepare("INSERT INTO project_settings (app_id) VALUES ('accounts-app')").run()
    expect(
      await db.prepare("SELECT name, feedback_enabled FROM project_settings WHERE app_id = 'accounts-app'").first(),
    ).toEqual({ name: null, feedback_enabled: 0 })

    const audit = (action: string) =>
      db
        .prepare("INSERT INTO audit (at, actor, action) VALUES ('2026-12-01T00:00:00.000Z', 'admin-token', ?)")
        .bind(action)
    await db.batch([audit('owner.claimed'), audit('member.invited')])
    const { results } = await db.prepare('SELECT id, action, target, detail FROM audit ORDER BY id').all()
    expect(results).toEqual([
      { id: 1, action: 'owner.claimed', target: null, detail: null },
      { id: 2, action: 'member.invited', target: null, detail: null },
    ])
  })

  it('keeps the v4.1 launch lookup working on the migrated database', async () => {
    const { results } = await db
      .prepare(
        `SELECT id FROM releases
         WHERE app_id = 'accounts-app' AND platform = 'android' AND channel = 'production' AND framework_id = ? AND enabled = 1
         ORDER BY seq DESC LIMIT 20`,
      )
      .bind('a'.repeat(64))
      .all<{ id: string }>()
    expect(results.map((r) => r.id)).toEqual(['v3-paused', 'v3-live'])
  })
})

describe('0005_checks over 0004 rows', () => {
  const plan = async (sql: string): Promise<string> => {
    const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>()
    return results.map((row) => row.detail).join(' ')
  }

  it('adds the check tables beside the old ones and keeps every release, audit and settings row', async () => {
    const { results: before } = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all<{ name: string }>()
    for (const table of ['lease', 'check_runs', 'check_settings', 'items', 'item_tags']) {
      expect(before.map((r) => r.name)).not.toContain(table)
    }
    await db.batch([
      db.prepare("INSERT INTO settings (key, value) VALUES ('name', 'Studio')"),
      db.prepare(
        "INSERT INTO audit (at, actor, action, target) VALUES ('2026-12-01T00:00:00.000Z', 'admin-token', 'release.paused', 'v3-live')",
      ),
    ])

    await migrateBefore('0006')

    const { results: after } = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all<{ name: string }>()
    for (const table of ['lease', 'check_runs', 'check_settings', 'items', 'item_tags']) {
      expect(after.map((r) => r.name)).toContain(table)
    }
    for (const { name } of before) expect(after.map((r) => r.name)).toContain(name)
    expect(await db.prepare("SELECT value FROM settings WHERE key = 'name'").first('value')).toBe('Studio')
    expect(await db.prepare("SELECT COUNT(*) AS n FROM audit WHERE target = 'v3-live'").first('n')).toBe(1)
    expect(await db.prepare("SELECT COUNT(*) AS n FROM releases WHERE app_id = 'accounts-app'").first('n')).toBe(2)
  })

  it('seeds nothing: a missing check_settings row means the default', async () => {
    for (const table of ['lease', 'check_runs', 'check_settings', 'items', 'item_tags']) {
      expect(await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first('n')).toBe(0)
    }
  })

  it('defaults an item to open with no clean runs, and a setting to on with no auto-pause', async () => {
    await db
      .prepare(
        `INSERT INTO items (app_id, number, kind, severity, fingerprint, title, first_at, last_at)
         VALUES ('accounts-app', 1, 'failure_rate', 'alert', 'failure_rate:v3-live', 'T', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      )
      .run()
    expect(
      await db
        .prepare(
          'SELECT state, clean_runs, quiet_until, last_notified_at, auto_paused_at, assignee FROM items WHERE number = 1',
        )
        .first(),
    ).toEqual({
      state: 'open',
      clean_runs: 0,
      quiet_until: null,
      last_notified_at: null,
      auto_paused_at: null,
      assignee: null,
    })
    await db.prepare("INSERT INTO check_settings (kind) VALUES ('failure_rate')").run()
    expect(await db.prepare('SELECT enabled, threshold, min_sample, auto_pause FROM check_settings').first()).toEqual({
      enabled: 1,
      threshold: null,
      min_sample: null,
      auto_pause: 0,
    })
  })

  it('refuses a second item with the same fingerprint or the same number in an app, and allows feedback with none', async () => {
    const insert = (number: number, fingerprint: string | null, app = 'accounts-app') =>
      db
        .prepare(
          `INSERT INTO items (app_id, number, kind, severity, fingerprint, title, first_at, last_at)
           VALUES (?, ?, 'feedback', 'report', ?, 'T', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
        )
        .bind(app, number, fingerprint)
    await expect(insert(2, 'failure_rate:v3-live').run()).rejects.toThrow(/UNIQUE/i)
    await expect(insert(1, null).run()).rejects.toThrow(/UNIQUE/i)
    await insert(2, null).run()
    await insert(3, null).run()
    await insert(1, null, 'other-app').run()
    expect(await db.prepare('SELECT COUNT(*) AS n FROM items WHERE fingerprint IS NULL').first('n')).toBe(3)
  })

  it('reads the live set through releases_enabled and the open items through items_state', async () => {
    expect(await plan('SELECT seq, id FROM releases WHERE enabled = 1 ORDER BY seq DESC LIMIT 100')).toMatch(
      /USING (COVERING )?INDEX releases_enabled/,
    )
    expect(await plan("SELECT id FROM items WHERE state IN ('open', 'acknowledged') AND kind <> 'feedback'")).toMatch(
      /USING (COVERING )?INDEX items_state/,
    )
  })

  it('keeps the v4.1 launch lookup working on the migrated database', async () => {
    const { results } = await db
      .prepare(
        `SELECT id FROM releases
         WHERE app_id = 'accounts-app' AND platform = 'android' AND channel = 'production' AND framework_id = ? AND enabled = 1
         ORDER BY seq DESC LIMIT 20`,
      )
      .bind('a'.repeat(64))
      .all<{ id: string }>()
    expect(results.map((r) => r.id)).toEqual(['v3-paused', 'v3-live'])
  })
})

describe('0006_notifications over 0005 rows', () => {
  const plan = async (sql: string): Promise<string> => {
    const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>()
    return results.map((row) => row.detail).join(' ')
  }

  it('adds the target and outbox tables beside the old ones and keeps every item, audit and setting row', async () => {
    const tables = async () =>
      (
        await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all<{ name: string }>()
      ).results.map((r) => r.name)
    const before = await tables()
    for (const table of ['alert_targets', 'outbox']) expect(before).not.toContain(table)
    await db.batch([
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('retention_days', '90')"),
      db.prepare(
        `INSERT INTO items (app_id, number, kind, severity, fingerprint, title, first_at, last_at)
         VALUES ('notify-app', 1, 'failure_rate', 'alert', 'failure_rate:n1', 'T', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      ),
    ])

    await migrateBefore('0007')

    const after = await tables()
    for (const table of ['alert_targets', 'outbox']) expect(after).toContain(table)
    for (const table of before) expect(after).toContain(table)
    expect(await db.prepare("SELECT value FROM settings WHERE key = 'retention_days'").first('value')).toBe('90')
    expect(await db.prepare("SELECT COUNT(*) AS n FROM items WHERE app_id = 'notify-app'").first('n')).toBe(1)
  })

  it('seeds nothing, and alert_targets has created_by, last_error and last_error_at', async () => {
    for (const table of ['alert_targets', 'outbox']) {
      expect(await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first('n')).toBe(0)
    }
    const names = (await columns('alert_targets')).map((c) => c.name)
    for (const name of ['created_by', 'last_error', 'last_error_at', 'secret', 'addresses']) {
      expect(names).toContain(name)
    }
    expect((await columns('alert_targets')).find((c) => c.name === 'created_by')?.notnull).toBe(1)
  })

  it('defaults a target to on, taking alerts, and an outbox row to no attempts and not sent', async () => {
    await db
      .prepare(
        "INSERT INTO alert_targets (id, kind, name, url, created_by) VALUES ('t1', 'slack', 'releases', 'https://hooks.example/x', 'user:1')",
      )
      .run()
    expect(
      await db.prepare('SELECT severities, enabled, last_error, last_error_at, secret FROM alert_targets').first(),
    ).toEqual({ severities: 'alert', enabled: 1, last_error: null, last_error_at: null, secret: null })
    await db
      .prepare("INSERT INTO outbox (item_id, target_id, next_at) VALUES (1, 't1', '2026-12-01T00:00:00.000Z')")
      .run()
    expect(await db.prepare('SELECT attempts, sent_at, error FROM outbox').first()).toEqual({
      attempts: 0,
      sent_at: null,
      error: null,
    })
  })

  it('refuses a target kind outside slack, discord, webhook and email', async () => {
    const insert = (kind: string) =>
      db
        .prepare("INSERT INTO alert_targets (id, kind, name, created_by) VALUES (?, ?, 'n', 'user:1')")
        .bind(`k-${kind}`, kind)
    await expect(insert('sms').run()).rejects.toThrow(/CHECK/i)
    for (const kind of ['slack', 'discord', 'webhook', 'email']) await insert(kind).run()
  })

  it('reads the due rows through outbox_due', async () => {
    expect(await plan("SELECT id FROM outbox WHERE sent_at IS NULL AND next_at <= 'x' ORDER BY id LIMIT 20")).toMatch(
      /USING (COVERING )?INDEX outbox_due/,
    )
  })
})

describe('0007_tokens over the earlier migrations', () => {
  const tokenColumns = [
    'id',
    'hash',
    'kind',
    'user_id',
    'role',
    'label',
    'created_by',
    'created_at',
    'last_used_at',
    'revoked_at',
  ]

  it('adds the tokens table beside every earlier table and keeps their rows', async () => {
    // Everything before 0007 first; 0007 itself is applied with `migrateBefore('0008')`.
    await migrateBefore('0007')
    const before = await tables()
    expect(before).not.toContain('tokens')
    await db.batch([
      db.prepare("INSERT INTO users (id, name, created_at) VALUES ('tok-user', 'Sam', '2026-12-01T00:00:00.000Z')"),
      db.prepare(
        "INSERT INTO members (user_id, role, created_at) VALUES ('tok-user', 'releaser', '2026-12-01T00:00:00.000Z')",
      ),
      db.prepare(
        "INSERT INTO audit (at, actor, action) VALUES ('2026-12-01T00:00:00.000Z', 'user:tok-user', 'member.joined')",
      ),
    ])

    await migrateBefore('0008')

    const after = await tables()
    expect(after).toContain('tokens')
    for (const table of before) expect(after).toContain(table)
    expect((await columns('tokens')).map((c) => c.name)).toEqual(tokenColumns)
    expect(await db.prepare('SELECT COUNT(*) AS n FROM tokens').first('n')).toBe(0)
    expect(await db.prepare("SELECT role FROM members WHERE user_id = 'tok-user'").first('role')).toBe('releaser')
    expect(await db.prepare("SELECT COUNT(*) AS n FROM audit WHERE actor = 'user:tok-user'").first('n')).toBe(1)
  })

  it('applies again with no effect, as the migration runner does when a lower number lands later', async () => {
    await migrateBefore('0008')
    expect(await db.prepare('SELECT COUNT(*) AS n FROM tokens').first('n')).toBe(0)
  })

  it('keeps a token only as a unique hash, and only in the two shapes the design allows', async () => {
    const insert = (id: string, hash: string, kind: string, userId: string | null, role: string | null) =>
      db
        .prepare(
          `INSERT INTO tokens (id, hash, kind, user_id, role, label, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, 'x', 'tok-user', '2026-12-01T00:00:00.000Z')`,
        )
        .bind(id, hash, kind, userId, role)
    await insert('p1', 'h1', 'pat', 'tok-user', null).run()
    await insert('s1', 'h2', 'svc', null, 'releaser').run()
    await expect(insert('p2', 'h1', 'pat', 'tok-user', null).run()).rejects.toThrow(/UNIQUE/i)
    await expect(insert('s2', 'h3', 'svc', null, 'owner').run()).rejects.toThrow(/CHECK/i)
    await expect(insert('s3', 'h4', 'svc', 'tok-user', 'viewer').run()).rejects.toThrow(/CHECK/i)
    await expect(insert('p3', 'h5', 'pat', null, null).run()).rejects.toThrow(/CHECK/i)
    await expect(insert('p4', 'h6', 'pat', 'tok-user', 'viewer').run()).rejects.toThrow(/CHECK/i)
    await expect(insert('x1', 'h7', 'other', 'tok-user', null).run()).rejects.toThrow(/CHECK/i)
    const row = await db.prepare("SELECT last_used_at, revoked_at FROM tokens WHERE id = 'p1'").first()
    expect(row).toEqual({ last_used_at: null, revoked_at: null })
  })
})

describe('0008_feedback over the earlier migrations', () => {
  it('adds the feedback tables beside every earlier table and keeps their rows', async () => {
    await migrateBefore('0008')
    const before = await tables()
    expect(before).not.toContain('feedback')
    await db.batch([
      db.prepare("INSERT INTO users (id, name, created_at) VALUES ('fb-user', 'Sam', '2026-12-01T00:00:00.000Z')"),
      db.prepare(
        `INSERT INTO items (app_id, number, kind, severity, title, first_at, last_at)
         VALUES ('fb-app', 1, 'failure_rate', 'alert', 'Old alert', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      ),
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('retention_days', '90')"),
    ])

    await migrateBefore('0009')

    const after = await tables()
    for (const table of ['feedback', 'feedback_messages', 'usage']) expect(after).toContain(table)
    for (const table of before) expect(after).toContain(table)
    expect((await columns('feedback')).map((c) => c.name)).toEqual([
      'item_id',
      'install_id',
      'reply_token_hash',
      'platform',
      'channel',
      'binary_version',
      'update_id',
      'message',
      'email',
      'screen',
      'locale',
      'os',
      'model',
      'screenshot_key',
      'screenshot_bytes',
      'created_at',
    ])
    expect(await db.prepare("SELECT title FROM items WHERE app_id = 'fb-app'").first('title')).toBe('Old alert')
    expect(await db.prepare("SELECT value FROM settings WHERE key = 'retention_days'").first('value')).toBe('90')
    expect(await db.prepare('SELECT COUNT(*) AS n FROM feedback').first('n')).toBe(0)
  })

  it('applies again with no effect', async () => {
    await migrateBefore('0009')
    expect(await db.prepare('SELECT COUNT(*) AS n FROM feedback').first('n')).toBe(0)
  })

  it('keeps one row per item, a unique reply token hash and a screenshot size that defaults to 0', async () => {
    const insert = (item: number, hash: string) =>
      db
        .prepare(
          `INSERT INTO feedback (item_id, install_id, reply_token_hash, platform, channel, binary_version, message, created_at)
           VALUES (?, 'install', ?, 'ios', 'production', '1.0.0', 'hi', '2026-12-01T00:00:00.000Z')`,
        )
        .bind(item, hash)
    await insert(1, 'h1').run()
    await expect(insert(1, 'h2').run()).rejects.toThrow(/UNIQUE|PRIMARY/i)
    await expect(insert(2, 'h1').run()).rejects.toThrow(/UNIQUE/i)
    expect(await db.prepare('SELECT screenshot_bytes FROM feedback WHERE item_id = 1').first('screenshot_bytes')).toBe(
      0,
    )
    await db.prepare("INSERT INTO usage (day, key, value) VALUES ('2026-12-01', 'reports', 1)").run()
    await expect(
      db.prepare("INSERT INTO usage (day, key, value) VALUES ('2026-12-01', 'reports', 2)").run(),
    ).rejects.toThrow(/UNIQUE|PRIMARY/i)
  })

  it("reads a report's thread and the expired reports through their indexes", async () => {
    const plan = async (sql: string) => {
      const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>()
      return results.map((r) => r.detail).join('\n')
    }
    expect(await plan('SELECT body FROM feedback_messages WHERE item_id = 1 ORDER BY id')).toMatch(
      /USING (COVERING )?INDEX feedback_messages_item/,
    )
    expect(await plan("SELECT item_id FROM feedback WHERE created_at < 'x' ORDER BY created_at LIMIT 200")).toMatch(
      /USING (COVERING )?INDEX feedback_created/,
    )
    expect(await plan("SELECT COUNT(*) FROM feedback WHERE install_id = 'i' AND created_at >= 'x'")).toMatch(
      /USING (COVERING )?INDEX feedback_install/,
    )
  })
})

describe('0009_announcements over the earlier migrations', () => {
  it('adds the announcements table beside every earlier table and keeps their rows', async () => {
    await migrateBefore('0009')
    const before = await tables()
    expect(before).not.toContain('announcements')
    await db.batch([
      db.prepare("INSERT INTO users (id, name, created_at) VALUES ('an-user', 'Sam', '2026-12-01T00:00:00.000Z')"),
      db.prepare(
        `INSERT INTO feedback_messages (item_id, author, body, created_at) VALUES (1, 'app-user', 'Old message', '2026-12-01T00:00:00.000Z')`,
      ),
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('retention_days', '45')"),
    ])

    await migrateBefore('0010')

    const after = await tables()
    expect(after).toContain('announcements')
    for (const table of before) expect(after).toContain(table)
    expect((await columns('announcements')).map((c) => c.name)).toEqual([
      'id',
      'app_id',
      'platform',
      'channel',
      'min_binary_version',
      'title',
      'body',
      'url',
      'starts_at',
      'ends_at',
      'created_by',
      'created_at',
    ])
    expect(
      await db.prepare("SELECT body FROM feedback_messages WHERE item_id = 1 AND author = 'app-user'").first('body'),
    ).toBe('Old message')
    expect(await db.prepare("SELECT value FROM settings WHERE key = 'retention_days'").first('value')).toBe('45')
    expect(await db.prepare('SELECT COUNT(*) AS n FROM announcements').first('n')).toBe(0)
  })

  it('applies again with no effect', async () => {
    await migrateBefore('0010')
    expect(await db.prepare('SELECT COUNT(*) AS n FROM announcements').first('n')).toBe(0)
  })

  it('needs a title, a body, a start, an end and an author, and allows the rest to be null', async () => {
    const insert = (id: string, columns: string, values: string) =>
      db.prepare(`INSERT INTO announcements (id, app_id, ${columns}) VALUES ('${id}', 'app', ${values})`)
    const full =
      "'t', 'b', '2026-12-01T00:00:00.000Z', '9999-12-31T00:00:00.000Z', 'admin-token', '2026-12-01T00:00:00.000Z'"
    const named = 'title, body, starts_at, ends_at, created_by, created_at'
    await insert('a1', named, full).run()
    const row = await db
      .prepare('SELECT platform, channel, min_binary_version, url FROM announcements WHERE id = ?')
      .bind('a1')
      .first()
    expect(row).toEqual({ platform: null, channel: null, min_binary_version: null, url: null })
    await expect(insert('a1', named, full).run()).rejects.toThrow(/UNIQUE|PRIMARY/i)
    await expect(
      insert('a2', 'body, starts_at, ends_at, created_by, created_at', "'b', 'x', 'y', 'z', 'w'").run(),
    ).rejects.toThrow(/NOT NULL/i)
    await expect(
      insert('a3', 'title, body, starts_at, ends_at, created_at', "'t', 'b', 'x', 'y', 'w'").run(),
    ).rejects.toThrow(/NOT NULL/i)
  })

  it("reads an app's announcements that have not ended through announcements_live", async () => {
    const { results } = await db
      .prepare("EXPLAIN QUERY PLAN SELECT id FROM announcements WHERE app_id = 'app' AND ends_at > 'x'")
      .all<{ detail: string }>()
    expect(results.map((r) => r.detail).join('\n')).toMatch(/USING (COVERING )?INDEX announcements_live/)
  })
})

describe('0010_protocol_v2 over the earlier migrations', () => {
  it('defaults the framework to nitro-ui and signed_answers to 0, and keeps the rows', async () => {
    await migrateBefore('0010')
    expect((await columns('releases')).map((c) => c.name)).not.toContain('framework')
    expect(await tables()).not.toContain('server_statements')
    await db.batch([
      db
        .prepare(
          `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature,
             bundle_sha256, bundle_size, created_at)
           VALUES ('v1-release', 'v1-app', 'ios', 'production', ?, '{}', 'sig', ?, 5, '2026-12-01T00:00:00.000Z')`,
        )
        .bind('a'.repeat(64), 'b'.repeat(64)),
      db
        .prepare(
          "INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq) VALUES ('v1-app', 'ios', ?, '1.0.0', '2026-12-01T00:00:00.000Z', 0)",
        )
        .bind('a'.repeat(64)),
    ])

    await migrateBefore('0011')

    expect(await db.prepare("SELECT framework FROM releases WHERE id = 'v1-release'").first('framework')).toBe(
      'nitro-ui',
    )
    expect(
      await db.prepare("SELECT signed_answers FROM binaries WHERE app_id = 'v1-app'").first('signed_answers'),
    ).toBe(0)
    const columnsOf = async (table: string) =>
      (await columns(table)).find((c) => c.name === 'framework' || c.name === 'signed_answers')
    expect(await columnsOf('releases')).toMatchObject({ notnull: 1, dflt_value: "'nitro-ui'" })
    expect(await columnsOf('binaries')).toMatchObject({ notnull: 1, dflt_value: '0' })
    expect((await columns('server_statements')).map((c) => c.name)).toEqual([
      'app_id',
      'seq',
      'key_id',
      'statement',
      'signature',
      'uploaded_at',
    ])
  })

  it('applies again with no effect', async () => {
    await migrateBefore('0011')
    expect(await db.prepare("SELECT framework FROM releases WHERE id = 'v1-release'").first('framework')).toBe(
      'nitro-ui',
    )
  })

  it('keeps one statement per app', async () => {
    const insert = () =>
      db.prepare(
        "INSERT INTO server_statements (app_id, seq, key_id, statement, signature, uploaded_at) VALUES ('app', 1, 'k', 's', 'g', 'now')",
      )
    await insert().run()
    await expect(insert().run()).rejects.toThrow(/UNIQUE|PRIMARY/i)
  })
})

describe('0011_release_labels over the earlier migrations', () => {
  const labelsOf = async (app: string, platform: string, channel: string) => {
    const { results } = await db
      .prepare('SELECT id, label FROM releases WHERE app_id = ? AND platform = ? AND channel = ? ORDER BY seq')
      .bind(app, platform, channel)
      .all<{ id: string; label: number }>()
    return results.map((r) => r.label)
  }
  const idsAndLabels = async (app: string, platform: string, channel: string) => {
    const { results } = await db
      .prepare('SELECT id, label FROM releases WHERE app_id = ? AND platform = ? AND channel = ? ORDER BY seq')
      .bind(app, platform, channel)
      .all<{ id: string; label: number }>()
    return results.map((r) => [r.id, r.label])
  }
  const insertOld = (id: string, app: string, platform = 'ios', channel = 'production') =>
    db
      .prepare(
        `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature,
           bundle_sha256, bundle_size, created_at)
         VALUES (?, ?, ?, ?, ?, '{}', 'sig', ?, 5, '2026-12-01T00:00:00.000Z')`,
      )
      .bind(id, app, platform, channel, 'a'.repeat(64), 'b'.repeat(64))

  it('numbers the rows earlier cases left, in the order they were published', async () => {
    expect((await columns('releases')).map((c) => c.name)).not.toContain('label')
    // One app on three channels and platforms, interleaved in publish order. The ids sort the other way round, so a
    // backfill that numbered by id, or that dropped the platform or the channel from its partition, would be caught.
    await db.batch([
      insertOld('zz-1', 'multi-app', 'ios', 'production'),
      insertOld('yy-1', 'multi-app', 'android', 'production'),
      insertOld('xx-1', 'multi-app', 'ios', 'beta'),
      insertOld('ww-2', 'multi-app', 'ios', 'production'),
      insertOld('vv-2', 'multi-app', 'android', 'production'),
      insertOld('uu-3', 'multi-app', 'ios', 'production'),
    ])
    await migrateBefore('0013')

    expect(await labelsOf('upgrade-app', 'ios', 'production')).toEqual([1, 2, 3, 4])
    expect(await labelsOf('accounts-app', 'android', 'production')).toEqual([1, 2])
    expect(await labelsOf('v1-app', 'ios', 'production')).toEqual([1])
    expect(await idsAndLabels('multi-app', 'ios', 'production')).toEqual([
      ['zz-1', 1],
      ['ww-2', 2],
      ['uu-3', 3],
    ])
    expect(await idsAndLabels('multi-app', 'android', 'production')).toEqual([
      ['yy-1', 1],
      ['vv-2', 2],
    ])
    expect(await idsAndLabels('multi-app', 'ios', 'beta')).toEqual([['xx-1', 1]])
    const label = (await columns('releases')).find((c) => c.name === 'label')
    expect(label).toMatchObject({ notnull: 0, dflt_value: null })
  })

  it('gives an insert that names no label (the old Worker publishing) the next number', async () => {
    await insertOld('old-worker-1', 'v1-app').run()
    await insertOld('old-worker-2', 'v1-app').run()
    expect(await labelsOf('v1-app', 'ios', 'production')).toEqual([1, 2, 3])
    // A new platform or channel starts its own count.
    await insertOld('old-worker-3', 'v1-app', 'android').run()
    await insertOld('old-worker-4', 'v1-app', 'ios', 'beta').run()
    expect(await labelsOf('v1-app', 'android', 'production')).toEqual([1])
    expect(await labelsOf('v1-app', 'ios', 'beta')).toEqual([1])
  })

  it('keeps an explicit label, and refuses a second release with the same one', async () => {
    await db
      .prepare(
        `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature,
           bundle_sha256, bundle_size, created_at, label)
         VALUES ('explicit', 'label-app', 'ios', 'production', ?, '{}', 'sig', ?, 5, '2026-12-01T00:00:00.000Z', 7)`,
      )
      .bind('a'.repeat(64), 'b'.repeat(64))
      .run()
    expect(await labelsOf('label-app', 'ios', 'production')).toEqual([7])
    await insertOld('next', 'label-app').run()
    expect(await labelsOf('label-app', 'ios', 'production')).toEqual([7, 8])
    await expect(
      db
        .prepare(
          `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature,
             bundle_sha256, bundle_size, created_at, label)
           VALUES ('clash', 'label-app', 'ios', 'production', ?, '{}', 'sig', ?, 5, '2026-12-01T00:00:00.000Z', 7)`,
        )
        .bind('a'.repeat(64), 'b'.repeat(64))
        .run(),
    ).rejects.toThrow(/UNIQUE/i)
  })

  it('creates the trigger and the unique index', async () => {
    const { results } = await db
      .prepare("SELECT type, name FROM sqlite_master WHERE name IN ('releases_label', 'releases_label_assign')")
      .all<{ type: string; name: string }>()
    expect(results.map((r) => `${r.type}:${r.name}`).sort()).toEqual([
      'index:releases_label',
      'trigger:releases_label_assign',
    ])
    const unique = await db
      .prepare("SELECT \"unique\" AS u FROM pragma_index_list('releases') WHERE name = 'releases_label'")
      .first('u')
    expect(unique).toBe(1)
  })

  it('applies again with no effect', async () => {
    await migrateBefore('0013')
    expect(await labelsOf('upgrade-app', 'ios', 'production')).toEqual([1, 2, 3, 4])
  })
})

describe('0012_experiments over the earlier migrations', () => {
  const experiment = (id: string, name: string, state = 'running', frameworkId = 'f1') =>
    db
      .prepare(
        `INSERT INTO experiments (id, app_id, platform, channel, framework_id, framework, name, state, percent, weights,
           op, created_by, started_at)
         VALUES (?, 'exp-app', 'ios', 'production', ?, 'nitro-ui', ?, ?, 10, '[]', 'op', 'admin-token', 'now')`,
      )
      .bind(id, frameworkId, name, state)

  it('adds the three nullable columns and leaves every earlier release without an experiment', async () => {
    await migrateBefore('0013')
    const names = (await columns('releases')).filter((c) => ['experiment_id', 'arm_lo', 'arm_hi'].includes(c.name))
    expect(names.map((c) => c.name).sort()).toEqual(['arm_hi', 'arm_lo', 'experiment_id'])
    expect(names.every((c) => c.notnull === 0 && c.dflt_value === null)).toBe(true)
    const { results } = await db
      .prepare('SELECT COUNT(*) AS n FROM releases WHERE experiment_id IS NOT NULL OR arm_lo IS NOT NULL')
      .all<{ n: number }>()
    expect(results[0]?.n).toBe(0)
  })

  it('allows one running experiment per framework id, and any number of ended ones', async () => {
    await experiment('e1', 'one').run()
    await expect(experiment('e2', 'two').run()).rejects.toThrow(/UNIQUE/i)
    await experiment('e3', 'three', 'running', 'f2').run()
    await experiment('e4', 'four', 'ended').run()
    await experiment('e5', 'five', 'ended').run()
  })

  it('refuses a state other than running or ended, and an outcome other than winner or none', async () => {
    await expect(experiment('e6', 'six', 'paused').run()).rejects.toThrow(/CHECK/i)
    await expect(db.prepare("UPDATE experiments SET outcome = 'loser' WHERE id = 'e4'").run()).rejects.toThrow(/CHECK/i)
  })

  it('creates the running index as a partial unique index, and the channel index', async () => {
    const { results } = await db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name LIKE 'experiments_%'")
      .all<{ name: string; sql: string }>()
    expect(results.map((r) => r.name).sort()).toEqual(['experiments_by_channel', 'experiments_running'])
    expect(results.find((r) => r.name === 'experiments_running')?.sql).toMatch(/UNIQUE[\s\S]*WHERE state = 'running'/)
  })
})

describe('0013_binary_registration over the earlier migrations', () => {
  const oldInsert = (version: string) =>
    db
      .prepare(
        `INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq, signed_answers)
         VALUES ('reg-app', 'ios', ?, ?, '2026-11-01T00:00:00.000Z', 4, 1)`,
      )
      .bind('a'.repeat(64), version)

  const binaryOf = (version: string) =>
    db
      .prepare('SELECT * FROM binaries WHERE app_id = ? AND binary_version = ?')
      .bind('reg-app', version)
      .first<Record<string, unknown>>()

  it('keeps the earlier rows and marks them launched', async () => {
    await oldInsert('1.0.0/1').run()
    await migrateBefore('0014')
    expect(await binaryOf('1.0.0/1')).toMatchObject({
      first_seen: '2026-11-01T00:00:00.000Z',
      min_seq: 4,
      signed_answers: 1,
      launched: 1,
      framework: 'nitro-ui',
      registered_at: null,
      engine: null,
      bytecode_version: null,
      bundle_sha256: null,
      registered_channel: null,
      registered_commit: null,
      registration_id: null,
    })
  })

  it('adds nine columns and keeps the seven it had', async () => {
    const names = (await columns('binaries')).map((c) => c.name)
    expect(names).toHaveLength(16)
    expect(names.slice(0, 7)).toEqual([
      'app_id',
      'platform',
      'framework_id',
      'binary_version',
      'first_seen',
      'min_seq',
      'signed_answers',
    ])
  })

  it('reads a row the old Worker inserts afterwards as launched', async () => {
    // The 0.4 Worker's statement names its seven columns only, so the new ones take their defaults.
    await db
      .prepare(
        `INSERT OR IGNORE INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq, signed_answers)
         SELECT 'reg-app', 'ios', ?, '1.1.0/2', '2026-12-01T00:00:00.000Z', COALESCE(MAX(seq), 0), 0 FROM releases`,
      )
      .bind('a'.repeat(64))
      .run()
    expect(await binaryOf('1.1.0/2')).toMatchObject({ launched: 1, framework: 'nitro-ui', registered_at: null })
  })

  it('applies again with no effect', async () => {
    await migrateBefore('0014')
    expect(await binaryOf('1.0.0/1')).toMatchObject({ launched: 1, min_seq: 4 })
  })
})

describe('0014_ramps over the earlier migrations', () => {
  const ramp = (releaseId: string, framework: string, state: string) =>
    db
      .prepare(
        `INSERT INTO ramps (release_id, app_id, platform, channel, framework_id, steps, step, dwell_minutes, threshold,
           min_sample, reference_devices, state, step_started_at, step_from, base_applied, base_failed, op, created_by,
           created_at)
         VALUES (?, 'ramp-app', 'ios', 'production', ?, '[5,100]', 0, 60, 0.05, 50, 0, ?, '2026-12-01T00:00:00.000Z',
           0, 0, 0, 'op', 'admin-token', '2026-12-01T00:00:00.000Z')`,
      )
      .bind(releaseId, framework, state)

  const count = async (table: string) =>
    (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n as number

  it('keeps every earlier row and adds an empty ramps table', async () => {
    await migrateBefore('0014')
    expect(await tables()).not.toContain('ramps')
    const before = { releases: await count('releases'), audit: await count('audit'), stats: await count('stats') }
    await migrateBefore('0015')
    expect(await tables()).toContain('ramps')
    expect({ releases: await count('releases'), audit: await count('audit'), stats: await count('stats') }).toEqual(
      before,
    )
    expect(await count('ramps')).toBe(0)
    expect((await columns('ramps')).map((c) => c.name)).toEqual([
      'release_id',
      'app_id',
      'platform',
      'channel',
      'framework_id',
      'steps',
      'step',
      'dwell_minutes',
      'threshold',
      'min_sample',
      'reference_devices',
      'state',
      'step_started_at',
      'step_from',
      'base_applied',
      'base_failed',
      'reason',
      'detail',
      'checked_at',
      'end_reason',
      'op',
      'created_by',
      'created_at',
      'ended_by',
      'ended_at',
    ])
  })

  it('refuses a second current ramp for one framework id', async () => {
    await ramp('r1', 'f1', 'active').run()
    await expect(ramp('r2', 'f1', 'active').run()).rejects.toThrow(/UNIQUE constraint failed: ramps\./)
    await expect(ramp('r3', 'f1', 'held').run()).rejects.toThrow(/UNIQUE constraint failed: ramps\./)
  })

  it('allows a current ramp for another framework id, and any number of ended ones', async () => {
    await ramp('r4', 'f2', 'active').run()
    await ramp('r5', 'f1', 'ended').run()
    await ramp('r6', 'f1', 'done').run()
    await ramp('r7', 'f1', 'ended').run()
    expect(await count('ramps')).toBe(5)
  })

  it('allows a new current ramp once the first has ended, and refuses an unknown state', async () => {
    await db.prepare("UPDATE ramps SET state = 'ended' WHERE release_id = 'r1'").run()
    await ramp('r8', 'f1', 'held').run()
    await expect(ramp('r9', 'f3', 'paused').run()).rejects.toThrow(/CHECK constraint failed/)
  })

  it('applies again with no effect', async () => {
    await migrateBefore('0015')
    expect(await count('ramps')).toBe(6)
  })
})

describe('0015_source_maps over the earlier migrations', () => {
  const count = async (table: string) =>
    (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n as number

  it('adds an empty source_maps table and leaves the rows that exist', async () => {
    await migrateBefore('0015')
    const before = { releases: await count('releases'), audit: await count('audit'), stats: await count('stats') }
    expect(await tables()).not.toContain('source_maps')
    await migrateBefore('0016')
    expect(await tables()).toContain('source_maps')
    expect({ releases: await count('releases'), audit: await count('audit'), stats: await count('stats') }).toEqual(
      before,
    )
    expect(await count('source_maps')).toBe(0)
    expect(await columns('source_maps')).toEqual([
      { name: 'release_id', notnull: 0, dflt_value: null },
      { name: 'sha256', notnull: 1, dflt_value: null },
      { name: 'bytes', notnull: 1, dflt_value: null },
      { name: 'uploaded_at', notnull: 1, dflt_value: null },
      { name: 'uploaded_by', notnull: 1, dflt_value: null },
    ])
  })

  it('keeps one row per release and applies again with no effect', async () => {
    const row = (sha: string) =>
      db.prepare("INSERT INTO source_maps VALUES ('rel-1', ?, 10, '2026-12-01T00:00:00.000Z', 'admin-token')").bind(sha)
    await row('a'.repeat(64)).run()
    await expect(row('b'.repeat(64)).run()).rejects.toThrow(/UNIQUE constraint failed: source_maps\./)
    await migrateBefore('0016')
    expect(await count('source_maps')).toBe(1)
  })
})

describe('0016_error_groups over the earlier migrations', () => {
  const count = async (table: string) =>
    (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n as number

  it('adds error_reports to the project_settings rows that exist, as on, and an empty error_groups table', async () => {
    await migrateBefore('0016')
    expect((await columns('project_settings')).map((c) => c.name)).not.toContain('error_reports')
    await db.batch([
      db.prepare("INSERT INTO project_settings (app_id, name, feedback_enabled) VALUES ('old-on', 'Old', 1)"),
      db.prepare("INSERT INTO project_settings (app_id, name, feedback_enabled) VALUES ('old-off', NULL, 0)"),
    ])
    const before = { releases: await count('releases'), stats: await count('stats'), usage: await count('usage') }
    expect(await tables()).not.toContain('error_groups')
    await migrateBefore('0017')
    expect(await tables()).toContain('error_groups')
    expect({ releases: await count('releases'), stats: await count('stats'), usage: await count('usage') }).toEqual(
      before,
    )
    const { results } = await db
      .prepare(
        "SELECT app_id, name, feedback_enabled, error_reports FROM project_settings WHERE app_id LIKE 'old-%' ORDER BY app_id",
      )
      .all()
    expect(results).toEqual([
      { app_id: 'old-off', name: null, feedback_enabled: 0, error_reports: 1 },
      { app_id: 'old-on', name: 'Old', feedback_enabled: 1, error_reports: 1 },
    ])
    expect((await columns('project_settings')).find((c) => c.name === 'error_reports')).toEqual({
      name: 'error_reports',
      notnull: 1,
      dflt_value: '1',
    })
    expect(await count('error_groups')).toBe(0)
    expect(await columns('error_groups')).toEqual([
      { name: 'release_id', notnull: 1, dflt_value: null },
      { name: 'key', notnull: 1, dflt_value: null },
      { name: 'top', notnull: 1, dflt_value: null },
      { name: 'sample', notnull: 1, dflt_value: null },
      { name: 'reports', notnull: 1, dflt_value: null },
      { name: 'failed', notnull: 1, dflt_value: null },
      { name: 'err', notnull: 1, dflt_value: null },
      { name: 'first_day', notnull: 1, dflt_value: null },
      { name: 'last_day', notnull: 1, dflt_value: null },
    ])
  })

  it('keeps one row per release and key, and applies again with no effect', async () => {
    const row = (sample: string) =>
      db
        .prepare("INSERT INTO error_groups VALUES ('rel-1', '1.2.3', 1, ?, 1, 0, 0, '2026-12-01', '2026-12-01')")
        .bind(sample)
    await row('1.2.3').run()
    await expect(row('1.2.3.4').run()).rejects.toThrow(/UNIQUE constraint failed: error_groups\./)
    await migrateBefore('0017')
    expect(await count('error_groups')).toBe(1)
  })
})

describe('0017_assets over the earlier migrations', () => {
  const count = async (table: string) =>
    (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n as number

  it('adds an empty asset_objects table with its two columns and keeps the rows that exist', async () => {
    await migrateBefore('0017')
    const before = {
      releases: await count('releases'),
      audit: await count('audit'),
      source_maps: await count('source_maps'),
    }
    expect(await tables()).not.toContain('asset_objects')
    await migrateBefore('0018')
    expect(await tables()).toContain('asset_objects')
    expect({
      releases: await count('releases'),
      audit: await count('audit'),
      source_maps: await count('source_maps'),
    }).toEqual(before)
    expect(await count('asset_objects')).toBe(0)
    expect((await columns('asset_objects')).map(({ name, notnull }) => ({ name, notnull }))).toEqual([
      { name: 'sha256', notnull: 1 },
      { name: 'size', notnull: 1 },
    ])
  })

  it('keeps one row per hash and applies again with no effect', async () => {
    const row = (size: number) => db.prepare('INSERT INTO asset_objects VALUES (?, ?)').bind('a'.repeat(64), size)
    await row(10).run()
    await expect(row(11).run()).rejects.toThrow(/UNIQUE constraint failed: asset_objects\./)
    await migrateBefore('0018')
    expect(await count('asset_objects')).toBe(1)
  })
})

describe('0018_items_severity over the earlier migrations', () => {
  const indexes = async () =>
    (
      await db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'items'")
        .all<{ name: string }>()
    ).results.map((r) => r.name)

  it('adds the index for the inbox lists and applies again with no effect', async () => {
    await migrateBefore('0018')
    expect(await indexes()).not.toContain('items_state_severity')
    await migrateBefore('0019')
    expect(await indexes()).toContain('items_state_severity')
    await migrateBefore('0019')
    expect(await indexes()).toContain('items_state_severity')
  })
})

describe('0019_binary_channels over the earlier migrations', () => {
  const count = async (table: string) =>
    (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n as number

  it('copies each registered build into binary_channels and leaves launched-only rows out', async () => {
    await migrateBefore('0019')
    const insert = (version: string, extra: string) =>
      db
        .prepare(
          `INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq, ${extra.split('|')[0]})
           VALUES ('chan-app', 'ios', ?, ?, '2026-12-01T00:00:00.000Z', 3, ${extra.split('|')[1]})`,
        )
        .bind('a'.repeat(64), version)
    await db.batch([
      insert('1.0.0', 'launched|1'),
      insert(
        '2.0.0',
        `launched, registered_at, bundle_sha256, registered_channel, registered_commit, registration_id|0, '2026-12-02T00:00:00.000Z', '${'b'.repeat(64)}', 'beta', '${'c'.repeat(40)}', 'reg1'`,
      ),
    ])
    await migrateBefore()
    expect(await tables()).toContain('binary_channels')
    expect(await count("binaries WHERE app_id = 'chan-app'")).toBe(2)
    expect(
      (await db.prepare("SELECT * FROM binary_channels WHERE app_id = 'chan-app'").all<Record<string, unknown>>())
        .results,
    ).toEqual([
      {
        app_id: 'chan-app',
        platform: 'ios',
        framework_id: 'a'.repeat(64),
        binary_version: '2.0.0',
        channel: 'beta',
        bundle_sha256: 'b'.repeat(64),
        registered_at: '2026-12-02T00:00:00.000Z',
        registered_commit: 'c'.repeat(40),
        registration_id: 'reg1',
      },
    ])
  })

  it('keeps one row per build and channel', async () => {
    const row = (channel: string) =>
      db
        .prepare(
          "INSERT INTO binary_channels VALUES ('chan-app', 'ios', ?, '2.0.0', ?, ?, '2026-12-03T00:00:00.000Z', NULL, 'r')",
        )
        .bind('a'.repeat(64), channel, 'b'.repeat(64))
    await row('production').run()
    await expect(row('production').run()).rejects.toThrow(/UNIQUE constraint failed: binary_channels\./)
    await migrateBefore()
    expect(await count("binary_channels WHERE app_id = 'chan-app'")).toBe(2)
  })
})

describe('0020_items_open_indexes over the earlier migrations', () => {
  const indexes = async () =>
    (
      await db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'items'")
        .all<{ name: string }>()
    ).results.map((r) => r.name)

  // The 0019 cases above already applied everything, so this one checks what the full set leaves and a second apply.
  it('adds the two indexes for the open item reads, keeps the old ones, and applies again with no effect', async () => {
    await migrateBefore()
    expect(await indexes()).toEqual(expect.arrayContaining(['items_state', 'items_state_severity']))
    expect(await indexes()).toEqual(expect.arrayContaining(['items_state_kind', 'items_notify']))
    await migrateBefore()
    expect(await indexes()).toContain('items_notify')
  })
})

describe('0021_notify over the earlier migrations', () => {
  const NOTIFY_TABLES = [
    'notifier_tokens',
    'notify_batches',
    'notify_credentials',
    'notify_deliveries',
    'notify_events',
    'notify_install_failures',
    'notify_installs',
    'notify_messages',
    'notify_preferences',
    'notify_runs',
    'notify_schedules',
    'notify_secrets_check',
    'notify_throttles',
    'notify_triggers',
    'notify_user_keys',
    'notify_users',
    'notify_webhooks',
    'notify_workflow_heads',
    'notify_workflows',
  ]

  const count = async (table: string) =>
    (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n

  it('adds the notification tables and indexes, and nothing else', async () => {
    await migrateBefore()
    expect(await tables()).toEqual(expect.arrayContaining(NOTIFY_TABLES))
    const file = env.TEST_MIGRATIONS.find((m) => m.name.startsWith('0021_'))
    expect(file?.name).toBe('0021_notify.sql')
    // Every statement creates one of the new tables, or an index on one: no ALTER, no DROP, no rebuild.
    // D1 hands over one query per statement and the Bun target one per file, so both are cut at the semicolons here.
    const statements = (file?.queries ?? [])
      .join(';\n')
      .replace(/--.*$/gm, '')
      .split(';')
      .map((query) => query.trim())
      .filter(Boolean)
    expect(statements.length).toBeGreaterThan(NOTIFY_TABLES.length)
    for (const statement of statements) {
      expect(statement, statement).toMatch(/^CREATE (UNIQUE )?(TABLE|INDEX) (notify_\w+|notifier_tokens)\b/)
    }
    const indexed = statements.filter((statement) => /^CREATE (UNIQUE )?INDEX/.test(statement))
    for (const statement of indexed) expect(statement, statement).toMatch(/ ON (notify_\w+|notifier_tokens) \(/)
  })

  it('leaves tokens as it was: its role check still allows only viewer and releaser', async () => {
    await migrateBefore()
    expect((await columns('tokens')).map((c) => c.name)).toEqual([
      'id',
      'hash',
      'kind',
      'user_id',
      'role',
      'label',
      'created_by',
      'created_at',
      'last_used_at',
      'revoked_at',
    ])
    const sql = await db.prepare("SELECT sql FROM sqlite_master WHERE name = 'tokens'").first<string>('sql')
    expect(sql).toContain("role IN ('viewer','releaser')")
    expect(sql).not.toContain('notifier')
  })

  it('keeps one row per token and one per install, and the token index stops a second install on a token', async () => {
    await migrateBefore()
    const install = (id: string, token: string) =>
      db
        .prepare(
          `INSERT INTO notify_installs (install_id, app_id, platform, framework, sdk_version, provider, device_token,
             secret_hash, permission, created_at, updated_at)
           VALUES (?, 'mig-app', 'ios', 'nitro-ui', '1', 'apns', ?, 'h', 'granted', 'x', 'x')`,
        )
        .bind(id, token)
    await install('i1', 't1').run()
    await expect(install('i2', 't1').run()).rejects.toThrow(/UNIQUE constraint failed/)
    await install('i3', 't3').run()
    // Applying the migrations again changes nothing.
    await migrateBefore()
    expect(await count("notify_installs WHERE app_id = 'mig-app'")).toBe(2)
    await db.prepare("INSERT INTO notifier_tokens (token_id) VALUES ('tok')").run()
    await expect(db.prepare("INSERT INTO notifier_tokens (token_id) VALUES ('tok')").run()).rejects.toThrow(
      /UNIQUE constraint failed/,
    )
  })
})

describe('0022_ship over the earlier migrations', () => {
  it('adds the build number counter and the store upload records, and nothing else', async () => {
    await migrateBefore()
    expect(await tables()).toEqual(expect.arrayContaining(['build_numbers', 'store_uploads']))
    const file = env.TEST_MIGRATIONS.find((m) => m.name.startsWith('0022_'))
    expect(file?.name).toBe('0022_ship.sql')
    // Every statement creates one of the two tables, or an index on one: no ALTER, no DROP, no rebuild.
    const statements = (file?.queries ?? [])
      .join(';\n')
      .replace(/--.*$/gm, '')
      .split(';')
      .map((query) => query.trim())
      .filter(Boolean)
    expect(statements.length).toBeGreaterThanOrEqual(3)
    for (const statement of statements) {
      expect(statement, statement).toMatch(/^CREATE (TABLE (build_numbers|store_uploads)|INDEX \w+ ON store_uploads) /)
    }
  })

  it('keys the counter by app and platform, and numbers uploads in order with a unique id', async () => {
    await migrateBefore()
    const counter = (app: string, platform: string) =>
      db
        .prepare("INSERT INTO build_numbers (app_id, platform, last, updated_at) VALUES (?, ?, 5, 'x')")
        .bind(app, platform)
    await counter('ship-app', 'ios').run()
    await counter('ship-app', 'android').run()
    await expect(counter('ship-app', 'ios').run()).rejects.toThrow(/UNIQUE constraint failed/)
    const upload = (id: string, store = 'app_store', state = 'uploading') =>
      db
        .prepare(
          `INSERT INTO store_uploads (id, app_id, platform, binary_version, build_number, channel, store, state,
             artifact_sha256, artifact_size, actor, started_at, updated_at)
           VALUES (?, 'ship-app', 'ios', '1.0.0/5', 5, 'production', ?, ?, 'h', 1, 'admin-token', 'x', 'x')`,
        )
        .bind(id, store, state)
    await upload('u1').run()
    await upload('u2').run()
    await expect(upload('u1').run()).rejects.toThrow(/UNIQUE constraint failed/)
    await expect(upload('u3', 'galaxy').run()).rejects.toThrow(/CHECK constraint failed/)
    await expect(upload('u4', 'play', 'done').run()).rejects.toThrow(/CHECK constraint failed/)
    const { results } = await db
      .prepare("SELECT id, forced, store_ref FROM store_uploads WHERE app_id = 'ship-app' ORDER BY seq")
      .all<{ id: string; forced: number; store_ref: string | null }>()
    expect(results).toEqual([
      { id: 'u1', forced: 0, store_ref: null },
      { id: 'u2', forced: 0, store_ref: null },
    ])
    const plan = await db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT * FROM store_uploads WHERE app_id = 'a' AND platform = 'ios' ORDER BY seq DESC",
      )
      .all<{ detail: string }>()
    expect(plan.results.map((r) => r.detail).join(' ')).toContain('store_uploads_app')
    // Applying the migrations again changes nothing.
    await migrateBefore()
    expect((await db.prepare('SELECT COUNT(*) AS n FROM store_uploads').first<{ n: number }>())?.n).toBe(2)
  })
})

describe('0023_item_counters over existing items', () => {
  it('seeds each app with its highest number, then follows every insert, and never goes down', async () => {
    await migrateBefore('0023')
    const item = (app: string, number: number, fingerprint: string) =>
      db
        .prepare(
          `INSERT INTO items (app_id, number, kind, severity, fingerprint, title, first_at, last_at)
           VALUES (?, ?, 'failure_rate', 'alert', ?, 'x', 'now', 'now')`,
        )
        .bind(app, number, fingerprint)
    await db.batch([item('counted', 1, 'f1'), item('counted', 4, 'f4'), item('other', 2, 'f2')])
    await migrateBefore()
    const last = async (app: string) =>
      (await db.prepare('SELECT last FROM item_counters WHERE app_id = ?').bind(app).first<{ last: number }>())?.last
    expect([await last('counted'), await last('other')]).toEqual([4, 2])
    await item('counted', 5, 'f5').run()
    expect(await last('counted')).toBe(5)
    await db.prepare("DELETE FROM items WHERE app_id = 'counted'").run()
    expect(await last('counted')).toBe(5)
    await item('new-app', 1, 'f6').run()
    expect(await last('new-app')).toBe(1)
  })
})

describe('0024_launch_budgets over existing builds and counts', () => {
  const usage = async (key: string) =>
    (
      await db
        .prepare("SELECT value FROM usage WHERE day = date('now') AND key = ?")
        .bind(key)
        .first<{ value: number }>()
    )?.value ?? 0
  const binary = (version: string, launched = 1) =>
    db
      .prepare(
        `INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq, launched)
         VALUES ('budget-app', 'ios', ?, ?, '2026-12-01T00:00:00.000Z', 0, ?)`,
      )
      .bind('a'.repeat(64), version, launched)
  const stat = (releaseId: string, event: string, count = 1) =>
    db
      .prepare(
        `INSERT INTO stats (release_id, day, event, reason, count) VALUES (?, '2026-12-01', ?, '', ?)
         ON CONFLICT (release_id, day, event, reason) DO UPDATE SET count = count + excluded.count`,
      )
      .bind(releaseId, event, count)

  it('counts each new binaries row and new embedded stats row under today, and no upsert that updates', async () => {
    // The earlier cases applied every migration, so the triggers exist. Counts are compared as changes.
    await migrateBefore()
    const start = [await usage('new:binaries'), await usage('new:embedded')]
    const grown = async () => [(await usage('new:binaries')) - start[0]!, (await usage('new:embedded')) - start[1]!]

    await binary('1.0.0', 0).run()
    expect(await grown()).toEqual([1, 0])
    // An upsert that updates an existing row fires no insert trigger.
    await db
      .prepare(
        `INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq, launched)
         VALUES ('budget-app', 'ios', ?, '1.0.0', 'now', 0, 1)
         ON CONFLICT (app_id, platform, framework_id, binary_version) DO UPDATE SET launched = 1`,
      )
      .bind('a'.repeat(64))
      .run()
    expect(await grown()).toEqual([1, 0])

    await stat('embedded:one', 'active').run()
    await stat('embedded:one', 'launch').run()
    await stat('embedded:one', 'active').run()
    expect(await grown()).toEqual([1, 2])
    // A row for a real release is not an embedded row.
    await stat('0197d4a2-0000-7000-8000-000000000001', 'active').run()
    expect(await grown()).toEqual([1, 2])
  })

  it('counts a `torq binaries register` insert and does not refuse it, whatever the budget', async () => {
    await db.prepare("INSERT INTO settings (key, value) VALUES ('launch_new_binaries', '1')").run()
    const before = await usage('new:binaries')
    expect(before).toBeGreaterThanOrEqual(1)
    // The budget is spent. A registration (an insert of its own, not the launch statement) is still written.
    await binary('2.0.0', 0).run()
    await binary('2.0.1', 0).run()
    expect(await usage('new:binaries')).toBe(before + 2)
    await db.prepare("DELETE FROM settings WHERE key = 'launch_new_binaries'").run()
  })
})
