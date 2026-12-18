import { describe, expect, test } from 'bun:test'
import {
  APP,
  addUserKey,
  askTicket,
  changeInbox,
  inboxOf,
  pushableInstall,
  pushWorkflow,
  readInbox,
  rows,
  send,
  settle,
  signIn,
  startPush,
  trigger,
  uploadApns,
  userToken,
  workflowOf,
  deviceHeaders,
} from './helpers'

const inboxSteps = [
  { type: 'inbox', title: 'Order {{ data.order }}', body: 'Shipped', data: { order: '{{ data.order }}' } },
]

async function ready(steps: unknown[] = inboxSteps) {
  const run = await startPush()
  await uploadApns(run.server)
  const key = await addUserKey(run.server)
  await pushWorkflow(run.server, workflowOf(steps))
  return { ...run, key }
}

type Ready = Awaited<ReturnType<typeof ready>>

/** A signed-in install and a function that makes its user token. */
async function signedIn(r: Ready, userId: string) {
  const install = await pushableInstall(r.server)
  await signIn(r.server, install, userId, r.key)
  return { ...install, token: () => userToken(r.key, { sub: userId }) }
}

async function deliver(r: Ready, recipient: unknown, order: string) {
  await trigger(r.server, 'order-shipped', { recipients: [recipient], data: { order } })
  await settle(r.engine)
}

