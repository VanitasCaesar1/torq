import { describe, expect, test } from 'bun:test'
import type { Database } from 'bun:sqlite'
import {
  APP,
  addUserKey,
  addWebhook,
  backend,
  deviceHeaders,
  fakeHooks,
  newInstallId,
  openSocket,
  pushableInstall,
  pushWorkflow,
  rawDb,
  register,
  rows,
  seedPersonalToken,
  seedServiceToken,
  send,
  settle,
  signIn,
  startPush,
  ticketFor,
  trigger,
  uploadApns,
  userToken,
  workflowOf,
} from './helpers'

const USER = 'user-ana-7f3a9c'
const BOB = 'user-bob-2d41e0'
const DAY = 86_400_000

const sha256 = (text: string): string => new Bun.CryptoHasher('sha256').update(text).digest('hex')

/** Every `table.column` of the database, in any table, whose value contains the text. */
function hits(db: Database, needle: string): string[] {
  const found: string[] = []
  const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as {
    name: string
  }[]
  for (const { name } of tables) {
    const columns = db.query(`PRAGMA table_info(${name})`).all() as { name: string }[]
    for (const column of columns) {
      const row = db
        .query(`SELECT COUNT(*) AS n FROM ${name} WHERE instr(CAST("${column.name}" AS TEXT), ?) > 0`)
        .get(needle) as { n: number }
      if (row.n > 0) found.push(`${name}.${column.name}`)
    }
  }
  return found
}
const tablesOf = (found: string[]) => [...new Set(found.map((entry) => entry.split('.')[0]))].sort()

const count = (db: Database, sql: string, ...binds: string[]): number =>
  (db.query(`SELECT COUNT(*) AS n FROM (${sql})`).get(...binds) as { n: number }).n

async function ready(engine: Parameters<typeof startPush>[0] = {}) {
  const hooks = fakeHooks()
  const run = await startPush({ ...engine, fetch: hooks.fetch })
  await uploadApns(run.server)
  const key = await addUserKey(run.server)
  const db = rawDb(run.config)
  await pushWorkflow(
    run.server,
    workflowOf([
      { type: 'push', title: 'Ping' },
      { type: 'inbox', title: 'Ping inbox' },
    ]),
  )
  await pushWorkflow(
    run.server,
    workflowOf(
      [
        { type: 'delay', for: '1d' },
        { type: 'push', title: 'Later' },
      ],
      { key: 'later' },
    ),
  )
  await pushWorkflow(
    run.server,
    workflowOf(
      [
        { type: 'throttle', window: '1h', key: '{{ recipient.id }}' },
        { type: 'push', title: 'Once' },
      ],
      {
        key: 'once',
      },
    ),
  )
  await pushWorkflow(
    run.server,
    workflowOf(
      [
        { type: 'batch', window: '1h', sendFirst: true },
        { type: 'push', title: 'Digest {{ total_activities }}' },
      ],
      {
        key: 'digest',
      },
    ),
  )
  await addWebhook(run.server, ['message.sent', 'run.completed', 'message.skipped'])
  return { ...run, key, db, hooks }
}

type Ready = Awaited<ReturnType<typeof ready>>

async function signedIn(r: Ready, userId: string, installId?: string) {
  const install =
    installId === undefined
      ? await pushableInstall(r.server)
      : {
          installId,
          secret: ((await (await register(r.server, installId)).json()) as { installSecret: string }).installSecret,
        }
  await signIn(r.server, install, userId, r.key)
  return { ...install, token: () => userToken(r.key, { sub: userId }) }
}

const erase = (r: Ready, kind: 'users' | 'installs', id: string, headers?: Record<string, string>) =>
  backend(r.server, `/${kind}/${encodeURIComponent(id)}`, { method: 'DELETE', headers })

