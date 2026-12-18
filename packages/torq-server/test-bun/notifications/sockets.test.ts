import { describe, expect, test } from 'bun:test'
import {
  APP,
  addUserKey,
  askTicket,
  changeInbox,
  deviceHeaders,
  inboxOf,
  openSocket,
  pushableInstall,
  pushWorkflow,
  rawUpgrade,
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
import type { SocketOptions } from '../../src/notifications/sockets'

async function ready(sockets?: SocketOptions) {
  const run = await startPush({ sockets })
  await uploadApns(run.server)
  const key = await addUserKey(run.server)
  await pushWorkflow(run.server, workflowOf([{ type: 'inbox', title: 'Order {{ data.order }}' }]))
  return { ...run, key }
}

type Ready = Awaited<ReturnType<typeof ready>>

async function signedIn(r: Ready, userId: string) {
  const install = await pushableInstall(r.server)
  await signIn(r.server, install, userId, r.key)
  return { ...install, token: () => userToken(r.key, { sub: userId }) }
}

async function socketFor(r: Ready, device: Awaited<ReturnType<typeof signedIn>>) {
  return openSocket(r.server, await ticketFor(r.server, device, await device.token()))
}

async function deliver(r: Ready, userId: string, order: string) {
  await trigger(r.server, 'order-shipped', { recipients: [userId], data: { order } })
  await settle(r.engine)
}

describe('inbox sockets', () => {
  test('a ticket works once', async () => {
    const r = await ready()
    const phone = await signedIn(r, 'u1')
    const ticket = await ticketFor(r.server, phone, await phone.token())
    const first = await openSocket(r.server, ticket)
    expect(first.ws.readyState).toBe(WebSocket.OPEN)
    const again = await rawUpgrade(r.server, ticket)
    expect(again.status).toBe(401)
    expect(await again.json()).toMatchObject({ error: 'ticket' })
    expect((await rawUpgrade(r.server, 'made-up')).status).toBe(401)
  })

  test('a ticket expires after 60 seconds', async () => {
    let clock = Date.now()
    const r = await ready({ now: () => clock })
    const phone = await signedIn(r, 'u1')
    const answer = await askTicket(r.server, phone, await phone.token())
    const { ticket, expiresAt } = (await answer.json()) as { ticket: string; expiresAt: string }
    expect(Date.parse(expiresAt) - clock).toBe(60_000)
    clock += 59_000
    // Not at the edge: this one still opens.
    const fresh = await ticketFor(r.server, phone, await phone.token())
    await openSocket(r.server, fresh)
    clock += 1_000
    const expired = await rawUpgrade(r.server, ticket)
    expect(expired.status).toBe(401)
    expect(await expired.json()).toMatchObject({ error: 'ticket' })
  })

  test('a plain request to the socket route, or with no ticket, opens nothing', async () => {
    const r = await ready()
    const phone = await signedIn(r, 'u1')
    const ticket = await ticketFor(r.server, phone, await phone.token())
    const plain = await fetch(`http://127.0.0.1:${r.server.port}/v1/notify/inbox/socket?ticket=${ticket}`)
    expect(plain.status).toBe(400)
    // The ticket was not spent by it.
    await openSocket(r.server, ticket)
    expect((await rawUpgrade(r.server, '')).status).toBe(401)
  })

  test('a new message reaches an open socket within 2 seconds, and only its recipient’s', async () => {
    const r = await ready()
    const phone = await signedIn(r, 'u1')
    const stranger = await signedIn(r, 'u2')
    const socket = await socketFor(r, phone)
    const other = await socketFor(r, stranger)
    const started = Date.now()
    await deliver(r, 'u1', '7')
    const frame = await socket.next('message', 2000)
    expect(Date.now() - started).toBeLessThan(2000)
    expect(frame.item).toMatchObject({ title: 'Order 7', workflow: 'order-shipped', readAt: null })
    const listed = (await inboxOf(r.server, phone, await phone.token())).items[0]
    expect((frame.item as { id: string }).id).toBe(listed?.id as string)
    await Bun.sleep(100)
    expect(other.frames).toEqual([])
  })

  test('a read sends a status frame to the recipient’s other socket', async () => {
    const r = await ready()
    const here = await signedIn(r, 'u1')
    const there = await signedIn(r, 'u1')
    await deliver(r, 'u1', '1')
    await deliver(r, 'u1', '2')
    const [newest, oldest] = (await inboxOf(r.server, here, await here.token())).items.map((item) => item.id) as [
      string,
      string,
    ]
    const elsewhere = await socketFor(r, there)

    const read = await changeInbox(r.server, here, { ids: [oldest], set: 'read' }, await here.token())
    expect(read.status).toBe(200)
    expect(await elsewhere.next('status')).toEqual({ type: 'status', ids: [oldest], set: 'read', unread: 1 })
    // A change that changes nothing sends nothing; one for everything says so.
    await changeInbox(r.server, here, { ids: [oldest], set: 'read' }, await here.token())
    await changeInbox(r.server, here, { all: true, set: 'read' }, await here.token())
    expect(await elsewhere.next('status')).toEqual({ type: 'status', ids: null, set: 'read', unread: 0 })
    await Bun.sleep(100)
    expect(elsewhere.frames).toEqual([])
    expect(newest).not.toBe(oldest)
  })

  test('a sixth ticket for a recipient with five open sockets answers 429 with Retry-After', async () => {
    const r = await ready()
    const phone = await signedIn(r, 'u1')
    const sockets = []
    for (let n = 0; n < 5; n++) sockets.push(await socketFor(r, phone))
    const sixth = await askTicket(r.server, phone, await phone.token())
    expect(sixth.status).toBe(429)
    expect(sixth.headers.get('retry-after')).toBe('60')
    expect(await sixth.json()).toMatchObject({ error: 'rate_limited' })
    // Another recipient is not held back, and a closed socket frees a place.
    const other = await signedIn(r, 'u2')
    expect((await askTicket(r.server, other, await other.token())).status).toBe(200)
    sockets[0]?.ws.close()
    await sockets[0]?.closed
    await Bun.sleep(50)
    expect((await askTicket(r.server, phone, await phone.token())).status).toBe(200)
  })

  test('tickets asked for before the sockets open cannot pass the cap', async () => {
    const r = await ready()
    const phone = await signedIn(r, 'u1')
    const tickets = []
    for (let n = 0; n < 7; n++) tickets.push(await ticketFor(r.server, phone, await phone.token()))
    const opened = []
    for (const ticket of tickets.slice(0, 5)) opened.push(await openSocket(r.server, ticket))
    const sixth = await rawUpgrade(r.server, tickets[5] as string)
    expect(sixth.status).toBe(429)
    expect(sixth.headers.get('retry-after')).toBe('60')
    expect(opened).toHaveLength(5)
  })

  test('signing in as another user closes the first user’s sockets', async () => {
    const r = await ready()
    const phone = await signedIn(r, 'u1')
    const socket = await socketFor(r, phone)
    const stale = await ticketFor(r.server, phone, await phone.token())
    await signIn(r.server, phone, 'u2', r.key)
    expect(await socket.closed).toBe(4001)
    // A ticket asked for as the first user does not open a socket for the second.
    expect((await rawUpgrade(r.server, stale)).status).toBe(401)
    // Signing out ends the second user's socket too.
    const second = await openSocket(r.server, await ticketFor(r.server, phone, await userToken(r.key, { sub: 'u2' })))
    const out = await send(r.server, '/v1/notify/identify', {
      method: 'DELETE',
      headers: deviceHeaders(phone),
      body: { appId: APP, installId: phone.installId },
    })
    expect(out.status).toBe(204)
    expect(await second.closed).toBe(4001)
  })

  test('stopping the server closes the sockets', async () => {
    const r = await ready()
    const phone = await signedIn(r, 'u1')
    const socket = await socketFor(r, phone)
    await r.server.stop()
    expect(await socket.closed).toBe(1001)
  })

  test('a socket with no client frames stays open past its idle timeout because of the pings', async () => {
    // Bun rounds an idle timeout under 8 seconds up to 8. The server's pings come every second here; a second server
    // that pings only once an hour is the control, so the test shows the pings are what keeps the first one open.
    const pinging = await ready({ idleTimeoutSeconds: 8, pingIntervalMs: 1000 })
    const silent = await ready({ idleTimeoutSeconds: 8, pingIntervalMs: 3_600_000 })
    const first = await signedIn(pinging, 'u1')
    const second = await signedIn(silent, 'u1')
    const [a, b] = await Promise.all([socketFor(pinging, first), socketFor(silent, second)])
    const outcome = await Promise.race([b.closed.then(() => 'closed'), Bun.sleep(20_000).then(() => 'open')])
    expect(outcome).toBe('closed')
    expect(a.ws.readyState).toBe(WebSocket.OPEN)
    expect(a.frames.length).toBeGreaterThanOrEqual(4)
    expect(a.frames.every((frame) => frame.type === 'ping')).toBe(true)
  }, 40_000)
})
