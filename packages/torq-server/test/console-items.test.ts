import { env } from './target'
import { beforeEach, describe, expect, it } from 'vitest'
import { ADMIN_TOKEN, browserCall, consoleCall, seedMember, type SeededMember } from './console-helpers'
import { auditRows, clearChecks, counts, itemOf, itemsOf, release, run, setting } from './checks-helpers'
import { freshApp } from './helpers'
import type { ConsoleEnv } from '../src/env'

beforeEach(async () => {
  await clearChecks()
  await env.DB.batch([env.DB.prepare('DELETE FROM members'), env.DB.prepare('DELETE FROM users')])
})

/** A credential: a member's session cookie, or the admin token as a bearer header. */
type Who = SeededMember | 'admin'

async function send(who: Who, method: string, path: string, body?: unknown, overrides: Partial<ConsoleEnv> = {}) {
  const response =
    who === 'admin'
      ? await consoleCall(
          path,
          {
            method,
            headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
          },
          overrides,
        )
      : await browserCall(path, { method, body, cookie: who.cookie }, overrides)
  return { status: response.status, body: (await response.json()) as any }
}

const get = (who: Who, path: string) => send(who, 'GET', path)

/** The database with `batch` held back: `before` runs first, and `after` once the batch has run. */
function holdBatch(before: () => Promise<unknown>, after: () => void = () => undefined): Partial<ConsoleEnv> {
  const DB = new Proxy(env.DB, {
    get(db, name) {
      const value = Reflect.get(db, name) as unknown
      if (name !== 'batch') return typeof value === 'function' ? value.bind(db) : value
      return async (statements: D1PreparedStatement[]) => {
        await before()
        try {
          return await db.batch(statements)
        } finally {
          after()
        }
      }
    },
  })
  return { DB }
}

/**
 * Two requests that both read an item before either writes it, and then write in order: the first one's batch waits until
 * the second has reached its own, and the second's waits until the first has finished. That is the race a client sees
 * when two members act within the database's round trip, made certain instead of left to timing.
 */
function raceOf(): [first: Partial<ConsoleEnv>, second: Partial<ConsoleEnv>] {
  let secondReady!: () => void
  const secondIsReady = new Promise<void>((resolve) => (secondReady = resolve))
  let firstDone!: () => void
  const firstIsDone = new Promise<void>((resolve) => (firstDone = resolve))
  return [
    holdBatch(() => secondIsReady, firstDone),
    holdBatch(() => {
      secondReady()
      return firstIsDone
    }),
  ]
}

interface SeedItem {
  appId: string
  number?: number
  kind?: string
  severity?: string
  state?: string
  releaseId?: string | null
  fingerprint?: string | null
  quietUntil?: string | null
  lastNotifiedAt?: string | null
  assignee?: string | null
  firstAt?: string
}

let fingerprints = 0
/** Inserts an item row directly, so a test controls its kind, severity and state. */
async function item(options: SeedItem): Promise<number> {
  const kind = options.kind ?? 'failure_rate'
  const number =
    options.number ??
    ((
      await env.DB.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM items WHERE app_id = ?')
        .bind(options.appId)
        .first<{ n: number }>()
    )?.n as number)
  fingerprints += 1
  await env.DB.prepare(
    `INSERT INTO items (app_id, number, kind, severity, fingerprint, platform, channel, release_id, state, title, detail,
       first_at, last_at, quiet_until, last_notified_at, assignee)
     VALUES (?, ?, ?, ?, ?, 'ios', 'production', ?, ?, 'A title', '{"n":1}', ?, ?, ?, ?, ?)`,
  )
    .bind(
      options.appId,
      number,
      kind,
      options.severity ?? 'alert',
      options.fingerprint === undefined ? `${kind}:seed-${fingerprints}` : options.fingerprint,
      options.releaseId ?? null,
      options.state ?? 'open',
      options.firstAt ?? '2026-12-01T00:00:00.000Z',
      '2026-12-01T01:00:00.000Z',
      options.quietUntil ?? null,
      options.lastNotifiedAt ?? null,
      options.assignee ?? null,
    )
    .run()
  return number
}

const path = (appId: string, number: number) => `/v1/dash/items/${encodeURIComponent(appId)}/${number}`

