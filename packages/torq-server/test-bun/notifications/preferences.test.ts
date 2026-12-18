import { describe, expect, test } from 'bun:test'
import { blocked, mergePreferences } from '../../src/notifications/preferences'
import {
  APP,
  addUserKey,
  logOf,
  pushableInstall,
  pushWorkflow,
  rows,
  runsOf,
  send,
  settle,
  signIn,
  startPush,
  trigger,
  uploadApns,
  userToken,
  workflowOf,
} from './helpers'

const steps = [
  { type: 'push', title: 'Hi', body: 'There' },
  { type: 'inbox', title: 'Hi' },
]

async function ready(overrides: Record<string, unknown> = {}) {
  const run = await startPush()
  await uploadApns(run.server)
  const key = await addUserKey(run.server)
  await pushWorkflow(run.server, workflowOf(steps, { category: 'marketing', ...overrides }))
  const install = await pushableInstall(run.server)
  await signIn(run.server, install, 'u1', key)
  return { ...run, install, key }
}

type Ready = Awaited<ReturnType<typeof ready>>

const setPreferences = async (r: Ready, preferences: unknown) =>
  send(r.server, '/v1/notify/preferences', {
    method: 'PUT',
    headers: {
      'x-torq-install-secret': r.install.secret,
      authorization: `Bearer ${await userToken(r.key, { sub: 'u1' })}`,
    },
    body: { appId: APP, installId: r.install.installId, preferences },
  })

const messagesOf = (r: Ready) =>
  rows<{ channel: string; status: string; reason: string | null }>(
    r.server,
    'SELECT channel, status, reason FROM notify_messages ORDER BY channel',
  )