describe('erasing a user', () => {
  test('no row in any table names the user afterwards, and other recipients keep theirs', async () => {
    const r = await ready()
    const { server, engine, db } = r
    const phone = await signedIn(r, USER)
    const tablet = await signedIn(r, USER)
    const bobPhone = await signedIn(r, BOB)
    await pushableInstall(server)

    // Properties, preferences, messages in both channels, a waiting run, a throttle, a schedule.
    for (const id of [USER, BOB]) {
      await backend(server, `/users/${id}`, {
        method: 'PUT',
        body: { timezone: 'Europe/Berlin', properties: { plan: 'pro' } },
      })
    }
    const prefs = await send(server, '/v1/notify/preferences', {
      method: 'PUT',
      headers: deviceHeaders(phone, await phone.token()),
      body: { appId: APP, installId: phone.installId, preferences: { channels: { push: true } } },
    })
    expect(prefs.status).toBe(200)
    await trigger(server, 'order-shipped', { recipients: [USER, BOB] })
    await trigger(server, 'later', { recipients: [USER, BOB] })
    await trigger(server, 'once', { recipients: [USER, BOB] })
    // Bob's digest has activities by the user and by someone else; the user's own digest has Bob's.
    await trigger(server, 'digest', { recipients: [BOB], actor: USER, data: { n: 1 } })
    await trigger(server, 'digest', { recipients: [BOB], actor: USER, data: { n: 2 } })
    await trigger(server, 'digest', { recipients: [BOB], actor: 'zed', data: { n: 3 } })
    await trigger(server, 'digest', { recipients: [USER], actor: BOB, data: { n: 4 } })
    await trigger(server, 'digest', { recipients: [USER], actor: BOB, data: { n: 5 } })
    const now = new Date(Date.now() + 1000)
    const at = (ms: number) => new Date(now.getTime() + ms)
    await settle(engine, now, 3)
    const scheduled = (recipients: unknown[]) =>
      backend(server, '/schedules', {
        method: 'POST',
        body: { workflow: 'order-shipped', recipients, scheduledAt: at(3 * DAY).toISOString() },
      })
    const both = (await (await scheduled([USER, BOB])).json()) as { id: string }
    const alone = (await (await scheduled([{ user: USER }])).json()) as { id: string }
    // An open inbox socket for the user.
    const socket = await openSocket(server, await ticketFor(server, phone, await phone.token()))

    const before = hits(db, USER)
    expect(tablesOf(before)).toEqual(
      [
        'notify_batches',
        'notify_events',
        'notify_installs',
        'notify_messages',
        'notify_preferences',
        'notify_runs',
        'notify_schedules',
        'notify_throttles',
        'notify_triggers',
        'notify_users',
      ].sort(),
    )
    // The digest owner's own run holds the user's activity in its state, too.
    expect(hits(db, USER)).toContain('notify_runs.extra')
    expect(
      count(db, "SELECT 1 FROM notify_runs WHERE recipient = ? AND state = 'waiting'", `u:${USER}`),
    ).toBeGreaterThan(0)
    const bobMessages = count(db, 'SELECT 1 FROM notify_messages WHERE recipient = ?', `u:${BOB}`)
    expect(bobMessages).toBeGreaterThan(0)

    const answer = await erase(r, 'users', USER)
    expect(answer.status).toBe(204)

    // Nothing in any table holds the id.
    expect(hits(db, USER)).toEqual([])
    // The audit row has the hash, not the id.
    const audit = await rows<{ action: string; target: string; detail: string }>(
      server,
      "SELECT action, target, detail FROM audit WHERE action = 'notify.erase.user'",
    )
    expect(audit).toHaveLength(1)
    expect(audit[0]?.target).toBe(APP)
    expect(JSON.parse(audit[0]?.detail ?? '{}')).toEqual({ hash: sha256(`${APP}:${USER}`) })

    // Their installs are signed out, not deleted; their socket is closed.
    expect(
      await rows(
        server,
        'SELECT install_id, user_id FROM notify_installs WHERE install_id IN (?, ?) ORDER BY install_id',
        phone.installId,
        tablet.installId,
      ),
    ).toHaveLength(2)
    expect(count(db, 'SELECT 1 FROM notify_installs WHERE user_id IS NOT NULL AND user_id = ?', USER)).toBe(0)
    expect(await socket.closed).toBe(4001)

    // Another recipient's digest no longer holds their activities.
    const batch = db
      .query('SELECT total, activities, actors FROM notify_batches WHERE recipient = ?')
      .get(`u:${BOB}`) as {
      total: number
      activities: string
      actors: string
    }
    expect(batch.total).toBe(1)
    expect(JSON.parse(batch.actors)).toEqual([['zed', 1]])
    expect((JSON.parse(batch.activities) as { actor: string }[]).map((activity) => activity.actor)).toEqual(['zed'])
    // A schedule keeps the other recipient; one left with none is gone.
    const schedules = await rows<{ id: string; recipients: string }>(
      server,
      'SELECT id, recipients FROM notify_schedules',
    )
    expect(schedules).toEqual([{ id: both.id, recipients: JSON.stringify([BOB]) }])
    expect(alone.id).not.toBe(both.id)
    // Bob's rows stay.
    expect(count(db, 'SELECT 1 FROM notify_messages WHERE recipient = ?', `u:${BOB}`)).toBe(bobMessages)
    expect(count(db, 'SELECT 1 FROM notify_users WHERE user_id = ?', BOB)).toBe(1)

    // The user's waiting run went with them: nothing is sent for it when its time comes.
    const sent = count(db, 'SELECT 1 FROM notify_messages')
    await settle(engine, at(2 * DAY), 3)
    expect(count(db, "SELECT 1 FROM notify_messages WHERE title = 'Later'")).toBe(1)
    expect(count(db, 'SELECT 1 FROM notify_messages')).toBeGreaterThan(sent)
    expect(hits(db, USER)).toEqual([])
    // A second erasure of the same id changes nothing and still answers 204.
    expect((await erase(r, 'users', USER)).status).toBe(204)
    expect(bobPhone.installId).toBeDefined()
  })

  test('a digest that is waiting for its window no longer lists the user as an actor when the window ends', async () => {
    const r = await ready()
    const { server, engine, db } = r
    await signedIn(r, BOB)
    await trigger(server, 'digest', { recipients: [BOB], actor: 'zed', data: { n: 0 } })
    await trigger(server, 'digest', { recipients: [BOB], actor: USER, data: { n: 1 } })
    await trigger(server, 'digest', { recipients: [BOB], actor: 'amy', data: { n: 2 } })
    await trigger(server, 'digest', { recipients: [BOB], actor: USER, data: { n: 3 } })
    const now = new Date(Date.now() + 1000)
    await settle(engine, now, 3)
    expect((await erase(r, 'users', USER)).status).toBe(204)
    expect(hits(db, USER)).toEqual([])
    await settle(engine, new Date(now.getTime() + 2 * 3_600_000), 3)
    const digests = (
      db.query("SELECT body, title FROM notify_messages WHERE title LIKE 'Digest%' ORDER BY id").all() as {
        title: string
      }[]
    ).map((message) => message.title)
    // The first push went at once; the digest has the one activity left, which is not the user's.
    expect(digests).toEqual(['Digest 1', 'Digest 1'])
    expect(hits(db, USER)).toEqual([])
  })

  test('only an owner, the admin token or a notifier token may erase; ids are checked', async () => {
    const r = await ready()
    const { server } = r
    const owner = await seedPersonalToken(server, 'owner')
    const notifier = await seedServiceToken(server, 'notifier')
    for (const headers of [await seedPersonalToken(server, 'viewer'), await seedPersonalToken(server, 'releaser')]) {
      expect((await erase(r, 'users', USER, headers)).status).toBe(403)
      expect((await erase(r, 'installs', 'x', headers)).status).toBe(403)
    }
    expect((await erase(r, 'users', USER, owner)).status).toBe(204)
    expect((await erase(r, 'installs', 'x', notifier)).status).toBe(204)
    expect((await erase(r, 'users', 'a\u0001b')).status).toBe(400)
    expect((await erase(r, 'users', 'x'.repeat(256))).status).toBe(400)
    // An app that does not exist.
    expect(
      (
        await send(server, '/v1/notify/apps/nope/users/x', {
          method: 'DELETE',
          headers: { authorization: 'Bearer admin-token-for-tests' },
        })
      ).status,
    ).toBe(404)
  })

  test('a user of another app is not erased', async () => {
    const r = await ready()
    const { server, db } = r
    await server.env.DB.prepare('INSERT OR IGNORE INTO project_settings (app_id) VALUES (?)').bind('other').run()
    await backend(server, `/users/${USER}`, { method: 'PUT', body: { properties: { plan: 'pro' } } })
    db.query("INSERT INTO notify_users (app_id, user_id, created_at, updated_at) VALUES ('other', ?, 'x', 'x')").run(
      USER,
    )
    await erase(r, 'users', USER)
    expect(count(db, "SELECT 1 FROM notify_users WHERE app_id = 'other'")).toBe(1)
    expect(count(db, 'SELECT 1 FROM notify_users WHERE app_id = ?', APP)).toBe(0)
  })
})