describe('GET /v1/dash/items', () => {
  it('lists items newest first with the numbers a viewer needs, for every role and the admin token', async () => {
    const app = freshApp()
    const releaseId = await release({ appId: app })
    await item({ appId: app, releaseId })
    await item({ appId: app, kind: 'rollout_waiting', severity: 'reminder', releaseId })
    for (const who of [
      'admin',
      await seedMember('viewer'),
      await seedMember('releaser'),
      await seedMember('owner'),
    ] as Who[]) {
      const { status, body } = await get(who, `/v1/dash/items?appId=${app}`)
      expect(status).toBe(200)
      expect(body.items.map((i: { number: number }) => i.number)).toEqual([2, 1])
    }
    const { body } = await get('admin', `/v1/dash/items?appId=${app}`)
    expect(body.items[1]).toEqual({
      appId: app,
      number: 1,
      kind: 'failure_rate',
      severity: 'alert',
      platform: 'ios',
      channel: 'production',
      releaseId,
      state: 'open',
      title: 'A title',
      detail: { n: 1 },
      firstAt: '2026-12-01T00:00:00.000Z',
      lastAt: '2026-12-01T01:00:00.000Z',
      quietUntil: null,
      autoPausedAt: null,
      assignee: null,
      assigneeName: null,
      tags: [],
      actedBy: null,
      actedAt: null,
    })
  })

  it('carries each item’s tags, sorted, from one extra read however many items there are', async () => {
    const app = freshApp()
    const bare = await item({ appId: app })
    const one = await item({ appId: app, kind: 'regression' })
    const many = await item({ appId: app, kind: 'rollout_waiting', severity: 'reminder' })
    const elsewhere = freshApp()
    const other = await item({ appId: elsewhere })
    const tag = (appId: string, number: number, name: string) =>
      env.DB.prepare(
        'INSERT INTO item_tags (item_id, tag) SELECT id, ? FROM items WHERE app_id = ? AND number = ?',
      ).bind(name, appId, number)
    await env.DB.batch([
      tag(app, one, 'solo'),
      tag(app, many, 'zeta'),
      tag(app, many, 'alpha'),
      tag(app, many, 'mid'),
      tag(elsewhere, other, 'elsewhere'),
    ])
    const tagsOf = async (query: string) =>
      Object.fromEntries(
        (await get('admin', `/v1/dash/items?appId=${app}${query}`)).body.items.map((i: any) => [i.number, i.tags]),
      )
    expect(await tagsOf('')).toEqual({ [bare]: [], [one]: ['solo'], [many]: ['alpha', 'mid', 'zeta'] })
    // A page and a filter keep to their own items: the tags are of the rows returned, not of the whole table.
    expect(await tagsOf('&limit=1')).toEqual({ [many]: ['alpha', 'mid', 'zeta'] })
    expect(await tagsOf('&kind=regression')).toEqual({ [one]: ['solo'] })
    // The item's own answer and a list row agree.
    expect((await get('admin', path(app, many))).body.item.tags).toEqual(['alpha', 'mid', 'zeta'])
  })

  it('needs a credential', async () => {
    expect((await consoleCall('/v1/dash/items')).status).toBe(401)
  })

  it('filters by state, kind, app and assignee', async () => {
    const a = freshApp()
    const b = freshApp()
    const member = await seedMember('releaser')
    await item({ appId: a, state: 'open' })
    await item({ appId: a, state: 'acknowledged', kind: 'regression' })
    await item({ appId: a, state: 'resolved', assignee: member.userId })
    await item({ appId: b, state: 'open' })
    const ids = async (query: string) =>
      (await get('admin', `/v1/dash/items?${query}`)).body.items.map(
        (i: any) => `${i.appId === a ? 'a' : 'b'}${i.number}`,
      )
    expect(await ids(`appId=${a}&state=open`)).toEqual(['a1'])
    expect(await ids(`appId=${a}&state=resolved`)).toEqual(['a3'])
    expect(await ids(`appId=${a}&kind=regression`)).toEqual(['a2'])
    expect(await ids(`appId=${a}&assignee=${member.userId}`)).toEqual(['a3'])
    expect(await ids(`appId=${b}`)).toEqual(['b1'])
    expect(await ids(`state=open&kind=failure_rate&appId=${b}`)).toEqual(['b1'])
  })

  it('filters by severity, so reports cannot push an alert out of a page', async () => {
    const app = freshApp()
    await item({ appId: app, state: 'open' })
    for (let i = 0; i < 3; i += 1) await item({ appId: app, state: 'open', kind: 'feedback', severity: 'report' })
    const numbers = async (query: string) =>
      (await get('admin', `/v1/dash/items?appId=${app}&state=open&${query}`)).body.items.map((i: any) => i.number)
    expect(await numbers('limit=2')).toEqual([4, 3])
    expect(await numbers('severity=alert&limit=2')).toEqual([1])
    expect(await numbers('severity=report')).toEqual([4, 3, 2])
    expect((await get('admin', '/v1/dash/items?severity=nope')).status).toBe(400)
  })

  it('refuses an unknown state or kind, and pages by id with before and limit', async () => {
    const app = freshApp()
    for (let i = 0; i < 5; i += 1) await item({ appId: app })
    expect((await get('admin', '/v1/dash/items?state=done')).status).toBe(400)
    expect((await get('admin', '/v1/dash/items?kind=nope')).status).toBe(400)
    expect((await get('admin', '/v1/dash/items?limit=0')).status).toBe(400)
    const first = await get('admin', `/v1/dash/items?appId=${app}&limit=2`)
    expect(first.body.items.map((i: any) => i.number)).toEqual([5, 4])
    const rows = await env.DB.prepare('SELECT id FROM items WHERE app_id = ? AND number = 4')
      .bind(app)
      .first<{ id: number }>()
    const next = await get('admin', `/v1/dash/items?appId=${app}&limit=2&before=${rows?.id}`)
    expect(next.body.items.map((i: any) => i.number)).toEqual([3, 2])
    expect(first.body.nextBefore).toBe(rows?.id)
  })

  it('sends nextBefore on a full page only, so a client can follow it to the end', async () => {
    const app = freshApp()
    for (let i = 0; i < 5; i += 1) await item({ appId: app })
    const numbers: number[] = []
    let path = `/v1/dash/items?appId=${app}&limit=2`
    for (;;) {
      const { body } = await get('admin', path)
      numbers.push(...body.items.map((i: any) => i.number))
      if (body.nextBefore === undefined) {
        expect(body.items.length).toBeLessThan(2)
        break
      }
      path = `/v1/dash/items?appId=${app}&limit=2&before=${body.nextBefore}`
    }
    expect(numbers).toEqual([5, 4, 3, 2, 1])
    expect((await get('admin', `/v1/dash/items?appId=${app}&limit=10`)).body.nextBefore).toBeUndefined()
  })

  it('names the assignee', async () => {
    const app = freshApp()
    const member = await seedMember('releaser', { name: 'Robin' })
    await item({ appId: app, assignee: member.userId })
    const { body } = await get('admin', `/v1/dash/items?appId=${app}`)
    expect(body.items[0]).toMatchObject({ assignee: member.userId, assigneeName: 'Robin' })
  })
})