describe('preferences', () => {
  for (const [name, preferences, push, inbox] of [
    ['the channel', { channels: { push: false } }, 'skipped', 'sent'],
    ['the category', { categories: { marketing: false } }, 'skipped', 'skipped'],
    ['the workflow', { workflows: { 'order-shipped': false } }, 'skipped', 'skipped'],
    ['the channel in the category', { categories: { marketing: { channels: { push: false } } } }, 'skipped', 'sent'],
    [
      'the channel in the workflow',
      { workflows: { 'order-shipped': { channels: { inbox: false } } } },
      'queued',
      'skipped',
    ],
  ] as const) {
    test(`a false on ${name} skips with preference`, async () => {
      const r = await ready()
      expect((await setPreferences(r, preferences)).status).toBe(200)
      await trigger(r.server, 'order-shipped', { recipients: ['u1'], data: {} })
      await settle(r.engine)
      const messages = await messagesOf(r)
      expect(messages.find((m) => m.channel === 'push')?.status).toBe(push === 'queued' ? 'sent' : push)
      expect(messages.find((m) => m.channel === 'inbox')?.status).toBe(inbox)
      for (const message of messages) {
        if (message.status === 'skipped') expect(message.reason).toBe('preference')
      }
      const [run] = await runsOf(r.server)
      const skipped = logOf(run as { log: string }).filter((entry) => entry.outcome === 'skipped')
      expect(skipped.every((entry) => entry.reason === 'preference')).toBe(true)
      expect(r.apns.requests).toHaveLength(push === 'skipped' ? 0 : 1)
    })
  }

  test('with nothing set, or other names set, everything is sent', async () => {
    const r = await ready()
    await setPreferences(r, {
      categories: { billing: false },
      workflows: { other: false },
      channels: { push: true },
    })
    await trigger(r.server, 'order-shipped', { recipients: ['u1'], data: {} })
    await settle(r.engine)
    expect((await messagesOf(r)).map((m) => m.status)).toEqual(['sent', 'sent'])
  })

  test('a required workflow is sent anyway', async () => {
    const r = await ready({ required: true })
    await setPreferences(r, {
      channels: { push: false, inbox: false },
      categories: { marketing: false },
      workflows: { 'order-shipped': false },
    })
    await trigger(r.server, 'order-shipped', { recipients: ['u1'], data: {} })
    await settle(r.engine)
    expect((await messagesOf(r)).map((m) => m.status)).toEqual(['sent', 'sent'])
    expect(r.apns.requests).toHaveLength(1)
  })

  test('an anonymous install has preferences of its own, and signing in drops them', async () => {
    const r = await ready()
    const anon = await pushableInstall(r.server)
    const put = await send(r.server, '/v1/notify/preferences', {
      method: 'PUT',
      headers: { 'x-torq-install-secret': anon.secret },
      body: { appId: APP, installId: anon.installId, preferences: { channels: { push: false } } },
    })
    expect(put.status).toBe(200)
    const get = await send(r.server, `/v1/notify/preferences?appId=${APP}&installId=${anon.installId}`, {
      headers: { 'x-torq-install-secret': anon.secret },
    })
    expect(await get.json()).toEqual({ preferences: { channels: { push: false } } })
    await trigger(r.server, 'order-shipped', { recipients: [{ install: anon.installId }], data: {} })
    await settle(r.engine)
    expect((await messagesOf(r)).map((m) => `${m.channel}:${m.status}`)).toEqual(['inbox:sent', 'push:skipped'])
    await signIn(r.server, anon, 'u2', r.key)
    const after = await send(r.server, `/v1/notify/preferences?appId=${APP}&installId=${anon.installId}`, {
      headers: {
        'x-torq-install-secret': anon.secret,
        authorization: `Bearer ${await userToken(r.key, { sub: 'u2' })}`,
      },
    })
    expect(await after.json()).toEqual({ preferences: {} })
  })

  test('a signed-in install needs its own user token, and the secret', async () => {
    const r = await ready()
    const read = (headers: Record<string, string>) =>
      send(r.server, `/v1/notify/preferences?appId=${APP}&installId=${r.install.installId}`, { headers })
    expect((await read({ 'x-torq-install-secret': r.install.secret })).status).toBe(401)
    const stranger = await userToken(r.key, { sub: 'someone-else' })
    const wrongUser = await read({ 'x-torq-install-secret': r.install.secret, authorization: `Bearer ${stranger}` })
    expect(wrongUser.status).toBe(401)
    expect(((await wrongUser.json()) as { error: string }).error).toBe('user_token_invalid')
    const good = await userToken(r.key, { sub: 'u1' })
    expect((await read({ 'x-torq-install-secret': 'wrong', authorization: `Bearer ${good}` })).status).toBe(401)
    expect((await read({ 'x-torq-install-secret': r.install.secret, authorization: `Bearer ${good}` })).status).toBe(
      200,
    )
  })

  test('a change is merged, null removes a name, and a bad shape answers 400', async () => {
    const r = await ready()
    await setPreferences(r, { channels: { push: false }, categories: { marketing: false, social: false } })
    const merged = await setPreferences(r, {
      channels: { inbox: false },
      categories: { marketing: null, news: { channels: { push: false } } },
    })
    expect(await merged.json()).toEqual({
      preferences: {
        channels: { push: false, inbox: false },
        categories: { social: false, news: { channels: { push: false } } },
      },
    })
    for (const bad of [
      [],
      { colour: 1 },
      { channels: { sms: false } },
      { channels: { push: 'no' } },
      { categories: { 'Bad Name': false } },
      { categories: { a: { when: 1 } } },
      { workflows: { a: { channels: { push: null } } } },
    ]) {
      expect((await setPreferences(r, bad)).status).toBe(400)
    }
    const huge = Object.fromEntries(Array.from({ length: 200 }, (_, n) => [`category-${n}`, false]))
    expect((await setPreferences(r, { categories: huge })).status).toBe(400)
  })

  test('blocked and mergePreferences, without a server', () => {
    const message = { workflow: 'w', category: 'c', required: false, channel: 'push' as const }
    expect(blocked({}, message)).toBe(false)
    expect(blocked({ categories: { c: true } }, message)).toBe(false)
    expect(blocked({ categories: { c: { channels: { inbox: false } } } }, message)).toBe(false)
    expect(blocked({ workflows: { w: { channels: { push: false } } } }, message)).toBe(true)
    expect(blocked({ channels: { push: false } }, { ...message, category: null })).toBe(true)
    expect(blocked({ channels: { push: false } }, { ...message, required: true })).toBe(false)
    expect(mergePreferences({}, {})).toEqual({})
  })
})
