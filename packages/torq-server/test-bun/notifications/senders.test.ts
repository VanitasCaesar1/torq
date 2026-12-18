import { describe, expect, test } from 'bun:test'
import {
  APP,
  backend,
  deliveryOf,
  newSecretsKey,
  pushableInstall,
  row,
  rows,
  seedServiceToken,
  sendAndSettle,
  startPush,
  testPush,
  uploadApns,
  uploadFcm,
  type Pushing,
} from './helpers'
import { fcmError, fcmErrorCode } from './fake-fcm'
import { tempDir } from '../helpers'

const MINUTE = 60_000
const after = (from: Date, ms: number) => new Date(from.getTime() + ms)

/** An Android install with an FCM token. */
const androidInstall = (server: Pushing['server'], overrides: Record<string, unknown> = {}) =>
  pushableInstall(server, {
    platform: 'android',
    framework: 'react-native',
    provider: 'fcm',
    apnsEnvironment: undefined,
    ...overrides,
  })

const tokenOf = (server: Pushing['server'], installId: string) =>
  row<{ device_token: string | null; token_error: string | null }>(
    server,
    'SELECT device_token, token_error FROM notify_installs WHERE install_id = ?',
    installId,
  )

const quota = (subject: string) => [
  fcmErrorCode('QUOTA_EXCEEDED'),
  {
    '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
    violations: [{ subject, description: `Quota exceeded for ${subject}` }],
  },
]