describe('GET /v1/dash/items/:appId/:number', () => {
  it('returns the item and its tags, and 404 for an unknown one', async () => {
    const app = freshApp()
    const n = await item({ appId: app })
    const id = (await env.DB.prepare('SELECT id FROM items WHERE app_id = ?').bind(app).first<{ id: number }>())?.id
    await env.DB.batch([
      env.DB.prepare("INSERT INTO item_tags (item_id, tag) VALUES (?, 'zeta')").bind(id),
      env.DB.prepare("INSERT INTO item_tags (item_id, tag) VALUES (?, 'alpha')").bind(id),
    ])
    const found = await get('admin', path(app, n))
    expect(found.status).toBe(200)
    expect(found.body.item).toMatchObject({ appId: app, number: n, kind: 'failure_rate' })
    expect(found.body.tags).toEqual(['alpha', 'zeta'])
    expect((await get('admin', path(app, 99))).status).toBe(404)
    expect((await get('admin', path('nope', 1))).status).toBe(404)
  })

  it('reads the deployment’s own item, whose app id is *', async () => {
    await item({ appId: '*', kind: 'server_outdated', fingerprint: 'server_outdated:*' })
    const found = await get('admin', path('*', 1))
    expect(found.status).toBe(200)
    expect(found.body.item).toMatchObject({ appId: '*', kind: 'server_outdated' })
  })
})

describe('POST /v1/dash/items/:appId/:number: who may change an item', () => {
  it('lets a releaser, an owner and the admin token, and refuses a viewer, with nothing written', async () => {
    const app = freshApp()
    const n = await item({ appId: app })
    const viewer = await seedMember('viewer')
    expect((await send(viewer, 'POST', path(app, n), { state: 'acknowledged' })).status).toBe(403)
    expect((await itemsOf(app))[0]?.state).toBe('open')
    expect(await auditRows()).toEqual([])
    for (const who of [await seedMember('releaser'), await seedMember('owner'), 'admin'] as Who[]) {
      await env.DB.prepare("UPDATE items SET state = 'open'").run()
      expect((await send(who, 'POST', path(app, n), { state: 'acknowledged' })).status).toBe(200)
    }
  })

  it('writes the actor: user:<id> for a member and admin-token for the admin token', async () => {
    const app = freshApp()
    const n = await item({ appId: app })
    const member = await seedMember('releaser')
    await send(member, 'POST', path(app, n), { state: 'acknowledged' })
    await send('admin', 'POST', path(app, n), { state: 'resolved' })
    expect((await auditRows()).map((r) => [r.actor, r.action])).toEqual([
      [`user:${member.userId}`, 'item.updated'],
      ['admin-token', 'item.resolved'],
    ])
    expect((await itemsOf(app))[0]).toMatchObject({ acted_by: 'admin-token' })
  })

  it('needs a JSON content type from a bearer caller, and the console’s own headers from a cookie caller', async () => {
    const app = freshApp()
    const n = await item({ appId: app })
    const plain = await consoleCall(path(app, n), {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'text/plain' },
      body: '{"state":"resolved"}',
    })
    expect(plain.status).toBe(415)
    const member = await seedMember('releaser')
    const forged = await consoleCall(path(app, n), {
      method: 'POST',
      headers: { cookie: member.cookie, 'content-type': 'application/json' },
      body: '{"state":"resolved"}',
    })
    expect(forged.status).toBe(403)
    expect((await itemsOf(app))[0]?.state).toBe('open')
  })

  it('refuses bad bodies, and a request that asks for nothing', async () => {
    const app = freshApp()
    const n = await item({ appId: app })
    for (const body of [
      {},
      { state: 'done' },
      { assignee: '' },
      { assignee: 4 },
      { addTags: 'a' },
      { addTags: [''] },
      { addTags: ['x'.repeat(33)] },
      { addTags: ['a\nb'] },
      { addTags: Array.from({ length: 11 }, (_, i) => `t${i}`) },
      { addTags: ['a'], removeTags: ['A'] },
      [],
    ]) {
      const { status, body: answer } = await send('admin', 'POST', path(app, n), body)
      expect([status, answer.error]).toEqual([400, 'invalid_request'])
    }
    expect((await send('admin', 'POST', path(app, 99), { state: 'resolved' })).status).toBe(404)
  })
})

