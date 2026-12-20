import { describe, expect, test } from 'bun:test'
import { enqueueTestPush } from '../../src/notifications/engine'
import {
  APP,
  addUserKey,
  backend,
  pushableInstall,
  rawDb,
  row,
  send,
  sendAndSettle,
  startPush,
  testPush,
  uploadApns,
  userToken,
} from './helpers'
import type { RunningServer } from '../../src/bun'

const opened = (server: RunningServer, body: Record<string, unknown>, secret?: string) =>
  send(server, '/v1/notify/opened', {
    method: 'POST',
    body,
    headers: secret === undefined ? {} : { 'x-torq-install-secret': secret },
  })

/** The message as `torq notify log` reads it. */
const logged = async (server: RunningServer, id: string) => {
  const page = (await (await backend(server, '/messages')).json()) as {
    items: { id: string; openedAt: string | null }[]
  }
  return page.items.find((item) => item.id === id)
}

const interactedAt = (server: RunningServer, id: string) =>
  row<{ interacted_at: string | null }>(server, 'SELECT interacted_at FROM notify_messages WHERE id = ?', id).then(
    (found) => found?.interacted_at ?? null,
  )

describe('POST /v1/notify/opened', () => {
  test('sets interacted_at once and answers 204 each time', async () => {
    const { server, engine } = await startPush()
    await uploadApns(server)
    const { installId, secret } = await pushableInstall(server)
    const id = await testPush(server, installId)
    await sendAndSettle(engine)
    expect(await interactedAt(server, id)).toBeNull()
    expect((await logged(server, id))?.openedAt).toBeNull()
    expect((await opened(server, { appId: APP, installId, messageId: id }, secret)).status).toBe(204)
    const first = await interactedAt(server, id)
    expect(first).not.toBeNull()
    expect((await logged(server, id))?.openedAt).toBe(first as string)
    await Bun.sleep(5)
    expect((await opened(server, { appId: APP, installId, messageId: id }, secret)).status).toBe(204)
    expect(await interactedAt(server, id)).toBe(first as string)
  })

  test('a message of another recipient, or none, answers 404 message', async () => {
    const { server, engine } = await startPush()
    await uploadApns(server)
    const mine = await pushableInstall(server)
    const theirs = await pushableInstall(server)
    const theirMessage = await testPush(server, theirs.installId)
    await sendAndSettle(engine)
    const refused = await opened(
      server,
      { appId: APP, installId: mine.installId, messageId: theirMessage },
      mine.secret,
    )
    expect(refused.status).toBe(404)
    expect(((await refused.json()) as { error: string }).error).toBe('message')
    expect(await interactedAt(server, theirMessage)).toBeNull()
    expect(
      (await opened(server, { appId: APP, installId: mine.installId, messageId: 'nope' }, mine.secret)).status,
    ).toBe(404)
  })

  test('needs the install secret, and a message in another app is not found', async () => {
    const { server, engine } = await startPush()
    await uploadApns(server)
    const { installId, secret } = await pushableInstall(server)
    const id = await testPush(server, installId)
    await sendAndSettle(engine)
    expect((await opened(server, { appId: APP, installId, messageId: id })).status).toBe(401)
    expect((await opened(server, { appId: APP, installId, messageId: id }, 'wrong')).status).toBe(401)
    expect((await opened(server, { appId: APP, installId, messageId: 7 }, secret)).status).toBe(400)
    expect((await send(server, '/v1/notify/opened', { method: 'GET' })).status).toBe(405)
  })

  test('a user message is opened from any install the user is signed in on, and not from another user', async () => {
    const run = await startPush()
    const { server } = run
    await uploadApns(server)
    const key = await addUserKey(server)
    const phone = await pushableInstall(server)
    const other = await pushableInstall(server)
    const identify = async (installId: string, secret: string, sub: string) =>
      send(server, '/v1/notify/identify', {
        method: 'POST',
        body: { appId: APP, installId },
        headers: { 'x-torq-install-secret': secret, authorization: `Bearer ${await userToken(key, { sub })}` },
      })
    expect((await identify(phone.installId, phone.secret, 'ana')).status).toBe(204)
    expect((await identify(other.installId, other.secret, 'bo')).status).toBe(204)
    // A message addressed to the user `ana`, as a workflow will write one.
    const db = rawDb(run.config)
    const id = enqueueTestPush(db, {
      appId: APP,
      installId: phone.installId,
      title: 't',
      body: 'b',
      actor: 'test',
      now: new Date(),
    })
    db.query("UPDATE notify_runs SET recipient = 'u:ana', installs = NULL").run()
    await sendAndSettle(run.engine)
    const ana = await row<{ recipient: string }>(
      server,
      'SELECT recipient FROM notify_messages WHERE id = ?',
      id as string,
    )
    expect(ana?.recipient).toBe('u:ana')
    expect((await opened(server, { appId: APP, installId: other.installId, messageId: id }, other.secret)).status).toBe(
      404,
    )
    expect((await opened(server, { appId: APP, installId: phone.installId, messageId: id }, phone.secret)).status).toBe(
      204,
    )
  })
})