describe('the inbox', () => {
  test("a user's inbox and an unbound install's inbox are separate", async () => {
    const r = await ready()
    const phone = await signedIn(r, 'u1')
    const second = await signedIn(r, 'u1')
    const anonymous = await pushableInstall(r.server)
    await deliver(r, 'u1', '1')
    await deliver(r, { install: anonymous.installId }, '2')

    const user = await inboxOf(r.server, phone, await phone.token())
    expect(user.items.map((item) => item.title)).toEqual(['Order 1'])
    expect(user.items[0]?.workflow).toBe('order-shipped')
    expect(user).toMatchObject({ unread: 1, unseen: 1, next: null })
    // The user's other phone reads the same inbox.
    expect((await inboxOf(r.server, second, await second.token())).items.map((item) => item.title)).toEqual(['Order 1'])

    const own = await inboxOf(r.server, anonymous)
    expect(own.items.map((item) => item.title)).toEqual(['Order 2'])
    // Another unbound install sees neither.
    const other = await pushableInstall(r.server)
    expect((await inboxOf(r.server, other)).items).toEqual([])
  })

  test('an install moved to another user cannot read the first user’s messages', async () => {
    const r = await ready()
    const phone = await signedIn(r, 'u1')
    await deliver(r, 'u1', '1')
    const first = await phone.token()
    expect((await inboxOf(r.server, phone, first)).items).toHaveLength(1)

    // The phone signs in as someone else.
    await signIn(r.server, phone, 'u2', r.key)
    const second = await userToken(r.key, { sub: 'u2' })
    expect((await inboxOf(r.server, phone, second)).items).toEqual([])
    // The first user's token no longer opens it, and neither does no token.
    const old = await readInbox(r.server, phone, first)
    expect(old.status).toBe(401)
    expect(await old.json()).toMatchObject({ error: 'user_token_invalid' })
    expect((await readInbox(r.server, phone)).status).toBe(401)
    expect((await askTicket(r.server, phone, first)).status).toBe(401)
    const change = await changeInbox(r.server, phone, { all: true, set: 'archived' }, first)
    expect(change.status).toBe(401)

    // Signed out, the install has an inbox of its own and does not see the first user's.
    const out = await send(r.server, '/v1/notify/identify', {
      method: 'DELETE',
      headers: deviceHeaders(phone),
      body: { appId: APP, installId: phone.installId },
    })
    expect(out.status).toBe(204)
    expect((await inboxOf(r.server, phone)).items).toEqual([])
    // The first user's message is untouched.
    const again = await signedIn(r, 'u1')
    expect((await inboxOf(r.server, again, await again.token())).items).toHaveLength(1)
  })

  test('a message written by an earlier step counts in the badge of a later push', async () => {
    const r = await ready([
      { type: 'inbox', title: 'One' },
      { type: 'inbox', title: 'Two' },
      { type: 'push', title: 'Hi', badge: 'inbox_unread' },
    ])
    const phone = await signedIn(r, 'u1')
    await deliver(r, 'u1', '1')
    const sent = r.apns.requests.map((request) => (request.json?.aps as { badge?: number }).badge)
    expect(sent).toEqual([2])
    // An archived message and a read one no longer count.
    const inbox = await inboxOf(r.server, phone, await phone.token())
    await changeInbox(r.server, phone, { ids: [inbox.items[0]?.id], set: 'read' }, await phone.token())
    await changeInbox(r.server, phone, { ids: [inbox.items[1]?.id], set: 'archived' }, await phone.token())
    await deliver(r, 'u1', '2')
    expect(r.apns.requests.map((request) => (request.json?.aps as { badge?: number }).badge)).toEqual([2, 2])
  })

  test('statuses change the counts, and an id of another recipient changes nothing', async () => {
    const r = await ready()
    const phone = await signedIn(r, 'u1')
    const other = await signedIn(r, 'u2')
    for (const order of ['1', '2', '3']) await deliver(r, 'u1', order)
    await deliver(r, 'u2', '9')
    const token = await phone.token()
    const all = await inboxOf(r.server, phone, token)
    expect(all.items.map((item) => item.title)).toEqual(['Order 3', 'Order 2', 'Order 1'])
    const [newest, middle, oldest] = all.items.map((item) => item.id) as [string, string, string]
    const foreign = (await inboxOf(r.server, other, await other.token())).items[0]?.id as string

    const answer = async (body: Record<string, unknown>) => {
      const response = await changeInbox(r.server, phone, body, token)
      expect(response.status).toBe(200)
      return ((await response.json()) as { unread: number }).unread
    }
    expect(await answer({ ids: [foreign], set: 'read' })).toBe(3)
    expect((await inboxOf(r.server, other, await other.token())).unread).toBe(1)

    expect(await answer({ ids: [oldest], set: 'seen' })).toBe(3)
    let now = await inboxOf(r.server, phone, token)
    expect(now).toMatchObject({ unread: 3, unseen: 2 })
    expect(now.items.find((item) => item.id === oldest)?.seenAt).not.toBeNull()

    expect(await answer({ ids: [oldest], set: 'read' })).toBe(2)
    expect(await answer({ ids: [middle], set: 'archived' })).toBe(1)
    now = await inboxOf(r.server, phone, token, '&status=unread')
    expect(now.items.map((item) => item.id)).toEqual([newest])
    expect((await inboxOf(r.server, phone, token, '&status=all')).items.map((item) => item.id)).toEqual([
      newest,
      oldest,
    ])
    expect((await inboxOf(r.server, phone, token, '&status=archived')).items.map((item) => item.id)).toEqual([middle])

    expect(await answer({ ids: [oldest], set: 'unread' })).toBe(2)
    expect(await answer({ ids: [middle], set: 'unarchived' })).toBe(3)
    // An interaction counts as a read.
    expect(await answer({ ids: [newest], set: 'interacted' })).toBe(2)
    const interacted = (await inboxOf(r.server, phone, token, '&status=all')).items.find((item) => item.id === newest)
    expect(interacted?.interactedAt).not.toBeNull()
    expect(interacted?.readAt).not.toBeNull()
    expect(await answer({ all: true, set: 'read' })).toBe(0)
    expect(await answer({ all: true, set: 'archived' })).toBe(0)
    expect((await inboxOf(r.server, phone, token, '&status=archived')).items).toHaveLength(3)
    expect(await answer({ all: true, set: 'unarchived' })).toBe(0)
    expect((await inboxOf(r.server, phone, token, '&status=archived')).items).toHaveLength(0)
  })

  test('a page ends with a cursor that reads the next page', async () => {
    const r = await ready()
    const phone = await signedIn(r, 'u1')
    for (const order of ['1', '2', '3', '4', '5']) await deliver(r, 'u1', order)
    const token = await phone.token()
    const first = await inboxOf(r.server, phone, token, '&limit=2')
    expect(first.items.map((item) => item.title)).toEqual(['Order 5', 'Order 4'])
    expect(first.next).not.toBeNull()
    const second = await inboxOf(r.server, phone, token, `&limit=2&before=${encodeURIComponent(first.next as string)}`)
    expect(second.items.map((item) => item.title)).toEqual(['Order 3', 'Order 2'])
    const third = await inboxOf(r.server, phone, token, `&limit=2&before=${encodeURIComponent(second.next as string)}`)
    expect(third.items.map((item) => item.title)).toEqual(['Order 1'])
    expect(third.next).toBeNull()
    for (const query of ['&limit=0', '&limit=101', '&limit=x', '&status=new', '&before=nope']) {
      expect((await readInbox(r.server, phone, token, query)).status).toBe(400)
    }
  })

  test('a message a preference turned off is not in the inbox', async () => {
    const r = await ready()
    const phone = await signedIn(r, 'u1')
    const token = await phone.token()
    const put = await send(r.server, '/v1/notify/preferences', {
      method: 'PUT',
      headers: deviceHeaders(phone, token),
      body: { appId: APP, installId: phone.installId, preferences: { channels: { inbox: false } } },
    })
    expect(put.status).toBe(200)
    await deliver(r, 'u1', '1')
    expect(await rows(r.server, "SELECT status FROM notify_messages WHERE channel = 'inbox'")).toEqual([
      { status: 'skipped' },
    ])
    expect(await inboxOf(r.server, phone, token)).toMatchObject({ items: [], unread: 0, unseen: 0 })
  })

  test('bad status bodies are refused', async () => {
    const r = await ready()
    const phone = await signedIn(r, 'u1')
    const token = await phone.token()
    for (const body of [
      { set: 'read' },
      { ids: ['a'], all: true, set: 'read' },
      { ids: [], set: 'read' },
      { ids: ['a'], set: 'deleted' },
      { ids: [1], set: 'read' },
      { all: false, set: 'read' },
      { ids: Array.from({ length: 101 }, (_, n) => String(n)), set: 'read' },
    ]) {
      expect((await changeInbox(r.server, phone, body, token)).status).toBe(400)
    }
    // No secret, no inbox.
    const bare = await send(r.server, `/v1/notify/inbox?appId=${APP}&installId=${phone.installId}`)
    expect(bare.status).toBe(401)
  })
})