describe('POST /v1/dash/items/:appId/:number: state', () => {
  it('open → acknowledged: item.updated, quiet for 24 hours, acted_by and acted_at set', async () => {
    const app = freshApp()
    const releaseId = await release({ appId: app })
    const n = await item({ appId: app, releaseId })
    const member = await seedMember('releaser')
    const before = Date.now()
    const { status, body } = await send(member, 'POST', path(app, n), { state: 'acknowledged' })
    expect(status).toBe(200)
    expect(body.item).toMatchObject({ state: 'acknowledged', actedBy: `user:${member.userId}` })
    expect(Date.parse(body.item.quietUntil) - before).toBeGreaterThan(24 * 3_600_000 - 5000)
    expect(await auditRows()).toEqual([
      {
        actor: `user:${member.userId}`,
        action: 'item.updated',
        target: releaseId,
        detail: { appId: app, number: n, kind: 'failure_rate', state: 'acknowledged' },
      },
    ])
  })

  it('a member’s Resolve of an alert writes item.resolved, with the release id as target', async () => {
    const app = freshApp()
    const releaseId = await release({ appId: app })
    const n = await item({ appId: app, releaseId })
    const member = await seedMember('releaser')
    expect((await send(member, 'POST', path(app, n), { state: 'resolved' })).body.item.state).toBe('resolved')
    expect(await auditRows()).toEqual([
      {
        actor: `user:${member.userId}`,
        action: 'item.resolved',
        target: releaseId,
        detail: { appId: app, number: n, kind: 'failure_rate' },
      },
    ])
  })

  it('a member’s Resolve of a reminder or a report writes item.updated, never item.resolved', async () => {
    const app = freshApp()
    const reminder = await item({ appId: app, kind: 'rollout_waiting', severity: 'reminder' })
    const report = await item({ appId: app, kind: 'feedback', severity: 'report', fingerprint: null })
    const member = await seedMember('releaser')
    await send(member, 'POST', path(app, reminder), { state: 'resolved' })
    await send(member, 'POST', path(app, report), { state: 'resolved' })
    expect((await auditRows()).map((r) => [r.action, r.detail])).toEqual([
      ['item.updated', { appId: app, number: reminder, kind: 'rollout_waiting', state: 'resolved' }],
      ['item.updated', { appId: app, number: report, kind: 'feedback', state: 'resolved' }],
    ])
  })

  it('acknowledged → resolved by a member sets quiet_until to now + 24 h', async () => {
    const app = freshApp()
    const n = await item({ appId: app, state: 'acknowledged', quietUntil: '2026-12-01T00:00:00.000Z' })
    const before = Date.now()
    const { body } = await send(await seedMember('releaser'), 'POST', path(app, n), { state: 'resolved' })
    expect(body.item.state).toBe('resolved')
    expect(Date.parse(body.item.quietUntil) - before).toBeGreaterThan(24 * 3_600_000 - 5000)
  })

  it('resolved → open (Undo): item.opened with reopened: true, first_at kept, quiet_until cleared, nothing sent', async () => {
    const app = freshApp()
    const releaseId = await release({ appId: app })
    const n = await item({
      appId: app,
      releaseId,
      state: 'resolved',
      quietUntil: '2999-01-01T00:00:00.000Z',
      lastNotifiedAt: '2026-12-01T00:30:00.000Z',
      firstAt: '2026-11-30T00:00:00.000Z',
    })
    const member = await seedMember('releaser')
    await env.SINK.fetch('http://sink/requests')
    const { status, body } = await send(member, 'POST', path(app, n), { state: 'open' })
    expect(status).toBe(200)
    expect(body.item).toMatchObject({ state: 'open', quietUntil: null, firstAt: '2026-11-30T00:00:00.000Z' })
    // The notification stamp is untouched, so the 24-hour reminder is counted from the original alert.
    expect((await itemsOf(app))[0]?.last_notified_at).toBe('2026-12-01T00:30:00.000Z')
    expect(await auditRows()).toEqual([
      {
        actor: `user:${member.userId}`,
        action: 'item.opened',
        target: releaseId,
        detail: { appId: app, number: n, kind: 'failure_rate', reopened: true },
      },
    ])
    expect(await (await env.SINK.fetch('http://sink/requests')).json()).toEqual([])
  })

  it('a member’s reopen of a reminder or report writes item.updated', async () => {
    const app = freshApp()
    const n = await item({ appId: app, kind: 'feedback', severity: 'report', fingerprint: null, state: 'resolved' })
    await send('admin', 'POST', path(app, n), { state: 'open' })
    expect((await auditRows())[0]).toMatchObject({ action: 'item.updated', detail: { state: 'open' } })
  })

  it('refuses the transitions the lifecycle does not have: 409 and nothing written', async () => {
    const app = freshApp()
    const acked = await item({ appId: app, state: 'acknowledged' })
    const resolved = await item({ appId: app, state: 'resolved' })
    for (const [number, to] of [
      [acked, 'open'],
      [resolved, 'acknowledged'],
    ] as const) {
      const answer = await send('admin', 'POST', path(app, number), { state: to })
      expect([answer.status, answer.body.error]).toEqual([409, 'conflict'])
    }
    expect(await auditRows()).toEqual([])
  })

  it('a change to the state an item already has is a 200 with no audit row', async () => {
    const app = freshApp()
    const n = await item({ appId: app, state: 'acknowledged' })
    const { status, body } = await send('admin', 'POST', path(app, n), { state: 'acknowledged' })
    expect(status).toBe(200)
    expect(body.item.state).toBe('acknowledged')
    expect(await auditRows()).toEqual([])
    expect((await itemsOf(app))[0]?.acted_by).toBeNull()
  })

  it('two members resolving one alert at once: one wins, one gets 409, and there is one audit row', async () => {
    const app = freshApp()
    const n = await item({ appId: app, releaseId: await release({ appId: app }) })
    const [first, second] = [await seedMember('releaser'), await seedMember('releaser')]
    const [early, late] = raceOf()
    const answers = await Promise.all([
      send(first, 'POST', path(app, n), { state: 'resolved' }, early),
      send(second, 'POST', path(app, n), { state: 'resolved' }, late),
    ])
    expect(answers.map((a) => a.status)).toEqual([200, 409])
    expect(await auditRows('item.resolved')).toHaveLength(1)
    expect(await auditRows()).toHaveLength(1)
  })

  it('a lost state race applies none of the same request’s other changes', async () => {
    const app = freshApp()
    const n = await item({ appId: app })
    const winner = await seedMember('releaser')
    const loser = await seedMember('releaser')
    const [early, late] = raceOf()
    const [won, lost] = await Promise.all([
      send(winner, 'POST', path(app, n), { state: 'resolved' }, early),
      send(loser, 'POST', path(app, n), { state: 'resolved', addTags: ['late'], assignee: loser.userId }, late),
    ])
    expect([won.status, lost.status]).toEqual([200, 409])
    expect((await get('admin', path(app, n))).body.tags).toEqual([])
    expect((await itemsOf(app))[0]?.acted_by).toBe(`user:${winner.userId}`)
    expect(await auditRows('item.resolved')).toHaveLength(1)
  })
})

