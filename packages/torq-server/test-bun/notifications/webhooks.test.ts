import { describe, expect, test } from 'bun:test'
import { signature } from '../../src/alerts/deliver'
import { RETRY_AFTER_MINUTES } from '../../src/checks/alerts'
import {
  APP,
  HOOK_HOST,
  addWebhook,
  backend,
  changeInbox,
  fakeHooks,
  pushableInstall,
  pushWorkflow,
  row,
  rows,
  seedPersonalToken,
  seedServiceToken,
  send,
  settle,
  startPush,
  testPush,
  trigger,
  uploadApns,
  workflowOf,
  deviceHeaders,
} from './helpers'

const MINUTE = 60_000
const after = (from: Date, ms: number) => new Date(from.getTime() + ms)

interface EventRow {
  id: string
  webhook_id: string
  type: string
  payload: string
  attempts: number
  next_at: string | null
  sent_at: string | null
  error: string | null
}

const eventsOf = (server: Parameters<typeof rows>[0], type?: string) =>
  rows<EventRow>(
    server,
    `SELECT * FROM notify_events ${type === undefined ? '' : 'WHERE type = ?'} ORDER BY id`,
    ...(type === undefined ? [] : [type]),
  )

async function ready(answer?: Parameters<typeof fakeHooks>[0]) {
  const hooks = fakeHooks(answer)
  const run = await startPush({ fetch: hooks.fetch })
  await uploadApns(run.server)
  return { ...run, hooks }
}