describe('APNs answers', () => {
  test('a 410 deletes the device token and ends bounced, but a 410 older than the registration keeps it', async () => {
    const { server, apns, engine } = await startPush()
    await uploadApns(server)
    const gone = await pushableInstall(server)
    const kept = await pushableInstall(server)
    apns.script({ status: 410, reason: 'Unregistered', timestamp: Date.now() + 5000 })
    const first = await testPush(server, gone.installId)
    await sendAndSettle(engine)
    expect((await deliveryOf(server, first, gone.installId))?.status).toBe('bounced')
    expect(await tokenOf(server, gone.installId)).toEqual({ device_token: null, token_error: 'Unregistered' })
    expect((await row(server, 'SELECT status FROM notify_messages WHERE id = ?', first))?.status).toBe('bounced')

    // Apple says the token died an hour before this install registered it: the registration is newer, so it stays.
    apns.script({ status: 410, reason: 'Unregistered', timestamp: Date.now() - 3_600_000 })
    const second = await testPush(server, kept.installId)
    await sendAndSettle(engine)
    expect((await deliveryOf(server, second, kept.installId))?.status).toBe('bounced')
    expect((await tokenOf(server, kept.installId))?.device_token).toBe(kept.token)
  })

  test('the first request goes alone and no more streams are open than the peer allows', async () => {
    const { server, apns, engine } = await startPush()
    await uploadApns(server)
    const installs = await Promise.all(Array.from({ length: 30 }, () => pushableInstall(server)))
    for (const install of installs) {
      apns.script({ delayMs: 40 })
      await testPush(server, install.installId)
    }
    await engine.slice()
    expect(apns.requests).toHaveLength(30)
    expect(apns.requests[0]?.openAtStart).toBe(1)
    expect(apns.violations).toBe(0)
    expect(apns.peak).toBeGreaterThan(1)
    expect(apns.peak).toBeLessThanOrEqual(100)
    expect(apns.sessions).toBe(1)
  })

  test('ExpiredProviderToken makes one new token and one retry', async () => {
    const { server, apns, engine } = await startPush()
    await uploadApns(server)
    const { installId } = await pushableInstall(server)
    await testPush(server, installId)
    const start = new Date()
    await sendAndSettle(engine, start)
    // 25 minutes later the token is old enough to be replaced, so Apple's "expired" is believed.
    apns.script({ status: 403, reason: 'ExpiredProviderToken' })
    const second = await testPush(server, installId)
    await sendAndSettle(engine, after(start, 25 * MINUTE))
    expect(apns.requests).toHaveLength(3)
    const [first, expired, retried] = apns.requests
    expect(expired?.jwt).toBe(first?.jwt as string)
    expect(retried?.jwt).not.toBe(expired?.jwt as string)
    expect((await deliveryOf(server, second, installId))?.status).toBe('sent')
  })

  test('ExpiredProviderToken on a token under 20 minutes old means a wrong clock and opens the breaker', async () => {
    const { server, apns, engine, logs } = await startPush()
    await uploadApns(server)
    const { installId } = await pushableInstall(server)
    apns.script({ status: 403, reason: 'ExpiredProviderToken' })
    const id = await testPush(server, installId)
    await sendAndSettle(engine)
    expect(apns.requests).toHaveLength(1)
    expect((await deliveryOf(server, id, installId))?.status).toBe('queued')
    expect(logs.some((line) => line.includes('server clock'))).toBe(true)
    expect((await row(server, "SELECT state FROM items WHERE kind = 'push_credential'"))?.state).toBe('open')
  })

  test('GOAWAY reconnects and the in-flight delivery is tried once more', async () => {
    const { server, apns, engine } = await startPush()
    await uploadApns(server)
    const { installId } = await pushableInstall(server)
    apns.script({ goaway: true, reason: 'Shutdown' })
    const id = await testPush(server, installId)
    await sendAndSettle(engine)
    expect(apns.sessions).toBe(2)
    expect(apns.requests).toHaveLength(2)
    expect((await deliveryOf(server, id, installId))?.status).toBe('sent')
  })

  test('a 503 is retried after 15 minutes, not sooner', async () => {
    const { server, apns, engine } = await startPush()
    await uploadApns(server)
    const { installId } = await pushableInstall(server)
    apns.script({ status: 503, reason: 'ServiceUnavailable' })
    const id = await testPush(server, installId)
    const start = new Date()
    await sendAndSettle(engine, start)
    const waiting = await deliveryOf(server, id, installId)
    expect(waiting?.status).toBe('delivery_attempted')
    expect(Date.parse(waiting?.next_at as string) - start.getTime()).toBeGreaterThanOrEqual(15 * MINUTE)
    await engine.slice(after(start, 14 * MINUTE))
    expect(apns.requests).toHaveLength(1)
    await sendAndSettle(engine, after(start, 19 * MINUTE))
    expect(apns.requests).toHaveLength(2)
    expect((await deliveryOf(server, id, installId))?.status).toBe('sent')
  })

  test('InvalidProviderToken opens the breaker and an item; check runs leave it open; an upload closes both', async () => {
    const { server, apns, engine } = await startPush()
    await uploadApns(server)
    const { installId } = await pushableInstall(server)
    // An enabled alert target, so the item has somewhere to go.
    await server.env.DB.prepare(
      `INSERT INTO alert_targets (id, kind, name, url, severities, enabled, created_by) VALUES ('t1', 'webhook', 'hook', 'https://example.com/hook', 'alert', 1, 'test')`,
    ).run()
    apns.script({ status: 403, reason: 'InvalidProviderToken' })
    const id = await testPush(server, installId)
    const start = new Date()
    await sendAndSettle(engine, start)
    expect((await deliveryOf(server, id, installId))?.status).toBe('queued')
    const credentials = (await (await backend(server, '/credentials')).json()) as {
      items: { breaker: { state: string; reason: string | null } }[]
    }
    expect(credentials.items[0]?.breaker).toEqual({ state: 'open', reason: 'InvalidProviderToken' })
    const item = await row<{ number: number; title: string; severity: string; state: string; fingerprint: string }>(
      server,
      "SELECT number, title, severity, state, fingerprint FROM items WHERE kind = 'push_credential'",
    )
    expect(item).toMatchObject({
      title: `The APNs credential for ${APP} is refused`,
      severity: 'alert',
      state: 'open',
      fingerprint: `push_credential:${APP}:apns`,
    })

    // Two clean check runs resolve an ordinary item; this one is not theirs to resolve.
    await server.tick(after(start, 20 * MINUTE))
    await server.tick(after(start, 40 * MINUTE))
    expect((await row(server, "SELECT state FROM items WHERE kind = 'push_credential'"))?.state).toBe('open')
    // The check run still sent it through the alert outbox.
    expect((await row(server, 'SELECT COUNT(*) AS n FROM outbox'))?.n).toBe(1)

    await uploadApns(server)
    const resolved = await row<{ state: string; acted_by: string }>(
      server,
      "SELECT state, acted_by FROM items WHERE kind = 'push_credential'",
    )
    expect(resolved).toEqual({ state: 'resolved', acted_by: 'admin-token' })
    expect(
      (
        await rows<{ action: string }>(
          server,
          "SELECT action FROM audit WHERE action IN ('item.opened', 'item.resolved') ORDER BY id",
        )
      ).map((entry) => entry.action),
    ).toEqual(['item.opened', 'item.resolved'])
    const closed = (await (await backend(server, '/credentials')).json()) as { items: { breaker: { state: string } }[] }
    expect(closed.items[0]?.breaker.state).toBe('closed')
    // The delivery that waited goes out at the next slice, not a minute later.
    await sendAndSettle(engine, after(start, 41 * MINUTE))
    expect((await deliveryOf(server, id, installId))?.status).toBe('sent')
  })

  test('a delivery older than its ttl behind an open breaker ends undelivered with credential_broken', async () => {
    const { server, apns, engine } = await startPush()
    await uploadApns(server)
    const { installId } = await pushableInstall(server)
    apns.script({ status: 403, reason: 'InvalidProviderToken' })
    const id = await testPush(server, installId)
    const start = new Date()
    await sendAndSettle(engine, start)
    await engine.slice(after(start, 12 * 3_600_000))
    expect((await deliveryOf(server, id, installId))?.status).toBe('queued')
    await engine.slice(after(start, 2 * 86_400_000))
    expect(await deliveryOf(server, id, installId)).toMatchObject({
      status: 'undelivered',
      reason: 'credential_broken',
    })
    expect((await row(server, 'SELECT status FROM notify_messages WHERE id = ?', id))?.status).toBe('undelivered')
    expect(apns.requests).toHaveLength(1)
  })

  test("any other 4xx is undelivered with Apple's reason and is never retried", async () => {
    const { server, apns, engine } = await startPush()
    await uploadApns(server)
    const { installId, token } = await pushableInstall(server)
    apns.script({ status: 400, reason: 'BadCollapseId' })
    const id = await testPush(server, installId)
    await sendAndSettle(engine)
    expect(await deliveryOf(server, id, installId)).toMatchObject({ status: 'undelivered', reason: 'BadCollapseId' })
    expect((await tokenOf(server, installId))?.device_token).toBe(token)
    await sendAndSettle(engine, new Date(Date.now() + 3_600_000))
    expect(apns.requests).toHaveLength(1)
  })

  test('without a credential the delivery ends undelivered with no_credential', async () => {
    const { server, engine } = await startPush()
    const { installId } = await pushableInstall(server)
    const id = await testPush(server, installId)
    await sendAndSettle(engine)
    expect(await deliveryOf(server, id, installId)).toMatchObject({ status: 'undelivered', reason: 'no_credential' })
  })
})

