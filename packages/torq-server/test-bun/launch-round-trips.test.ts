// How many database round trips a launch waits for. Every D1 call is counted by its depth: a call that starts after
// another has finished is one round trip deeper, and calls that start together share a depth. Each call takes a few
// milliseconds, so calls that a handler starts together overlap and calls it starts after an await do not. The deepest
// call is the number of round trips the device waits for, as a Worker far from D1's primary sees it.
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, test } from 'bun:test'
import { createD1 } from '../src/adapters/d1-sqlite'
import { handleLaunch } from '../src/launch'
import { MIGRATIONS } from './helpers'

const DELAY_MS = 5

function setup() {
  const db = new Database(':memory:')
  for (const name of readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith('.sql'))
    .sort()) {
    db.exec(readFileSync(`${MIGRATIONS}/${name}`, 'utf8'))
  }
  const real = createD1(db)
  let finished = 0
  let deepest = 0
  const track = async <T>(run: () => Promise<T>): Promise<T> => {
    const depth = finished + 1
    deepest = Math.max(deepest, depth)
    await new Promise((resolve) => setTimeout(resolve, DELAY_MS))
    try {
      return await run()
    } finally {
      finished = Math.max(finished, depth)
    }
  }
  const slow = new Proxy(real, {
    get(target, prop) {
      if (prop === 'batch') {
        return (statements: { __real: unknown }[]) =>
          track(() => (target as unknown as D1Database).batch(statements.map((s) => s.__real) as never))
      }
      if (prop !== 'prepare') return Reflect.get(target, prop)
      return (sql: string) => {
        const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
          new Proxy(statement, {
            get(inner, key) {
              if (key === '__real') return inner
              if (key === 'bind') return (...values: unknown[]) => wrap(inner.bind(...values))
              if (key === 'all' || key === 'run' || key === 'first') {
                return (...args: unknown[]) =>
                  track(() => (inner as never as Record<string, (...a: unknown[]) => Promise<unknown>>)[key]!(...args))
              }
              return Reflect.get(inner, key)
            },
          })
        return wrap((target as unknown as D1Database).prepare(sql))
      }
    },
  }) as unknown as D1Database
  const releaseId = crypto.randomUUID()
  db.query(
    `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature, bundle_sha256, bundle_size,
       rollout_percent, enabled, paused, message, created_at)
     VALUES (?, 'app', 'ios', 'production', ?, '{}', 's', ?, 1, 100, 1, 0, NULL, 'x')`,
  ).run(releaseId, 'a'.repeat(64), 'b'.repeat(64))
  const env = { DB: slow, ERRORS_IP_LIMIT: { limit: async () => ({ success: true }) } } as never
  return {
    db,
    releaseId,
    /** Sends one launch and returns its answer and the round trips it waited for. */
    async launch(events: unknown[], binaryVersion = '1.0.0') {
      finished = 0
      deepest = 0
      const body = JSON.stringify({
        appId: 'app',
        platform: 'ios',
        channel: 'production',
        installId: crypto.randomUUID(),
        binaryVersion,
        frameworkId: 'a'.repeat(64),
        currentUpdateId: releaseId,
        failedUpdateIds: [],
        events,
      })
      const response = await handleLaunch(env, new Request('https://torq.test/v1/launch', { method: 'POST', body }))
      return { answer: (await response.json()) as Record<string, unknown>, roundTrips: deepest }
    },
  }
}

describe('a launch waits for as few database round trips as it can', () => {
  test('no events: the reads and the binary write go together', async () => {
    const t = setup()
    const { answer, roundTrips } = await t.launch([])
    expect(answer.eventsAccepted).toBe(true)
    expect(roundTrips).toBe(1)
    expect(t.db.query('SELECT COUNT(*) AS n FROM binaries').get()).toEqual({ n: 1 })
  })

  test('one event for a known release: the reads, then the stats write', async () => {
    const t = setup()
    const event = { id: crypto.randomUUID(), type: 'active', updateId: t.releaseId, day: '2026-12-18' }
    const { answer, roundTrips } = await t.launch([event])
    expect(answer.eventsAccepted).toBe(true)
    expect(roundTrips).toBe(2)
    expect(t.db.query('SELECT COUNT(*) AS n FROM stats').get()).toEqual({ n: 1 })
  })

  test('an event for an unknown release writes no stats, so nothing waits for a second trip', async () => {
    const t = setup()
    const event = { id: crypto.randomUUID(), type: 'active', updateId: crypto.randomUUID(), day: '2026-12-18' }
    const { answer, roundTrips } = await t.launch([event])
    expect(answer.eventsDropped).toBe(1)
    expect(roundTrips).toBe(1)
  })

  test('an event for the embedded bundle needs no known-ids read', async () => {
    const t = setup()
    const event = { id: crypto.randomUUID(), type: 'active', updateId: 'embedded', day: '2026-12-18' }
    const { roundTrips } = await t.launch([event])
    expect(roundTrips).toBe(2)
  })
})
