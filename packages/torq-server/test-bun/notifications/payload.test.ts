import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { enqueueTestPush } from '../../src/notifications/engine'
import {
  MIN_SILENT_NITRO_IOS,
  buildApns,
  buildFcm,
  olderThan,
  ttlOf,
  type PushContent,
} from '../../src/notifications/payload'
import {
  APP,
  deliveryOf,
  pushableInstall,
  rawDb,
  row,
  sendAndSettle,
  startPush,
  testPush,
  uploadApns,
  uploadFcm,
  type Pushing,
} from './helpers'

const content = (overrides: Partial<PushContent> = {}): PushContent => ({
  messageId: '01HZZZZZZZZZZZZZZZZZZZZZZZ',
  workflowKey: 'order-shipped',
  title: 'Shipped',
  body: 'Your order is on its way',
  url: 'shop://orders/9',
  data: { order: '9' },
  options: {},
  ...overrides,
})
const bytes = (text: string) => new TextEncoder().encode(text).length

describe('the payload builders', () => {
  test('a visible APNs push is an alert with the message id as collapse id and thread id', () => {
    const built = buildApns(content(), 'com.example.shop', 1_000_000_000_000)
    expect(built?.headers).toMatchObject({
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-topic': 'com.example.shop',
      'apns-collapse-id': '01HZZZZZZZZZZZZZZZZZZZZZZZ',
      'apns-expiration': String(1_000_000_000 + 86_400),
    })
    expect(JSON.parse(built?.body as string)).toEqual({
      aps: {
        alert: { title: 'Shipped', body: 'Your order is on its way' },
        sound: 'default',
        'thread-id': 'order-shipped',
      },
      torq: { m: '01HZZZZZZZZZZZZZZZZZZZZZZZ', u: 'shop://orders/9' },
    })
  })

  test('urgent false is priority 5, a step collapse id replaces the default and is cut to 64 bytes, ttl stops at 28 days', () => {
    const built = buildApns(
      content({ options: { urgent: false, collapseId: 'x'.repeat(80), ttl: 90 * 86_400 } }),
      't',
      0,
    )
    expect(built?.headers['apns-priority']).toBe('5')
    expect(built?.headers['apns-collapse-id']).toBe('x'.repeat(64))
    expect(built?.headers['apns-expiration']).toBe(String(28 * 86_400))
    expect(ttlOf({ ttl: -5 })).toBe(0)
  })

  test('a 5 KB body is cut to fit in 4 KB for APNs and for FCM, and says so', () => {
    const long = content({ body: 'é'.repeat(2600) })
    expect(bytes(long.body as string)).toBeGreaterThan(5000)
    const apns = buildApns(long, 't', 0)
    expect(apns?.truncated).toBe(true)
    expect(bytes(apns?.body as string)).toBeLessThanOrEqual(4096)
    expect(JSON.parse(apns?.body as string).aps.alert.body).toMatch(/…$/)
    const fcm = buildFcm(long, { field: 'token', value: 'abc' })
    expect(fcm?.truncated).toBe(true)
    expect(bytes(fcm?.body as string)).toBeLessThanOrEqual(4096)
    expect(buildApns(content(), 't', 0)?.truncated).toBe(false)
  })

  test('a silent APNs push has content-available and nothing else in aps, type background and priority 5', () => {
    const built = buildApns(content({ options: { silent: true, urgent: true } }), 't', 0)
    expect(built?.headers).toMatchObject({ 'apns-push-type': 'background', 'apns-priority': '5' })
    expect(JSON.parse(built?.body as string).aps).toEqual({ 'content-available': 1 })
  })

  test('a visible FCM push is a notification message with high priority, a silent one is data only with normal priority', () => {
    const visible = JSON.parse(
      buildFcm(content({ options: { channelId: 'orders' } }), { field: 'token', value: 'abc' })?.body as string,
    )
    expect(visible.message).toMatchObject({
      token: 'abc',
      notification: { title: 'Shipped', body: 'Your order is on its way' },
      data: { torq_m: '01HZZZZZZZZZZZZZZZZZZZZZZZ', torq_u: 'shop://orders/9', order: '9' },
      android: {
        priority: 'high',
        ttl: '86400s',
        notification: { channel_id: 'orders', tag: '01HZZZZZZZZZZZZZZZZZZZZZZZ' },
      },
    })
    const silent = JSON.parse(
      buildFcm(content({ options: { silent: true } }), { field: 'token', value: 'abc' })?.body as string,
    )
    expect(silent.message.notification).toBeUndefined()
    expect(silent.message.android).toEqual({ priority: 'normal', ttl: '86400s' })
  })

  test('an FID goes in message.fid and reserved data keys are dropped', () => {
    const built = JSON.parse(
      buildFcm(content({ data: { from: 'x', 'google.a': 'x', 'gcm.b': 'x', message_type: 'x', ok: 'y' } }), {
        field: 'fid',
        value: 'fid-1',
      })?.body as string,
    )
    expect(built.message.fid).toBe('fid-1')
    expect(built.message.token).toBeUndefined()
    expect(Object.keys(built.message.data).sort()).toEqual(['ok', 'torq_m', 'torq_u'])
  })

  test('olderThan compares numerically and the floor is 0.8.0', () => {
    expect(MIN_SILENT_NITRO_IOS).toBe('0.8.0')
    expect(olderThan('0.7.9', '0.8.0')).toBe(true)
    expect(olderThan('0.6.9', '0.7.0')).toBe(true)
    expect(olderThan('0.7.0', '0.7.0')).toBe(false)
    expect(olderThan('0.10.0', '0.7.0')).toBe(false)
    expect(olderThan('1.0.0-beta.1', '0.7.0')).toBe(false)
  })
})