describe('FCM answers', () => {
  test('a 429 with Retry-After: 5 pauses the sender for 5 seconds, and 60 seconds without the header', async () => {
    for (const [header, seconds] of [
      ['5', 5],
      [undefined, 60],
    ] as const) {
      const { server, fcm, engine } = await startPush()
      await uploadFcm(server)
      const first = await androidInstall(server)
      const second = await androidInstall(server)
      fcm.script({
        ...fcmError(429, 'RESOURCE_EXHAUSTED', quota('project:shop-1234')),
        headers: header ? { 'retry-after': header } : {},
      })
      await testPush(server, first.installId)
      const start = new Date()
      await sendAndSettle(engine, start)
      expect(fcm.requests).toHaveLength(1)

      const waiting = await testPush(server, second.installId)
      await engine.slice(after(start, (seconds - 1) * 1000))
      expect(fcm.requests).toHaveLength(1)
      expect((await deliveryOf(server, waiting, second.installId))?.status).toBe('queued')
      await sendAndSettle(engine, after(start, (seconds + 1) * 1000))
      expect((await deliveryOf(server, waiting, second.installId))?.status).toBe('sent')
    }
  })

  test('a per-device quota delays only that delivery', async () => {
    const { server, fcm, engine } = await startPush()
    await uploadFcm(server)
    const slow = await androidInstall(server)
    const other = await androidInstall(server)
    fcm.script(fcmError(429, 'RESOURCE_EXHAUSTED', quota('device:abc')))
    const delayed = await testPush(server, slow.installId)
    const start = new Date()
    await sendAndSettle(engine, start)
    const waiting = await deliveryOf(server, delayed, slow.installId)
    expect(waiting?.status).toBe('delivery_attempted')
    expect(Date.parse(waiting?.next_at as string) - start.getTime()).toBeGreaterThanOrEqual(MINUTE)

    const next = await testPush(server, other.installId)
    await sendAndSettle(engine, after(start, 1000))
    expect((await deliveryOf(server, next, other.installId))?.status).toBe('sent')
  })

  test('FCM 401 makes one new access token and one retry', async () => {
    const { server, fcm, engine } = await startPush()
    await uploadFcm(server)
    const { installId } = await androidInstall(server)
    fcm.script(fcmError(401, 'UNAUTHENTICATED'))
    const id = await testPush(server, installId)
    await sendAndSettle(engine)
    expect(fcm.tokenRequests).toHaveLength(2)
    expect(fcm.requests).toHaveLength(2)
    expect(fcm.requests[1]?.authorization).not.toBe(fcm.requests[0]?.authorization as string)
    expect((await deliveryOf(server, id, installId))?.status).toBe('sent')
  })

  test('a 400 INVALID_ARGUMENT on message.token is bounced; another field, or none, is undelivered and keeps the token', async () => {
    const { server, fcm, engine } = await startPush()
    await uploadFcm(server)
    const bad = await androidInstall(server)
    const field = await androidInstall(server)
    const none = await androidInstall(server)
    const violation = (name: string) => [
      fcmErrorCode('INVALID_ARGUMENT'),
      { '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: name }] },
    ]
    fcm.script(
      fcmError(400, 'INVALID_ARGUMENT', violation('message.token')),
      fcmError(400, 'INVALID_ARGUMENT', violation('message.data')),
      fcmError(400, 'INVALID_ARGUMENT'),
    )
    const ids: string[] = []
    // One at a time, so the scripted answers meet the installs in this order.
    for (const install of [bad, field, none]) {
      ids.push(await testPush(server, install.installId))
      await sendAndSettle(engine)
    }
    expect((await deliveryOf(server, ids[0] as string, bad.installId))?.status).toBe('bounced')
    expect((await tokenOf(server, bad.installId))?.device_token).toBeNull()
    expect(await deliveryOf(server, ids[1] as string, field.installId)).toMatchObject({
      status: 'undelivered',
      reason: 'message.data',
    })
    expect(await deliveryOf(server, ids[2] as string, none.installId)).toMatchObject({
      status: 'undelivered',
      reason: 'payload_too_large',
    })
    expect((await tokenOf(server, field.installId))?.device_token).toBe(field.token)
    expect((await tokenOf(server, none.installId))?.device_token).toBe(none.token)
  })

  test('PERMISSION_DENIED opens the FCM breaker', async () => {
    const { server, fcm, engine } = await startPush()
    await uploadFcm(server)
    const { installId } = await androidInstall(server)
    fcm.script(fcmError(403, 'PERMISSION_DENIED'))
    const id = await testPush(server, installId)
    await sendAndSettle(engine)
    expect((await deliveryOf(server, id, installId))?.status).toBe('queued')
    expect((await row(server, "SELECT title FROM items WHERE kind = 'push_credential'"))?.title).toBe(
      `The FCM credential for ${APP} is refused`,
    )
  })
})

describe('credentials the key can not open', () => {
  test('a changed TORQ_SECRETS_KEY opens the breaker with credential_unreadable until the credential is uploaded again', async () => {
    const dataDir = tempDir()
    const first = await startPush({ dataDir })
    await uploadApns(first.server)
    await first.server.stop()

    const { server, engine } = await startPush({ dataDir, secretsKey: newSecretsKey() })
    const { installId } = await pushableInstall(server)
    const id = await testPush(server, installId)
    await sendAndSettle(engine)
    expect((await deliveryOf(server, id, installId))?.status).toBe('queued')
    const listed = (await (await backend(server, '/credentials')).json()) as {
      items: { unreadable: boolean; breaker: { reason: string } }[]
    }
    expect(listed.items[0]).toMatchObject({ unreadable: true, breaker: { reason: 'credential_unreadable' } })
    expect((await row(server, "SELECT state FROM items WHERE kind = 'push_credential'"))?.state).toBe('open')
    await uploadApns(server)
    await sendAndSettle(engine)
    expect((await deliveryOf(server, id, installId))?.status).toBe('sent')
    expect((await row(server, "SELECT state FROM items WHERE kind = 'push_credential'"))?.state).toBe('resolved')
  })
})

describe('the test route', () => {
  test('answers 404 install for an install of another app or none, and shows what became of the message', async () => {
    const { server, engine } = await startPush()
    await uploadApns(server)
    const missing = await backend(server, '/test', { method: 'POST', body: { installId: crypto.randomUUID() } })
    expect(missing.status).toBe(404)
    expect(((await missing.json()) as { error: string }).error).toBe('install')
    const { installId } = await pushableInstall(server)
    const id = await testPush(server, installId, { title: 'Hello', body: 'World' })
    await sendAndSettle(engine)
    const shown = (await (await backend(server, `/messages/${id}`)).json()) as {
      status: string
      title: string
      deliveries: { installId: string; status: string }[]
    }
    expect(shown).toMatchObject({ status: 'sent', title: 'Hello', deliveries: [{ installId, status: 'sent' }] })
    expect((await backend(server, '/messages/nope')).status).toBe(404)
    // A viewer may read but not send.
    const viewer = await seedServiceToken(server, 'viewer')
    const refused = await backend(server, '/test', { method: 'POST', body: { installId }, headers: viewer })
    expect(refused.status).toBe(403)
    expect((await backend(server, `/messages/${id}`, { headers: viewer })).status).toBe(200)
  })
})