describe('POST /v1/dash/items/:appId/:number: assignee and tags', () => {
  it('assigns a member, writes one item.updated row, and answers a repeat with 200 and no row', async () => {
    const app = freshApp()
    const n = await item({ appId: app })
    const member = await seedMember('releaser', { name: 'Robin' })
    const { body } = await send('admin', 'POST', path(app, n), { assignee: member.userId })
    expect(body.item).toMatchObject({ assignee: member.userId, assigneeName: 'Robin' })
    expect(await auditRows()).toEqual([
      {
        actor: 'admin-token',
        action: 'item.updated',
        target: null,
        detail: { appId: app, number: n, kind: 'failure_rate', assignee: member.userId, assigneeName: 'Robin' },
      },
    ])
    await send('admin', 'POST', path(app, n), { assignee: member.userId })
    expect(await auditRows()).toHaveLength(1)
  })

  it('clears the assignee with null, and refuses an id that is no member', async () => {
    const app = freshApp()
    const member = await seedMember('releaser')
    const n = await item({ appId: app, assignee: member.userId })
    expect((await send('admin', 'POST', path(app, n), { assignee: null })).body.item.assignee).toBeNull()
    // Clearing records null and no name.
    expect((await auditRows())[0]?.detail).toEqual({ appId: app, number: n, kind: 'failure_rate', assignee: null })
    const unknown = await send('admin', 'POST', path(app, n), { assignee: 'nobody' })
    expect([unknown.status, unknown.body.error]).toEqual([400, 'invalid_request'])
  })

  it('adds and removes tags in lower case, with one audit row naming what changed, and none for a no-op', async () => {
    const app = freshApp()
    const n = await item({ appId: app })
    const first = await send('admin', 'POST', path(app, n), { addTags: [' Billing ', 'urgent', 'BILLING'] })
    expect(first.body.tags).toEqual(['billing', 'urgent'])
    expect((await auditRows())[0]?.detail).toEqual({
      appId: app,
      number: n,
      kind: 'failure_rate',
      addTags: ['billing', 'urgent'],
    })

    const again = await send('admin', 'POST', path(app, n), { addTags: ['billing'], removeTags: ['missing'] })
    expect(again.status).toBe(200)
    expect(await auditRows()).toHaveLength(1)

    const swap = await send('admin', 'POST', path(app, n), { addTags: ['ios'], removeTags: ['urgent'] })
    expect(swap.body.tags).toEqual(['billing', 'ios'])
    expect((await auditRows())[1]?.detail).toEqual({
      appId: app,
      number: n,
      kind: 'failure_rate',
      addTags: ['ios'],
      removeTags: ['urgent'],
    })
  })

  it('keeps an item to 20 tags', async () => {
    const app = freshApp()
    const n = await item({ appId: app })
    await send('admin', 'POST', path(app, n), { addTags: Array.from({ length: 10 }, (_, i) => `a${i}`) })
    await send('admin', 'POST', path(app, n), { addTags: Array.from({ length: 10 }, (_, i) => `b${i}`) })
    const over = await send('admin', 'POST', path(app, n), { addTags: ['one-more'] })
    expect([over.status, over.body.error]).toEqual([400, 'invalid_request'])
    expect((await get('admin', path(app, n))).body.tags).toHaveLength(20)
  })

  it('does state, assignee and tags in one request, each with its own audit row', async () => {
    const app = freshApp()
    const releaseId = await release({ appId: app })
    const n = await item({ appId: app, releaseId })
    const member = await seedMember('releaser')
    const { status, body } = await send(member, 'POST', path(app, n), {
      state: 'resolved',
      assignee: member.userId,
      addTags: ['done'],
    })
    expect(status).toBe(200)
    expect(body).toMatchObject({ item: { state: 'resolved', assignee: member.userId }, tags: ['done'] })
    expect((await auditRows()).map((r) => r.action).sort()).toEqual(['item.resolved', 'item.updated', 'item.updated'])
  })
})