/** A silent push to an install, made the way a workflow's silent step will be. */
async function silentPush(run: Pushing, db: Database, installId: string, now: Date): Promise<string> {
  const id = enqueueTestPush(db, {
    appId: APP,
    installId,
    title: 't',
    body: 'b',
    actor: 'test',
    now,
    options: { silent: true },
  })
  if (id === null) throw new Error('no such install')
  await sendAndSettle(run.engine, now)
  return id
}

describe('pushes through the engine', () => {
  test('a body that does not fit is cut, and the delivery says truncated', async () => {
    const run = await startPush()
    await uploadApns(run.server)
    const { installId } = await pushableInstall(run.server)
    // 4-byte characters: the route's 2,000-character limit lets through 1,000 of them, 4,000 bytes, and with the rest of the payload that is over 4 KB.
    const id = await testPush(run.server, installId, { body: '😀'.repeat(1000) })
    await sendAndSettle(run.engine)
    expect(await deliveryOf(run.server, id, installId)).toMatchObject({ status: 'sent' })
    expect((await row(run.server, 'SELECT reason FROM notify_deliveries WHERE message_id = ?', id))?.reason).toBe(
      'truncated',
    )
    expect(bytes(run.apns.requests[0]?.body as string)).toBeLessThanOrEqual(4096)
  })

  test('a silent push to a NitroUI iOS install on 0.7.0 is skipped sdk_too_old and on 0.8.0 is sent as background', async () => {
    const run = await startPush()
    await uploadApns(run.server)
    const db = rawDb(run.config)
    const old = await pushableInstall(run.server, { sdkVersion: '0.7.0' })
    const current = await pushableInstall(run.server, { sdkVersion: '0.8.0' })
    const skipped = await silentPush(run, db, old.installId, new Date())
    expect(run.apns.requests).toHaveLength(0)
    expect(await row(run.server, 'SELECT status, reason FROM notify_messages WHERE id = ?', skipped)).toEqual({
      status: 'skipped',
      reason: 'sdk_too_old',
    })
    const sent = await silentPush(run, db, current.installId, new Date())
    expect(run.apns.requests).toHaveLength(1)
    expect(run.apns.requests[0]?.headers).toMatchObject({ 'apns-push-type': 'background', 'apns-priority': '5' })
    expect((await deliveryOf(run.server, sent, current.installId))?.status).toBe('sent')
    // An old React Native SDK is no NitroUI one: the rule is about NitroUI's background-launch counting.
    const reactNative = await pushableInstall(run.server, { framework: 'react-native', sdkVersion: '0.1.0' })
    await silentPush(run, db, reactNative.installId, new Date())
    expect(run.apns.requests).toHaveLength(2)
  })

  test('a third silent push to one install within an hour is skipped silent_rate', async () => {
    const run = await startPush()
    await uploadApns(run.server)
    const db = rawDb(run.config)
    const { installId } = await pushableInstall(run.server)
    const start = new Date()
    const ids: string[] = []
    for (let n = 0; n < 3; n++) ids.push(await silentPush(run, db, installId, new Date(start.getTime() + n * 60_000)))
    expect(run.apns.requests).toHaveLength(2)
    expect(await row(run.server, 'SELECT status, reason FROM notify_messages WHERE id = ?', ids[2] as string)).toEqual({
      status: 'skipped',
      reason: 'silent_rate',
    })
    // An hour after the first, there is room again.
    const later = await silentPush(run, db, installId, new Date(start.getTime() + 61 * 60_000))
    expect((await deliveryOf(run.server, later, installId))?.status).toBe('sent')
  })

  test('an Android install gets a notification message, or a data message when silent', async () => {
    const run = await startPush()
    await uploadFcm(run.server)
    const db = rawDb(run.config)
    const { installId } = await pushableInstall(run.server, {
      platform: 'android',
      framework: 'react-native',
      provider: 'fcm',
      apnsEnvironment: undefined,
    })
    await testPush(run.server, installId)
    await sendAndSettle(run.engine)
    await silentPush(run, db, installId, new Date())
    const [visible, silent] = run.fcm.requests.map((request) => request.json.message as Record<string, unknown>)
    expect(visible?.notification).toBeDefined()
    expect(visible?.android).toMatchObject({ priority: 'high' })
    expect(silent?.notification).toBeUndefined()
    expect(silent?.android).toMatchObject({ priority: 'normal' })
  })

  test('an install with no token, or with notifications denied, gets no delivery', async () => {
    const run = await startPush()
    await uploadApns(run.server)
    const none = await pushableInstall(run.server, { deviceToken: null })
    const denied = await pushableInstall(run.server, { permission: 'denied' })
    const first = await testPush(run.server, none.installId)
    const second = await testPush(run.server, denied.installId)
    await sendAndSettle(run.engine)
    expect(await row(run.server, 'SELECT status, reason FROM notify_messages WHERE id = ?', first)).toEqual({
      status: 'skipped',
      reason: 'no_token',
    })
    expect(await row(run.server, 'SELECT status, reason FROM notify_messages WHERE id = ?', second)).toEqual({
      status: 'skipped',
      reason: 'permission_denied',
    })
    expect(run.apns.requests).toHaveLength(0)
  })
})