describe('erasing an install', () => {
  const SMALLEST = '00000000-0000-4000-8000-000000000001'

  test('no row names the install afterwards, and what else it touched is settled', async () => {
    const r = await ready({ engine: { audienceChunk: 1 } })
    const { server, engine, db } = r
    // The install to erase is anonymous; a user has two phones, and a message goes to both.
    const gone = await pushableInstall(server)
    const doomed = { ...gone }
    db.query('UPDATE notify_installs SET install_id = ? WHERE install_id = ?').run(SMALLEST, gone.installId)
    doomed.installId = SMALLEST
    const first = await signedIn(r, BOB)
    const second = await signedIn(r, BOB)

    // While anonymous it has an inbox, a throttle and a digest of its own.
    await trigger(server, 'order-shipped', { recipients: [{ install: SMALLEST }] })
    await trigger(server, 'once', { recipients: [{ install: SMALLEST }] })
    await trigger(server, 'digest', { recipients: [{ install: SMALLEST }], actor: 'zed', data: { n: 1 } })
    await trigger(server, 'digest', { recipients: [{ install: SMALLEST }], actor: 'zed', data: { n: 2 } })
    await settle(engine, new Date(Date.now() + 1000), 3)
    // Then it signs in as Bob: his messages go to it and to his other phones, and a run may push only to it.
    await signIn(server, doomed, BOB, r.key)
    // Signing in drops the install's own preferences; a row that was left over is erased with it.
    db.query(
      "INSERT INTO notify_preferences (app_id, recipient, preferences, updated_at) VALUES (?, ?, '{}', 'x')",
    ).run(APP, `i:${SMALLEST}`)
    await trigger(server, 'order-shipped', { recipients: [BOB] })
    await trigger(server, 'later', { recipients: [{ install: SMALLEST }, { install: first.installId }] })
    const now = new Date(Date.now() + 5000)
    await settle(engine, now, 3)
    db.query("INSERT INTO notify_install_failures (install_id, update_id, reported_at) VALUES (?, 'upd-1', 'x')").run(
      SMALLEST,
    )
    const scheduled = (recipients: unknown[]) =>
      backend(server, '/schedules', {
        method: 'POST',
        body: { workflow: 'order-shipped', recipients, scheduledAt: new Date(now.getTime() + 3 * DAY).toISOString() },
      })
    const mixed = (await (await scheduled([{ install: SMALLEST }, BOB])).json()) as { id: string }
    await scheduled([{ install: SMALLEST }])
    const socket = await openSocket(server, await ticketFor(server, doomed, await userToken(r.key, { sub: BOB })))
    // A trigger still choosing recipients, stopped at the install that goes (chunks of one, smallest id first).
    const audience = await trigger(server, 'order-shipped', { audience: { platform: 'ios' }, confirm: 3 })
    await engine.slice(now)
    expect(db.query('SELECT resolve_cursor FROM notify_triggers WHERE id = ?').get(audience.triggerId)).toEqual({
      resolve_cursor: SMALLEST,
    })

    const before = hits(db, SMALLEST)
    expect(tablesOf(before)).toEqual(
      [
        'notify_batches',
        'notify_deliveries',
        'notify_events',
        'notify_install_failures',
        'notify_installs',
        'notify_messages',
        'notify_preferences',
        'notify_runs',
        'notify_schedules',
        'notify_throttles',
        'notify_triggers',
      ].sort(),
    )
    const bobMessage = db
      .query("SELECT id FROM notify_messages WHERE recipient = ? AND channel = 'push' LIMIT 1")
      .get(`u:${BOB}`) as { id: string }
    expect(count(db, 'SELECT 1 FROM notify_deliveries WHERE message_id = ?', bobMessage.id)).toBe(3)

    expect((await erase(r, 'installs', SMALLEST)).status).toBe(204)
    expect(hits(db, SMALLEST)).toEqual([])
    const audit = await rows<{ detail: string }>(
      server,
      "SELECT detail FROM audit WHERE action = 'notify.erase.install'",
    )
    expect(audit.map((entry) => JSON.parse(entry.detail))).toEqual([{ hash: sha256(`${APP}:${SMALLEST}`) }])
    expect(await socket.closed).toBe(4001)

    // The message that went to three phones stays, with the deliveries to the other two.
    expect(db.query('SELECT install_id FROM notify_deliveries WHERE message_id = ?').all(bobMessage.id)).toHaveLength(2)
    expect(db.query('SELECT status FROM notify_messages WHERE id = ?').get(bobMessage.id)).toEqual({ status: 'sent' })
    // A run that could push only to that install keeps no install; Bob's other schedule entry stays.
    expect(
      (
        db.query("SELECT installs FROM notify_runs WHERE recipient = ? AND workflow_key = 'later'").all(`u:${BOB}`) as {
          installs: string
        }[]
      )
        .map((run) => run.installs)
        .sort(),
    ).toEqual(['[]', JSON.stringify([first.installId])].sort())
    expect(await rows(server, 'SELECT id, recipients FROM notify_schedules')).toEqual([
      { id: mixed.id, recipients: JSON.stringify([BOB]) },
    ])
    // The trigger that was choosing recipients goes on from the install before the one that went, and finishes.
    expect(db.query('SELECT resolve_cursor FROM notify_triggers WHERE id = ?').get(audience.triggerId)).toEqual({
      resolve_cursor: null,
    })
    for (let n = 0; n < 8; n++) await engine.slice(now)
    expect(
      db.query('SELECT status, resolved_recipients FROM notify_triggers WHERE id = ?').get(audience.triggerId),
    ).toEqual({
      status: 'ready',
      resolved_recipients: 1,
    })
    expect(hits(db, SMALLEST)).toEqual([])
    expect(second.installId).toBeDefined()
  })

  test('an install of another app is left alone, and the id may name nothing', async () => {
    const r = await ready()
    const { server, db } = r
    await server.env.DB.prepare('INSERT OR IGNORE INTO project_settings (app_id) VALUES (?)').bind('other').run()
    const id = newInstallId()
    expect((await register(server, id, { appId: 'other' })).status).toBe(200)
    expect((await erase(r, 'installs', id)).status).toBe(204)
    expect(count(db, 'SELECT 1 FROM notify_installs WHERE install_id = ?', id)).toBe(1)
    expect((await erase(r, 'installs', 'never-registered')).status).toBe(204)
  })
})