describe('webhook targets', () => {
  test('a private, plain or credentialed URL is refused when the webhook is made', async () => {
    const { server } = await ready()
    for (const url of [
      'https://10.0.0.1/hook',
      'https://127.0.0.1/hook',
      'https://[::1]/hook',
      'https://localhost/hook',
      'https://intranet/hook',
      'https://printer.local/hook',
      'http://hooks.example.com/hook',
      'https://user:pass@hooks.example.com/hook',
      'ftp://hooks.example.com/hook',
      'not a url',
    ]) {
      const answer = await backend(server, '/webhooks', { method: 'POST', body: { url, events: ['message.sent'] } })
      expect([url, answer.status, ((await answer.json()) as { error: string }).error]).toEqual([
        url,
        400,
        'invalid_request',
      ])
    }
    expect(await rows(server, 'SELECT id FROM notify_webhooks')).toEqual([])
  })

  test('the events are checked', async () => {
    const { server } = await ready()
    for (const events of [undefined, [], ['message.sent', 'message.nope'], 'message.sent', [1]]) {
      const answer = await backend(server, '/webhooks', { method: 'POST', body: { url: `${HOOK_HOST}/x`, events } })
      expect(answer.status).toBe(400)
    }
    const extra = await backend(server, '/webhooks', {
      method: 'POST',
      body: { url: `${HOOK_HOST}/x`, events: ['message.sent'], secret: 'mine' },
    })
    expect(extra.status).toBe(400)
  })

  test('the secret is shown once, and nothing lists or logs it again', async () => {
    const { server, logs, engine } = await ready()
    const { id, secret } = await addWebhook(server, ['message.sent'], '/torq/token-in-the-path')
    expect(secret).toMatch(/^whsec_/)
    const listed = await (await backend(server, '/webhooks')).text()
    expect(listed).not.toContain(secret)
    expect(listed).not.toContain('token-in-the-path')
    expect(JSON.parse(listed).items).toEqual([
      expect.objectContaining({ id, url: `${HOOK_HOST}/…`, events: ['message.sent'], enabled: true, lastError: null }),
    ])
    await settle(engine)
    expect(logs.join('\n')).not.toContain(secret)
    const audit = await rows<{ detail: string }>(
      server,
      "SELECT detail FROM audit WHERE action LIKE 'notify.webhook.%'",
    )
    expect(JSON.stringify(audit)).not.toContain(secret)
  })

  test('an app has at most 10 webhooks, and removing one deletes its waiting events', async () => {
    const { server } = await ready()
    const ids: string[] = []
    for (let n = 0; n < 10; n++) ids.push((await addWebhook(server, ['message.sent'])).id)
    const over = await backend(server, '/webhooks', {
      method: 'POST',
      body: { url: `${HOOK_HOST}/x`, events: ['message.sent'] },
    })
    expect(over.status).toBe(409)
    const first = ids[0] as string
    await server.env.DB.prepare(
      `INSERT INTO notify_events (id, webhook_id, recipient, type, payload, next_at) VALUES ('e1', ?, 'u:a', 'message.sent', '{}', '2030-01-01T00:00:00.000Z')`,
    )
      .bind(first)
      .run()
    expect((await backend(server, `/webhooks/${first}`, { method: 'DELETE' })).status).toBe(204)
    expect(await rows(server, 'SELECT id FROM notify_events')).toEqual([])
    expect((await backend(server, `/webhooks/${first}`, { method: 'DELETE' })).status).toBe(404)
    expect((await backend(server, '/webhooks/nope/test', { method: 'POST' })).status).toBe(404)
  })

  test('only an owner or the admin token manages webhooks; a notifier token and a viewer are refused', async () => {
    const { server } = await ready()
    const notifier = await seedServiceToken(server, 'notifier')
    const releaser = await seedServiceToken(server, 'releaser')
    const viewer = await seedPersonalToken(server, 'viewer')
    const owner = await seedPersonalToken(server, 'owner')
    for (const headers of [notifier, releaser, viewer]) {
      expect((await send(server, `/v1/notify/apps/${APP}/webhooks`, { headers })).status).toBe(403)
    }
    expect((await send(server, `/v1/notify/apps/${APP}/webhooks`, { headers: owner })).status).toBe(200)
  })

  test('the test route sends one signed event and answers the status the target gave', async () => {
    let status = 200
    const { server, hooks } = await ready(() => status)
    const { id, secret } = await addWebhook(server, ['message.sent'])
    expect(await (await backend(server, `/webhooks/${id}/test`, { method: 'POST' })).json()).toEqual({ status: 200 })
    status = 503
    expect(await (await backend(server, `/webhooks/${id}/test`, { method: 'POST' })).json()).toEqual({ status: 503 })
    const call = hooks.calls[0]
    const body = JSON.parse(call?.body ?? '{}') as { type: string }
    expect(body.type).toBe('webhook.test')
    expect(call?.redirect).toBe('manual')
    expect(call?.headers['x-torq-event']).toBe('webhook.test')
    const stamp = /^t=(\d+),v1=[0-9a-f]{64}$/.exec(call?.headers['x-torq-signature'] ?? '')
    expect(stamp).not.toBeNull()
    expect(call?.headers['x-torq-signature']).toBe(
      await signature(secret, call?.body ?? '', new Date(Number(stamp?.[1]) * 1000)),
    )
    // Nothing is written to the outbox by a test.
    expect(await eventsOf(server)).toEqual([])
  })

  test('a target that is not reachable answers status 0', async () => {
    const { server } = await ready(() => 'fail')
    const { id } = await addWebhook(server, ['message.sent'])
    expect(await (await backend(server, `/webhooks/${id}/test`, { method: 'POST' })).json()).toEqual({ status: 0 })
  })
})

