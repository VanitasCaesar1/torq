import { describe, expect, test } from 'bun:test'
import {
  addUserKey,
  backend,
  pushableInstall,
  pushWorkflow,
  rawDb,
  row,
  rows,
  runsOf,
  settle,
  signIn,
  startPush,
  trigger,
  triggerWorkflow,
  uploadApns,
  workflowOf,
} from './helpers'

const push = { type: 'push', title: 'Shipped', body: 'Order {{ data.id }} is on its way' }

async function ready() {
  const run = await startPush()
  await uploadApns(run.server)
  await pushWorkflow(run.server, workflowOf([push]))
  return run
}

describe('triggers', () => {
  test('a repeated key and body replays with Idempotent-Replayed, and another body answers 409', async () => {
    const { server } = await ready()
    const key = { 'idempotency-key': 'order-1' }
    const body = { recipients: ['ghost'], data: { id: 1 } }
    const first = await triggerWorkflow(server, 'order-shipped', body, key)
    expect(first.status).toBe(202)
    expect(first.headers.get('idempotent-replayed')).toBeNull()
    const firstBody = await first.json()
    const second = await triggerWorkflow(server, 'order-shipped', body, key)
    expect(second.status).toBe(202)
    expect(second.headers.get('idempotent-replayed')).toBe('true')
    expect(await second.json()).toEqual(firstBody)
    expect(await row(server, 'SELECT COUNT(*) AS n FROM notify_triggers')).toEqual({ n: 1 })

    const other = await triggerWorkflow(server, 'order-shipped', { recipients: ['ghost'], data: { id: 2 } }, key)
    expect(other.status).toBe(409)
    expect(((await other.json()) as { error: string }).error).toBe('idempotency_mismatch')
    // The key is scoped to the workflow.
    await pushWorkflow(server, workflowOf([push], { key: 'other' }))
    expect((await triggerWorkflow(server, 'other', { recipients: ['ghost'] }, key)).status).toBe(202)
    expect((await triggerWorkflow(server, 'order-shipped', body, { 'idempotency-key': 'x'.repeat(256) })).status).toBe(
      400,
    )
  })

  test('a key older than 24 hours starts a new trigger and the old row loses its key', async () => {
    const { server, config } = await ready()
    const key = { 'idempotency-key': 'order-7' }
    const body = { recipients: ['ghost'], data: {} }
    const first = (await (await triggerWorkflow(server, 'order-shipped', body, key)).json()) as { triggerId: string }
    const old = new Date(Date.now() - 25 * 3_600_000).toISOString()
    rawDb(config).query('UPDATE notify_triggers SET created_at = ?').run(old)
    // Even another body takes the key over: the old one no longer counts.
    const again = await triggerWorkflow(server, 'order-shipped', { recipients: ['ghost'], data: { n: 1 } }, key)
    expect(again.status).toBe(202)
    expect(again.headers.get('idempotent-replayed')).toBeNull()
    const second = (await again.json()) as { triggerId: string }
    expect(second.triggerId).not.toBe(first.triggerId)
    const stored = await rows<{ id: string; idempotency_key: string | null }>(
      server,
      'SELECT id, idempotency_key FROM notify_triggers ORDER BY created_at, id',
    )
    expect(stored.find((r) => r.id === first.triggerId)?.idempotency_key).toBeNull()
    expect(stored.find((r) => r.id === second.triggerId)?.idempotency_key).toBe('order-7')
  })

  test('an install recipient with a user pushes to that install only, as the user', async () => {
    const { server, apns, engine } = await ready()
    const userKey = await addUserKey(server)
    const phone = await pushableInstall(server)
    const tablet = await pushableInstall(server)
    await signIn(server, phone, 'u1', userKey)
    await signIn(server, tablet, 'u1', userKey)
    const answer = await trigger(server, 'order-shipped', {
      recipients: [{ install: phone.installId }],
      data: { id: 5 },
    })
    expect(answer).toMatchObject({ runs: 1, skipped: { unknownUser: 0, noInstall: 0 } })
    const [run] = await runsOf(server)
    expect(run?.recipient).toBe('u:u1')
    expect(JSON.parse(run?.installs ?? 'null')).toEqual([phone.installId])
    await settle(engine)
    expect(apns.requests).toHaveLength(1)
    expect(apns.requests[0]?.path).toContain(phone.token)

    // The whole user reaches both phones.
    apns.requests.length = 0
    await trigger(server, 'order-shipped', { recipients: ['u1'], data: { id: 6 } })
    await settle(engine)
    expect(apns.requests.map((r) => r.path).sort()).toEqual(
      [`/3/device/${phone.token}`, `/3/device/${tablet.token}`].sort(),
    )
  })

  test('an install with no user is its own recipient, and unknown users and installs are counted', async () => {
    const { server } = await ready()
    const anon = await pushableInstall(server)
    const known = await pushableInstall(server)
    const userKey = await addUserKey(server)
    await signIn(server, known, 'u9', userKey)
    await backend(server, '/users/lonely', { method: 'PUT', body: { locale: 'de' } })
    const answer = await trigger(server, 'order-shipped', {
      recipients: [{ install: anon.installId }, { install: 'no-such-install' }, 'u9', 'u9', 'ghost', 'lonely'],
      data: {},
    })
    expect(answer).toMatchObject({ runs: 2, skipped: { unknownUser: 1, noInstall: 2 } })
    expect((await runsOf(server)).map((r) => r.recipient).sort()).toEqual([`i:${anon.installId}`, 'u:u9'].sort())
    const status = (await (await backend(server, `/triggers/${answer.triggerId}`)).json()) as {
      status: string
      counts: Record<string, number>
    }
    expect(status).toEqual({
      status: 'ready',
      counts: { recipients: 2, installs: 2, unknownUsers: 1, noInstalls: 2 },
    })
    expect((await backend(server, '/triggers/nope')).status).toBe(404)
  })

  test('no trigger row contains a recipient id', async () => {
    const { server } = await ready()
    const install = await pushableInstall(server)
    const userKey = await addUserKey(server)
    await signIn(server, install, 'alice-the-user', userKey)
    await trigger(server, 'order-shipped', {
      recipients: [
        'alice-the-user',
        'bob-the-ghost',
        { user: 'carol-with-props', properties: { plan: 'pro' } },
        { install: install.installId },
      ],
      data: { id: 1 },
    })
    await trigger(server, 'order-shipped', { audience: { platform: 'ios' }, data: { id: 2 } })
    const triggers = await rows(server, 'SELECT * FROM notify_triggers')
    expect(triggers).toHaveLength(2)
    const text = JSON.stringify(triggers)
    for (const id of ['alice-the-user', 'bob-the-ghost', 'carol-with-props', install.installId]) {
      expect(text).not.toContain(id)
    }
  })

  test('properties merge into the user, and 5 KB of them answers 400', async () => {
    const { server } = await ready()
    await trigger(server, 'order-shipped', {
      recipients: [{ user: 'u2', properties: { plan: 'pro', city: 'Berlin' } }],
      data: {},
    })
    await trigger(server, 'order-shipped', {
      recipients: [{ user: 'u2', properties: { city: null, tier: 3 } }],
      data: {},
    })
    const user = await row<{ properties: string }>(server, "SELECT properties FROM notify_users WHERE user_id = 'u2'")
    expect(JSON.parse(user?.properties ?? '{}')).toEqual({ plan: 'pro', tier: 3 })

    const big = await triggerWorkflow(server, 'order-shipped', {
      recipients: [{ user: 'u3', properties: { blob: 'x'.repeat(5 * 1024) } }],
      data: {},
    })
    expect(big.status).toBe(400)
    expect(await row(server, "SELECT COUNT(*) AS n FROM notify_users WHERE user_id = 'u3'")).toEqual({ n: 0 })
    const put = await backend(server, '/users/u3', {
      method: 'PUT',
      body: { properties: { blob: 'x'.repeat(5 * 1024) } },
    })
    expect(put.status).toBe(400)
  })

  test('PUT users sets the zone, the locale and merged properties', async () => {
    const { server } = await ready()
    const set = await backend(server, '/users/u5', {
      method: 'PUT',
      body: { timezone: 'Asia/Tokyo', locale: 'ja', properties: { plan: 'pro' } },
    })
    expect(set.status).toBe(200)
    const merged = (await (
      await backend(server, '/users/u5', { method: 'PUT', body: { properties: { tier: 2 } } })
    ).json()) as {
      user: { userId: string; timezone: string; locale: string; properties: Record<string, unknown> }
    }
    expect(merged.user).toMatchObject({
      userId: 'u5',
      timezone: 'Asia/Tokyo',
      locale: 'ja',
      properties: { plan: 'pro', tier: 2 },
    })
    expect((await backend(server, '/users/u5', { method: 'PUT', body: { timezone: 'Mars/Base' } })).status).toBe(400)
    expect((await backend(server, '/users/u5', { method: 'PUT', body: { colour: 'red' } })).status).toBe(400)
    // A computed key makes `__proto__` an own property, so it reaches the server as a property name.
    const proto = { ['__proto__']: { plan: 'free' } }
    expect((await backend(server, '/users/u5', { method: 'PUT', body: { properties: proto } })).status).toBe(400)
  })

  test('a body must carry exactly one of recipients and audience, and a plain list of recipients', async () => {
    const { server } = await ready()
    for (const body of [
      {},
      { recipients: ['a'], audience: {} },
      { recipients: [] },
      { recipients: Array.from({ length: 1001 }, (_, i) => `u${i}`) },
      { recipients: [{ user: 'a', extra: 1 }] },
      { recipients: ['a'], data: [] },
      { recipients: ['a'], colour: 'red' },
      { audience: { platform: 'windows' } },
      { audience: { colour: 'red' } },
    ]) {
      expect((await triggerWorkflow(server, 'order-shipped', body)).status).toBe(400)
    }
    expect(
      (await triggerWorkflow(server, 'order-shipped', { recipients: ['a'], data: { blob: 'x'.repeat(33 * 1024) } }))
        .status,
    ).toBe(400)
  })
})