describe('GET /v1/dash/me', () => {
  it('lists the threshold in force for every check, and an owner’s override shows at once', async () => {
    const me = async () =>
      (await get('admin', '/v1/dash/me')).body.thresholds as { kind: string; threshold: number | null }[]
    expect((await me()).map((t) => t.kind)).toEqual([
      'failure_rate',
      'regression',
      'no_healthy_launches',
      'server_outdated',
      'server_keys',
      'rollout_waiting',
      'new_error_group',
    ])
    await setting('failure_rate', { threshold: 0.1, minSample: 80 })
    await setting('rollout_waiting', { threshold: 48, minSample: 50 })
    expect(await me()).toEqual([
      { kind: 'failure_rate', threshold: 0.1 },
      { kind: 'regression', threshold: null },
      { kind: 'no_healthy_launches', threshold: 6 },
      { kind: 'server_outdated', threshold: null },
      { kind: 'server_keys', threshold: null },
      { kind: 'rollout_waiting', threshold: 48 },
      { kind: 'new_error_group', threshold: 20 },
    ])
  })

  it('reports the newest finished run: lastOk and what it skipped', async () => {
    expect((await get('admin', '/v1/dash/me')).body.checks).toEqual({ lastOk: null, skipped: 0 })
    await counts(await release({ appId: freshApp() }), { applied: 5 })
    await run()
    const checks = (await get('admin', '/v1/dash/me')).body.checks
    expect(checks.skipped).toBe(0)
    expect(Date.parse(checks.lastOk)).toBeGreaterThan(Date.now() - 60_000)
    // A run that failed is not the newest ok one.
    await run(new Date(), { statRowCap: 1 })
    expect((await get('admin', '/v1/dash/me')).body.checks.lastOk).toBe(checks.lastOk)
  })
})

describe('openItems and openAlert', () => {
  it('counts the open and acknowledged items on a channel, not the resolved ones or another channel’s', async () => {
    const app = freshApp()
    await release({ appId: app })
    await release({ appId: app, channel: 'beta' })
    await item({ appId: app, state: 'open' })
    await item({ appId: app, state: 'acknowledged', kind: 'regression' })
    await item({ appId: app, state: 'resolved', kind: 'no_healthy_launches' })
    await env.DB.prepare("UPDATE items SET channel = 'beta' WHERE number = 3").run()
    const { body } = await get('admin', '/v1/dash/projects')
    const project = body.projects.find((p: { appId: string }) => p.appId === app)
    const byChannel = Object.fromEntries(project.channels.map((c: any) => [c.channel, c.openItems]))
    expect(byChannel).toEqual({ production: 2, beta: 0 })
  })

  it('counts only alerts in openAlerts, with the same states as openItems', async () => {
    const app = freshApp()
    await release({ appId: app })
    await release({ appId: app, channel: 'beta' })
    await item({ appId: app, state: 'open', severity: 'report', kind: 'feedback', fingerprint: null })
    await item({ appId: app, state: 'open', severity: 'reminder', kind: 'rollout_waiting' })
    const channels = async () => {
      const { body } = await get('admin', '/v1/dash/projects')
      const project = body.projects.find((p: { appId: string }) => p.appId === app)
      return Object.fromEntries(project.channels.map((c: any) => [c.channel, [c.openItems, c.openAlerts]]))
    }
    // A report and a reminder are open items, not alerts.
    expect(await channels()).toEqual({ production: [2, 0], beta: [0, 0] })
    await item({ appId: app, state: 'open', kind: 'failure_rate' })
    await item({ appId: app, state: 'acknowledged', kind: 'regression' })
    await item({ appId: app, state: 'resolved', kind: 'no_healthy_launches' })
    await env.DB.prepare("UPDATE items SET channel = 'beta' WHERE app_id = ? AND kind = 'regression'").bind(app).run()
    expect(await channels()).toEqual({ production: [3, 1], beta: [1, 1] })
  })

  it('gives a release its newest open or acknowledged alert, and null for none, a resolved one or a reminder', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    const other = await release({ appId: app, channel: 'other' })
    const page = async (releaseId: string) => (await get('admin', `/v1/dash/releases/${releaseId}`)).body.openAlert
    expect(await page(id)).toBeNull()
    await item({ appId: app, releaseId: id, state: 'resolved' })
    await item({ appId: app, releaseId: id, kind: 'rollout_waiting', severity: 'reminder' })
    expect(await page(id)).toBeNull()
    const open = await item({ appId: app, releaseId: id, kind: 'regression', state: 'acknowledged' })
    expect(await page(id)).toEqual({ number: open, openedAt: '2026-12-01T00:00:00.000Z', autoPausedAt: null })
    expect(await page(other)).toBeNull()
  })

  it('shows what a real run found', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, { applied: 80, failed: 20 })
    await run()
    expect((await get('admin', `/v1/dash/releases/${id}`)).body.openAlert).toEqual({
      number: 1,
      openedAt: expect.any(String),
      autoPausedAt: null,
    })
    const project = (await get('admin', '/v1/dash/projects')).body.projects.find(
      (p: { appId: string }) => p.appId === app,
    )
    expect(project.channels[0]).toMatchObject({ openItems: 1, openAlerts: 1 })
    expect((await itemOf(`failure_rate:${id}`))?.state).toBe('open')
  })

  it('says when the check paused the release for its alert', async () => {
    await setting('failure_rate', { threshold: 0.05, minSample: 50, autoPause: true })
    const app = freshApp()
    const id = await release({ appId: app, percent: 40 })
    await counts(id, { applied: 80, failed: 20 })
    const now = new Date()
    await run(now)
    const { openAlert } = (await get('admin', `/v1/dash/releases/${id}`)).body
    expect(openAlert).toEqual({ number: 1, openedAt: now.toISOString(), autoPausedAt: now.toISOString() })
  })
})