describe('sending events', () => {
  test("a delivered event's signature verifies with signature(), and its body names the message", async () => {
    const { server, engine, hooks, logs } = await ready()
    const { id, secret } = await addWebhook(server, ['message.sent'])
    const phone = await pushableInstall(server)
    const messageId = await testPush(server, phone.installId)
    const base = new Date()
    await settle(engine, base, 3)

    expect(hooks.calls).toHaveLength(1)
    const call = hooks.calls[0]
    expect(call?.url).toBe(`${HOOK_HOST}/torq`)
    expect(call?.redirect).toBe('manual')
    const stamp = /^t=(\d+),v1=[0-9a-f]{64}$/.exec(call?.headers['x-torq-signature'] ?? '')
    expect(call?.headers['x-torq-signature']).toBe(
      await signature(secret, call?.body ?? '', new Date(Number(stamp?.[1]) * 1000)),
    )
    // A body that was changed no longer matches.
    expect(call?.headers['x-torq-signature']).not.toBe(
      await signature(secret, `${call?.body}x`, new Date(Number(stamp?.[1]) * 1000)),
    )
    const payload = JSON.parse(call?.body ?? '{}')
    const [event] = await eventsOf(server)
    expect(payload).toEqual({
      id: event?.id,
      type: 'message.sent',
      appId: APP,
      createdAt: expect.any(String),
      message: {
        id: messageId,
        runId: expect.any(String),
        workflow: null,
        channel: 'push',
        recipient: { install: phone.installId },
        status: 'sent',
        reason: null,
      },
    })
    expect(call?.headers['x-torq-event']).toBe('message.sent')
    expect(event).toMatchObject({ webhook_id: id, attempts: 1, error: null, next_at: null })
    expect(event?.sent_at).not.toBeNull()
    expect(logs.join('\n')).not.toContain(secret)
  })

  test('a webhook gets only the events it asked for', async () => {
    const { server, engine, hooks } = await ready()
    await addWebhook(server, ['message.bounced'])
    const phone = await pushableInstall(server)
    await testPush(server, phone.installId)
    await settle(engine)
    expect(hooks.calls).toEqual([])
    expect(await eventsOf(server)).toEqual([])
  })

  test('a failing target is retried on the alert schedule, then given up', async () => {
    const { server, engine, hooks } = await ready(() => 500)
    const { id } = await addWebhook(server, ['message.sent'])
    const phone = await pushableInstall(server)
    await testPush(server, phone.installId)
    const base = new Date()
    // A slice that sends the push, one that writes its answer and sends the event, one that writes the event's answer.
    await settle(engine, base, 3)
    expect(hooks.calls).toHaveLength(1)

    let at = base
    const waits = [...RETRY_AFTER_MINUTES]
    for (const [index, minutes] of waits.entries()) {
      const [event] = await eventsOf(server)
      expect(event?.attempts).toBe(index + 1)
      expect(event?.sent_at).toBeNull()
      expect(event?.error).toBe('answered 500')
      expect(Date.parse(event?.next_at ?? '') - at.getTime()).toBe(minutes * MINUTE)
      // One minute short of the wait sends nothing; the wait itself sends once.
      const before = hooks.calls.length
      await settle(engine, after(at, minutes * MINUTE - MINUTE), 3)
      expect(hooks.calls).toHaveLength(before)
      at = after(at, minutes * MINUTE)
      await settle(engine, at, 3)
      expect(hooks.calls).toHaveLength(before + 1)
    }
    const [done] = await eventsOf(server)
    expect(done).toMatchObject({ attempts: RETRY_AFTER_MINUTES.length + 1, error: 'answered 500', next_at: null })
    expect(done?.sent_at).not.toBeNull()
    // The webhook shows the error once it has failed four times, and nothing is sent again.
    const listed = (await (await backend(server, '/webhooks')).json()) as { items: { lastError: string | null }[] }
    expect(listed.items[0]?.lastError).toBe('answered 500')
    await settle(engine, after(at, 24 * 60 * MINUTE), 3)
    expect(hooks.calls).toHaveLength(RETRY_AFTER_MINUTES.length + 1)
    expect(await row(server, 'SELECT id FROM notify_webhooks WHERE id = ?', id)).not.toBeNull()
  })

  test('a later success ends the event and clears the webhook error', async () => {
    const { server, engine, hooks } = await ready((_, n) => (n <= 4 ? 'fail' : 200))
    await addWebhook(server, ['message.sent'])
    const phone = await pushableInstall(server)
    await testPush(server, phone.installId)
    let at = new Date()
    await settle(engine, at, 3)
    for (const minutes of RETRY_AFTER_MINUTES.slice(0, 3)) {
      at = after(at, minutes * MINUTE)
      await settle(engine, at, 3)
    }
    let listed = (await (await backend(server, '/webhooks')).json()) as { items: { lastError: string | null }[] }
    expect(listed.items[0]?.lastError).toBe('could not connect')
    at = after(at, (RETRY_AFTER_MINUTES[3] as number) * MINUTE)
    await settle(engine, at, 3)
    expect(hooks.calls).toHaveLength(5)
    const [event] = await eventsOf(server)
    expect(event).toMatchObject({ attempts: 5, error: null })
    listed = (await (await backend(server, '/webhooks')).json()) as { items: { lastError: string | null }[] }
    expect(listed.items[0]?.lastError).toBeNull()
  })

  test('a slice sends at most 50 events, with at most 10 in flight', async () => {
    let open = 0
    let peak = 0
    let started = 0
    const release: (() => void)[] = []
    const hooked = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (!url.startsWith(HOOK_HOST)) return fetch(input, init)
      open++
      started++
      peak = Math.max(peak, open)
      await new Promise<void>((resolve) => release.push(resolve))
      open--
      return new Response(null, { status: 200 })
    }) as unknown as typeof fetch
    const run = await startPush({ fetch: hooked })
    await addWebhook(run.server, ['message.skipped'])
    // 120 events that are due.
    const at = new Date().toISOString()
    for (let n = 0; n < 120; n++) {
      await run.server.env.DB.prepare(
        `INSERT INTO notify_events (id, webhook_id, recipient, type, payload, next_at)
         SELECT 'e' || ?, id, 'u:x', 'message.skipped', '{}', ? FROM notify_webhooks`,
      )
        .bind(String(n).padStart(3, '0'), at)
        .run()
    }
    /** Lets every request that is waiting answer, until the slice returns. */
    const drain = async (slice: Promise<void>) => {
      let finished = false
      void slice.then(() => (finished = true))
      while (!finished) {
        for (const done of release.splice(0)) done()
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
    }
    const first = run.engine.slice(new Date())
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(open).toBe(10)
    await drain(first)
    expect(started).toBe(50)
    // The next slice writes those answers and takes 50 more.
    await drain(run.engine.slice(new Date()))
    expect(started).toBe(100)
    await drain(run.engine.slice(new Date()))
    expect(started).toBe(120)
    expect(peak).toBe(10)
    await run.engine.slice(new Date())
    expect(await rows(run.server, 'SELECT id FROM notify_events WHERE sent_at IS NULL')).toEqual([])
  })
})

