import { describe, expect, test } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { RETENTION_ROWS } from '../../src/notifications/retention'
import { rawDb, startPush } from './helpers'

const DAY = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()

const TABLES = [
  'notify_messages',
  'notify_deliveries',
  'notify_runs',
  'notify_triggers',
  'notify_events',
  'notify_throttles',
] as const

const total = (db: Database): number =>
  TABLES.reduce((sum, table) => sum + (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, 0)
const count = (db: Database, sql: string, ...binds: string[]): number =>
  (db.query(`SELECT COUNT(*) AS n FROM (${sql})`).get(...binds) as { n: number }).n

/** A message with `deliveries` deliveries, created at `created`. */
function message(
  db: Database,
  id: string,
  channel: 'push' | 'inbox',
  created: string,
  deliveries = 1,
  run = 'r',
): void {
  db.query(
    `INSERT INTO notify_messages (id, run_id, app_id, workflow_key, channel, recipient, status, created_at, updated_at)
     VALUES (?1, ?2, 'shop', 'w', ?3, 'u:a', 'sent', ?4, ?4)`,
  ).run(id, run, channel, created)
  for (let n = 0; n < deliveries; n++) {
    db.query(
      `INSERT INTO notify_deliveries (message_id, install_id, provider, status) VALUES (?, ?, 'apns', 'sent')`,
    ).run(id, `${id}-install-${n}`)
  }
}

function run(db: Database, id: string, state: string, created: string, trigger = 't'): void {
  db.query(
    `INSERT INTO notify_runs (id, trigger_id, app_id, workflow_key, version, recipient, state, created_at, updated_at)
     VALUES (?1, ?2, 'shop', 'w', 1, 'u:a', ?3, ?4, ?4)`,
  ).run(id, trigger, state, created)
}

function trigger(db: Database, id: string, status: string, created: string): void {
  db.query(
    `INSERT INTO notify_triggers (id, app_id, workflow_key, version, status, actor, created_at, idempotency_key)
     VALUES (?1, 'shop', 'w', 1, ?2, 'admin', ?3, ?1)`,
  ).run(id, status, created)
}

describe('retention', () => {
  test('after the day changes, expired rows go 500 at a time and newer rows stay', async () => {
    const { engine, config } = await startPush()
    const db = rawDb(config)
    const day0 = new Date('2027-03-01T10:00:00.000Z')
    // The first slice of a server runs the day's pass, which finds nothing.
    await engine.slice(day0)

    const day1 = new Date(day0.getTime() + DAY)
    const old = (days: number) => iso(day1.getTime() - days * DAY - 1000)
    const recent = (days: number) => iso(day1.getTime() - days * DAY + 1000)
    db.transaction(() => {
      // 1,200 push messages with 2 deliveries each, past 30 days; 20 younger ones.
      for (let n = 0; n < 1200; n++) message(db, `old-push-${String(n).padStart(4, '0')}`, 'push', old(30), 2)
      for (let n = 0; n < 20; n++) message(db, `new-push-${n}`, 'push', recent(30), 2)
      // Inbox messages: 100 days old goes, 60 days old stays (a push that old would have gone).
      for (let n = 0; n < 30; n++) message(db, `old-inbox-${n}`, 'inbox', old(90), 0)
      for (let n = 0; n < 30; n++) message(db, `mid-inbox-${n}`, 'inbox', iso(day1.getTime() - 60 * DAY), 0)
      // Runs: finished ones past 30 days go; a waiting one and a recent one stay.
      for (let n = 0; n < 300; n++) run(db, `old-run-${n}`, n % 2 === 0 ? 'done' : 'failed', old(30), 'old-trigger')
      run(db, 'waiting-run', 'waiting', old(40), 'held-trigger')
      run(db, 'new-run', 'done', recent(30), 'new-trigger')
      // Triggers: old ones with no run go; one a run still reads and a new one stay.
      for (let n = 0; n < 50; n++) trigger(db, `old-trigger-${n}`, 'ready', old(30))
      trigger(db, 'held-trigger', 'ready', old(40))
      trigger(db, 'new-trigger', 'ready', recent(30))
      // The outbox: finished events past 30 days go, waiting ones stay. The waiting one is due tomorrow, so no slice
      // sends it: a send would be a real request to the webhook's address, which can take the test's whole 5 seconds.
      db.query(
        `INSERT INTO notify_webhooks (id, app_id, url, secret, events, created_by, created_at) VALUES ('hook', 'shop', 'https://h.example.com', 's', '[]', 'admin', ?)`,
      ).run(old(40))
      for (let n = 0; n < 40; n++) {
        db.query(
          `INSERT INTO notify_events (id, webhook_id, type, payload, sent_at) VALUES (?, 'hook', 'message.sent', '{}', ?)`,
        ).run(`old-event-${n}`, old(30))
      }
      db.query(
        `INSERT INTO notify_events (id, webhook_id, type, payload, sent_at) VALUES ('new-event', 'hook', 'message.sent', '{}', ?)`,
      ).run(recent(30))
      db.query(
        `INSERT INTO notify_events (id, webhook_id, type, payload, next_at) VALUES ('waiting-event', 'hook', 'message.sent', '{}', ?)`,
      ).run(iso(day1.getTime() + DAY))
      // Throttle windows: a 31-day window may still count at 31 days, so rows go at 32.
      db.query(
        `INSERT INTO notify_throttles (app_id, workflow_key, recipient, throttle_key, window_start, count) VALUES ('shop', 'w', 'u:a', 'old', ?, 1)`,
      ).run(old(32))
      db.query(
        `INSERT INTO notify_throttles (app_id, workflow_key, recipient, throttle_key, window_start, count) VALUES ('shop', 'w', 'u:a', 'new', ?, 1)`,
      ).run(recent(32))
    })()

    const before = total(db)
    let last = before
    const steps: number[] = []
    for (let slice = 0; slice < 40; slice++) {
      await engine.slice(day1)
      const now = total(db)
      steps.push(last - now)
      last = now
      if (steps.at(-1) === 0) break
    }
    // No slice deleted more than 500 rows, and the work took several.
    expect(Math.max(...steps)).toBeLessThanOrEqual(RETENTION_ROWS)
    expect(steps.filter((deleted) => deleted > 0).length).toBeGreaterThan(5)
    expect(steps.at(-1)).toBe(0)

    expect(count(db, "SELECT id FROM notify_messages WHERE id LIKE 'old-push-%'")).toBe(0)
    expect(count(db, "SELECT id FROM notify_messages WHERE id LIKE 'new-push-%'")).toBe(20)
    expect(count(db, "SELECT message_id FROM notify_deliveries WHERE message_id LIKE 'old-push-%'")).toBe(0)
    expect(count(db, "SELECT message_id FROM notify_deliveries WHERE message_id LIKE 'new-push-%'")).toBe(40)
    expect(count(db, "SELECT id FROM notify_messages WHERE id LIKE 'old-inbox-%'")).toBe(0)
    expect(count(db, "SELECT id FROM notify_messages WHERE id LIKE 'mid-inbox-%'")).toBe(30)
    expect(count(db, "SELECT id FROM notify_runs WHERE id LIKE 'old-run-%'")).toBe(0)
    expect(count(db, "SELECT id FROM notify_runs WHERE id IN ('waiting-run', 'new-run')")).toBe(2)
    expect(count(db, "SELECT id FROM notify_triggers WHERE id LIKE 'old-trigger-%'")).toBe(0)
    expect(
      (db.query('SELECT id FROM notify_triggers ORDER BY id').all() as { id: string }[]).map((row) => row.id),
    ).toEqual(['held-trigger', 'new-trigger'])
    expect(
      (db.query('SELECT id FROM notify_events ORDER BY id').all() as { id: string }[]).map((row) => row.id),
    ).toEqual(['new-event', 'waiting-event'])
    expect(
      (db.query('SELECT throttle_key FROM notify_throttles').all() as { throttle_key: string }[]).map(
        (row) => row.throttle_key,
      ),
    ).toEqual(['new'])
  })

  test('a pass runs once a day: rows that expire later wait for the next UTC day', async () => {
    const { engine, config } = await startPush()
    const db = rawDb(config)
    const day0 = new Date('2027-03-01T10:00:00.000Z')
    await engine.slice(day0)
    message(db, 'late', 'push', iso(day0.getTime() - 31 * DAY))
    // Later the same day nothing is looked at again.
    await engine.slice(new Date('2027-03-01T23:59:00.000Z'))
    expect(count(db, "SELECT id FROM notify_messages WHERE id = 'late'")).toBe(1)
    await engine.slice(new Date('2027-03-02T00:01:00.000Z'))
    expect(count(db, "SELECT id FROM notify_messages WHERE id = 'late'")).toBe(0)
  })

  test('a slice with no time left leaves the pass for the next one', async () => {
    let time = 0
    const { engine, config } = await startPush({ engine: { monotonic: () => (time += 10) } })
    const db = rawDb(config)
    const day = new Date('2027-03-01T10:00:00.000Z')
    message(db, 'late', 'push', iso(day.getTime() - 31 * DAY))
    // Every read of the clock is 10 ms later than the one before, so the 6 ms budget is gone at once.
    await engine.slice(day)
    expect(count(db, "SELECT id FROM notify_messages WHERE id = 'late'")).toBe(1)
  })
})