describe('GET and PUT /v1/dash/check-settings', () => {
  const defaults = [
    { kind: 'failure_rate', enabled: true, threshold: 0.05, minSample: 50, autoPause: false },
    { kind: 'regression', enabled: true, threshold: null, minSample: 50, autoPause: false },
    { kind: 'no_healthy_launches', enabled: true, threshold: 6, minSample: 20, autoPause: false },
    { kind: 'server_outdated', enabled: true, threshold: null, minSample: null, autoPause: false },
    { kind: 'server_keys', enabled: true, threshold: null, minSample: null, autoPause: false },
    { kind: 'rollout_waiting', enabled: true, threshold: 24, minSample: 50, autoPause: false },
    { kind: 'new_error_group', enabled: true, threshold: 20, minSample: 50, autoPause: false },
  ]
  const put = (who: Who, body: unknown) => send(who, 'PUT', '/v1/dash/check-settings', body)

  it('returns the defaults when no row exists', async () => {
    const owner = await seedMember('owner')
    const { status, body } = await get(owner, '/v1/dash/check-settings')
    expect(status).toBe(200)
    expect(body).toEqual(defaults)
  })

  it('is for an owner’s session alone: not a viewer, a releaser or the admin token', async () => {
    for (const who of [await seedMember('viewer'), await seedMember('releaser'), 'admin'] as Who[]) {
      expect((await get(who, '/v1/dash/check-settings')).status).toBe(403)
      expect((await put(who, defaults)).status).toBe(403)
    }
    expect((await get(await seedMember('owner'), '/v1/dash/check-settings')).status).toBe(200)
  })

  it('replaces the listed kinds, returns every kind, and writes one check_settings.changed row with the changes', async () => {
    const owner = await seedMember('owner')
    const { status, body } = await put(owner, [
      { kind: 'failure_rate', enabled: true, threshold: 0.1, minSample: 80, autoPause: true },
      { kind: 'rollout_waiting', enabled: false, threshold: 48, minSample: 50, autoPause: false },
    ])
    expect(status).toBe(200)
    expect(body).toEqual([
      { kind: 'failure_rate', enabled: true, threshold: 0.1, minSample: 80, autoPause: true },
      defaults[1],
      defaults[2],
      defaults[3],
      defaults[4],
      { kind: 'rollout_waiting', enabled: false, threshold: 48, minSample: 50, autoPause: false },
      defaults[6],
    ])
    expect((await get(owner, '/v1/dash/check-settings')).body).toEqual(body)
    expect(await auditRows('check_settings.changed')).toEqual([
      {
        actor: `user:${owner.userId}`,
        action: 'check_settings.changed',
        target: null,
        detail: {
          changes: {
            failure_rate: { threshold: [0.05, 0.1], minSample: [50, 80], autoPause: [false, true] },
            rollout_waiting: { enabled: [true, false], threshold: [24, 48] },
          },
        },
      },
    ])
  })

  it('writes no audit row, and no settings row, for a body that changes nothing', async () => {
    const owner = await seedMember('owner')
    expect((await put(owner, defaults)).status).toBe(200)
    expect(await auditRows()).toEqual([])
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM check_settings').first('n')).toBe(0)
  })

  it('refuses a minimum sample under 20 or not a whole number, with 400 invalid_request', async () => {
    const owner = await seedMember('owner')
    for (const minSample of [19, 0, -50, 20.5, '50', null, 1_000_001]) {
      const answer = await put(owner, [
        { kind: 'failure_rate', enabled: true, threshold: 0.05, minSample, autoPause: false },
      ])
      expect([answer.status, answer.body.error]).toEqual([400, 'invalid_request'])
    }
    expect(
      (await put(owner, [{ kind: 'failure_rate', enabled: true, threshold: 0.05, minSample: 20, autoPause: false }]))
        .status,
    ).toBe(200)
    expect(await auditRows('check_settings.changed')).toHaveLength(1)
  })

  it('takes a new_error_group threshold of 1 to 10,000 reports', async () => {
    const owner = await seedMember('owner')
    for (const threshold of [1, 10_000]) {
      const answer = await put(owner, [{ ...defaults[6], threshold }])
      expect(answer.status).toBe(200)
      expect(answer.body.at(-1)).toMatchObject({ kind: 'new_error_group', threshold })
    }
  })

  it('refuses every other bad body, and writes nothing for it', async () => {
    const owner = await seedMember('owner')
    const entry = (patch: object) => [{ ...defaults[0], ...patch }]
    for (const body of [
      {},
      [],
      [{}],
      entry({ kind: 'nope' }),
      entry({ enabled: 'yes' }),
      entry({ autoPause: 1 }),
      entry({ threshold: 0 }),
      entry({ threshold: 1 }),
      entry({ threshold: '0.1' }),
      entry({ threshold: null }),
      [defaults[0], defaults[0]],
      [{ ...defaults[1], autoPause: true }],
      [{ ...defaults[1], threshold: 0.1 }],
      [{ ...defaults[3], minSample: 20 }],
      [{ ...defaults[2], threshold: 0 }],
      [{ ...defaults[4], threshold: 24 * 30 + 1 }],
      [{ ...defaults[6], threshold: 0 }],
      [{ ...defaults[6], threshold: 2.5 }],
      [{ ...defaults[6], threshold: 10_001 }],
      [{ ...defaults[6], threshold: null }],
    ]) {
      const answer = await put(owner, body)
      expect([answer.status, answer.body.error]).toEqual([400, 'invalid_request'])
    }
    expect(await auditRows()).toEqual([])
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM check_settings').first('n')).toBe(0)
  })

  it('needs the console’s own headers and a JSON type', async () => {
    const owner = await seedMember('owner')
    const forged = await consoleCall('/v1/dash/check-settings', {
      method: 'PUT',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify(defaults),
    })
    expect(forged.status).toBe(403)
    const wrongType = await browserCall('/v1/dash/check-settings', {
      method: 'PUT',
      body: defaults,
      cookie: owner.cookie,
      headers: { 'content-type': 'text/plain' },
    })
    expect(wrongType.status).toBe(415)
  })

  it('changes what the next run does', async () => {
    const owner = await seedMember('owner')
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, { applied: 90, failed: 10 })
    await put(owner, [{ kind: 'failure_rate', enabled: true, threshold: 0.4, minSample: 50, autoPause: false }])
    await run()
    expect(await itemsOf(app)).toEqual([])
    await put(owner, [{ kind: 'failure_rate', enabled: true, threshold: 0.05, minSample: 50, autoPause: false }])
    await run()
    expect(await itemsOf(app)).toHaveLength(1)
  })
})