describe('events the engine and the inbox write', () => {
  test('a bounce writes one message.bounced event for each subscribed webhook', async () => {
    const { server, engine, apns } = await ready()
    const first = await addWebhook(server, ['message.bounced', 'message.sent'])
    const second = await addWebhook(server, ['message.bounced'])
    await addWebhook(server, ['message.sent'])
    const phone = await pushableInstall(server)
    apns.script({ status: 410, reason: 'Unregistered', timestamp: Date.now() + 5000 })
    const messageId = await testPush(server, phone.installId)
    await settle(engine)

    const bounced = await eventsOf(server, 'message.bounced')
    expect(bounced.map((event) => event.webhook_id).sort()).toEqual([first.id, second.id].sort())
    for (const event of bounced) {
      expect(JSON.parse(event.payload)).toMatchObject({
        type: 'message.bounced',
        message: { id: messageId, status: 'bounced', reason: 'Unregistered' },
      })
    }
    expect(await eventsOf(server, 'message.sent')).toEqual([])
  })

  test('undelivered and skipped messages and finished runs write events', async () => {
    const { server, engine, hooks } = await ready()
    await addWebhook(server, ['message.skipped', 'message.undelivered', 'run.completed', 'run.failed'])
    await pushWorkflow(server, workflowOf([{ type: 'push', title: 'Hi' }]))
    await pushWorkflow(
      server,
      workflowOf(
        [
          { type: 'delay', until: '{{ data.when }}' },
          { type: 'push', title: 'Late' },
        ],
        { key: 'late' },
      ),
    )
    // No token: the push is skipped and the run completes.
    const quiet = await pushableInstall(server, { deviceToken: null })
    await trigger(server, 'order-shipped', { recipients: [{ install: quiet.installId }] })
    await settle(engine)
    // A run that fails.
    await trigger(server, 'late', { recipients: [{ install: quiet.installId }], data: { when: 'whenever' } })
    await settle(engine)
    expect(hooks.calls.map((call) => (JSON.parse(call.body) as { type: string }).type).sort()).toEqual([
      'message.skipped',
      'run.completed',
      'run.failed',
    ])
    const [failed] = await eventsOf(server, 'run.failed')
    expect(JSON.parse(failed?.payload ?? '{}').run).toMatchObject({
      workflow: 'late',
      recipient: { install: quiet.installId },
      state: 'failed',
      reason: 'bad_until',
    })
    const [skipped] = await eventsOf(server, 'message.skipped')
    expect(JSON.parse(skipped?.payload ?? '{}').message).toMatchObject({
      workflow: 'order-shipped',
      status: 'skipped',
      reason: 'no_token',
    })
  })

  test('a push the provider refuses for good writes message.undelivered', async () => {
    const { server, engine, apns } = await ready()
    await addWebhook(server, ['message.undelivered'])
    const phone = await pushableInstall(server)
    apns.script({ status: 400, reason: 'BadCollapseId' })
    const messageId = await testPush(server, phone.installId)
    await settle(engine)
    const [event] = await eventsOf(server, 'message.undelivered')
    expect(JSON.parse(event?.payload ?? '{}').message).toMatchObject({
      id: messageId,
      status: 'undelivered',
      reason: 'BadCollapseId',
    })
  })

  test('inbox changes write seen, read, archived and interacted events once each, and unread none', async () => {
    const { server, engine } = await ready()
    await pushWorkflow(server, workflowOf([{ type: 'inbox', title: 'Hello' }]))
    const phone = await pushableInstall(server)
    await addWebhook(server, ['message.seen', 'message.read', 'message.archived', 'message.interacted'])
    for (let n = 0; n < 4; n++) await trigger(server, 'order-shipped', { recipients: [{ install: phone.installId }] })
    await settle(engine)
    const items = (
      (await (
        await send(server, `/v1/notify/inbox?appId=${APP}&installId=${phone.installId}`, {
          headers: deviceHeaders(phone),
        })
      ).json()) as { items: { id: string }[] }
    ).items
    expect(items).toHaveLength(4)
    const [a, b, c, d] = items.map((item) => item.id) as [string, string, string, string]
    const change = (ids: string[], set: string) => changeInbox(server, phone, { ids, set })
    await change([a], 'seen')
    await change([a], 'seen')
    await change([b], 'read')
    await change([c], 'archived')
    await change([d], 'interacted')
    await change([b], 'unread')
    await change([c], 'unarchived')
    const types = (await eventsOf(server))
      .map((event) => `${event.type} ${JSON.parse(event.payload).message.id}`)
      .sort()
    expect(types).toEqual(
      [`message.seen ${a}`, `message.read ${b}`, `message.archived ${c}`, `message.interacted ${d}`].sort(),
    )
    const payload = JSON.parse((await eventsOf(server, 'message.read'))[0]?.payload ?? '{}')
    expect(payload.message).toMatchObject({
      channel: 'inbox',
      workflow: 'order-shipped',
      recipient: { install: phone.installId },
    })
  })

  test('opening a push writes message.interacted once', async () => {
    const { server, engine } = await ready()
    await addWebhook(server, ['message.interacted'])
    const phone = await pushableInstall(server)
    const messageId = await testPush(server, phone.installId)
    await settle(engine)
    const open = () =>
      send(server, '/v1/notify/opened', {
        method: 'POST',
        headers: deviceHeaders(phone),
        body: { appId: APP, installId: phone.installId, messageId },
      })
    expect((await open()).status).toBe(204)
    expect((await open()).status).toBe(204)
    expect(await eventsOf(server, 'message.interacted')).toHaveLength(1)
  })
})