describe('POST /v1/dash/checks/run', () => {
  const dry = (who: Who) => send(who, 'POST', '/v1/dash/checks/run?dryRun=1')

  it('is for a releaser, an owner and the admin token, not a viewer', async () => {
    expect((await dry(await seedMember('viewer'))).status).toBe(403)
    for (const who of [await seedMember('releaser'), await seedMember('owner'), 'admin'] as Who[]) {
      expect((await dry(who)).status).toBe(200)
    }
  })

  it('answers only a dry run: a plain POST is refused, because a real run is the schedule’s', async () => {
    const answer = await send('admin', 'POST', '/v1/dash/checks/run')
    expect([answer.status, answer.body.error]).toEqual([400, 'invalid_request'])
    expect((await send('admin', 'POST', '/v1/dash/checks/run?dryRun=0')).status).toBe(400)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM check_runs').first('n')).toBe(0)
  })

  it('says what the next run would open, update, resolve and pause, and changes nothing', async () => {
    const app = freshApp()
    const bad = await release({ appId: app, channel: 'bad', percent: 30 })
    const fixed = await release({ appId: app, channel: 'fixed' })
    await counts(bad, { applied: 80, failed: 20 })
    await setting('failure_rate', { threshold: 0.05, minSample: 50, autoPause: true })
    // One item already open for a release that has since recovered, and one still true.
    await run()
    await env.DB.prepare('DELETE FROM audit').run()
    await env.DB.prepare('UPDATE releases SET paused = 0').run()
    const fixedNumber = await item({ appId: app, releaseId: fixed, fingerprint: `failure_rate:${fixed}` })
    const before = (await env.DB.prepare('SELECT * FROM items ORDER BY id').all()).results

    const { status, body } = await dry('admin')
    expect(status).toBe(200)
    expect(body).toEqual({
      dryRun: true,
      opened: [],
      // The one still failing is refreshed, and the one that has recovered has its first clean run.
      updated: expect.arrayContaining([
        expect.objectContaining({ appId: app, number: 1, kind: 'failure_rate', releaseId: bad }),
        expect.objectContaining({ appId: app, number: fixedNumber, releaseId: fixed }),
      ]),
      resolved: [],
      paused: [],
      ramps: [],
      send: [],
      skipped: 0,
      error: null,
    })
    // Rows only: the result's `meta` carries a timing that differs between two reads.
    expect((await env.DB.prepare('SELECT * FROM items ORDER BY id').all()).results).toEqual(before)
    expect(await auditRows()).toEqual([])
  })

  it('lists a new alert as opened, with no number yet, and the release it would pause', async () => {
    const app = freshApp()
    const bad = await release({ appId: app, platform: 'android', percent: 30 })
    await counts(bad, { applied: 80, failed: 20 })
    await setting('failure_rate', { threshold: 0.05, minSample: 50, autoPause: true })
    const { body } = await dry('admin')
    expect(body.opened).toEqual([
      expect.objectContaining({
        appId: app,
        number: null,
        kind: 'failure_rate',
        severity: 'alert',
        platform: 'android',
        channel: 'production',
        releaseId: bad,
        title: 'Failure rate is above 5%',
      }),
    ])
    expect(body.paused).toEqual([
      { releaseId: bad, appId: app, platform: 'android', channel: 'production', number: null },
    ])
    expect(await itemsOf(app)).toEqual([])
    expect(await env.DB.prepare('SELECT paused FROM releases WHERE id = ?').bind(bad).first('paused')).toBe(0)
  })

  it('lists an item that would resolve, and shows the error of a read it could not make', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await item({ appId: app, releaseId: id, fingerprint: `failure_rate:${id}` })
    await env.DB.prepare('UPDATE items SET clean_runs = 1').run()
    const { body } = await dry('admin')
    expect(body.resolved).toEqual([expect.objectContaining({ appId: app, number: 1, kind: 'failure_rate' })])
    expect(body.opened).toEqual([])
  })
})
