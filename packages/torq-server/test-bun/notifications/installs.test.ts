import { describe, expect, test } from 'bun:test'
import type { LaunchRequest } from 'torq-protocol'
import { sha256Url } from '../../src/encoding'
import { binaryKey, createLaunchMap } from '../../src/notifications/installs'
import {
  APP,
  addUserKey,
  newInstallId,
  register,
  registerFresh,
  row,
  rows,
  seedApp,
  send,
  startNotify,
  userToken,
} from './helpers'

const SECRET = 'x-torq-install-secret'

async function started() {
  const run = await startNotify()
  await seedApp(run.server)
  return run.server
}

describe('POST /v1/notify/installs', () => {
  test('the first registration returns a secret, and only its hash is stored', async () => {
    const server = await started()
    const installId = newInstallId()
    const response = await register(server, installId)
    expect(response.status).toBe(200)
    const { installSecret } = (await response.json()) as { installSecret: string }
    expect(installSecret).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const stored = await row<Record<string, unknown>>(
      server,
      'SELECT * FROM notify_installs WHERE install_id = ?',
      installId,
    )
    expect(stored).toMatchObject({
      app_id: APP,
      platform: 'ios',
      provider: 'apns',
      permission: 'granted',
      binary_key: '000002.000004.000000.000045',
      secret_hash: await sha256Url(installSecret),
      secret_used_at: null,
      user_id: null,
    })
    expect(JSON.stringify(stored)).not.toContain(installSecret)
  })

  test('refuses an app the server does not know, and a bad body', async () => {
    const server = await started()
    expect((await register(server, newInstallId(), { appId: 'nobody' })).status).toBe(404)
    expect(
      ((await (await register(server, newInstallId(), { appId: 'nobody' })).json()) as { error: string }).error,
    ).toBe('app')
    for (const bad of [
      { platform: 'windows' },
      { provider: 'apns', platform: 'android' },
      { permission: 'maybe' },
      { installId: 'not-a-uuid' },
      { sdkVersion: undefined },
      { deviceToken: 5 },
    ]) {
      const response = await register(server, newInstallId(), bad)
      expect(response.status, JSON.stringify(bad)).toBe(400)
    }
    expect((await send(server, '/v1/notify/installs', { method: 'POST', body: '{nope' })).status).toBe(400)
    expect((await send(server, '/v1/notify/installs', { method: 'GET' })).status).toBe(405)
  })

  test('a second registration without a secret gets a new one while secret_used_at is empty, then is refused', async () => {
    const server = await started()
    const installId = newInstallId()
    const first = ((await (await register(server, installId)).json()) as { installSecret: string }).installSecret
    // The first answer was lost: the SDK registers again with no secret.
    const second = ((await (await register(server, installId)).json()) as { installSecret: string }).installSecret
    expect(second).not.toBe(first)
    // The first secret no longer works, and a call that carries the new one stamps secret_used_at.
    expect((await register(server, installId, {}, first)).status).toBe(401)
    const used = await register(server, installId, { permission: 'denied' }, second)
    expect(used.status).toBe(200)
    expect(await used.json()).toEqual({})
    const stored = await row<{ secret_used_at: string | null; permission: string }>(
      server,
      'SELECT secret_used_at, permission FROM notify_installs WHERE install_id = ?',
      installId,
    )
    expect(stored?.secret_used_at).not.toBeNull()
    expect(stored?.permission).toBe('denied')
    // From now on a registration without the secret is refused.
    const refused = await register(server, installId)
    expect(refused.status).toBe(401)
    expect(await refused.json()).toMatchObject({ error: 'install_secret' })
  })

  test('refuses a wrong secret, without saying more than the code', async () => {
    const server = await started()
    const { installId, secret } = await registerFresh(server)
    const refused = await register(server, installId, {}, `${secret.slice(0, -1)}${secret.endsWith('A') ? 'B' : 'A'}`)
    expect(refused.status).toBe(401)
    const text = await refused.text()
    expect(JSON.parse(text)).toMatchObject({ error: 'install_secret' })
    expect(text).not.toContain(secret)
    // The right secret still works: a wrong guess changed nothing.
    expect((await register(server, installId, {}, secret)).status).toBe(200)
  })

  test('refuses a secret for an install the server does not know, and another app’s install', async () => {
    const server = await started()
    expect((await register(server, newInstallId(), {}, 'some-secret')).status).toBe(401)
    await seedApp(server, 'other')
    const { installId, secret } = await registerFresh(server)
    expect((await register(server, installId, { appId: 'other' }, secret)).status).toBe(401)
  })

  test('a token registered under a new install id deletes the old row and unbinds its user', async () => {
    const server = await started()
    const key = await addUserKey(server)
    const old = await registerFresh(server, { deviceToken: 'shared-token' })
    const identified = await send(server, '/v1/notify/identify', {
      method: 'POST',
      body: { appId: APP, installId: old.installId },
      headers: { [SECRET]: old.secret, authorization: `Bearer ${await userToken(key, { sub: 'ana' })}` },
    })
    expect(identified.status).toBe(204)
    await server.env.DB.prepare(
      "INSERT INTO notify_install_failures (install_id, update_id, reported_at) VALUES (?, 'u1', '2026-12-01T00:00:00.000Z')",
    )
      .bind(old.installId)
      .run()

    const reinstall = await registerFresh(server, { deviceToken: 'shared-token' })
    expect(await row(server, 'SELECT 1 AS found FROM notify_installs WHERE install_id = ?', old.installId)).toBeNull()
    expect(await rows(server, 'SELECT * FROM notify_install_failures WHERE install_id = ?', old.installId)).toEqual([])
    const fresh = await row<{ user_id: string | null }>(
      server,
      'SELECT user_id FROM notify_installs WHERE install_id = ?',
      reinstall.installId,
    )
    expect(fresh).toEqual({ user_id: null })
    // The old install's secret now belongs to nothing.
    expect((await register(server, old.installId, {}, old.secret)).status).toBe(401)
  })

  test('answers 429 to the 6th registration in a minute from one install', async () => {
    const server = await started()
    const { installId, secret } = await registerFresh(server)
    for (let call = 2; call <= 5; call++) expect((await register(server, installId, {}, secret)).status).toBe(200)
    const sixth = await register(server, installId, {}, secret)
    expect(sixth.status).toBe(429)
    expect(await sixth.json()).toMatchObject({ error: 'rate_limited' })
  })

  test('answers 429 past 60 registrations a minute from one address', async () => {
    const server = await started()
    let last = 0
    for (let call = 1; call <= 61; call++) {
      last = (await send(server, '/v1/notify/installs', { method: 'POST', ip: '10.9.9.9', body: { appId: APP } }))
        .status
    }
    expect(last).toBe(429)
  })
})

describe('the launch map', () => {
  test('keeps the newest launch of each install and drops the oldest past its cap', () => {
    const map = createLaunchMap(3)
    const launch = (installId: string, updateId: string | null): LaunchRequest => ({
      appId: APP,
      platform: 'ios',
      channel: 'production',
      installId,
      binaryVersion: '1.0.0',
      frameworkId: 'f'.repeat(64),
      currentUpdateId: updateId,
      failedUpdateIds: ['bad'],
      events: [],
    })
    for (const id of ['a', 'b', 'c']) map.record({ ...launch(id, null) })
    expect(map.size).toBe(3)
    map.record({ ...launch('a', 'u2') }, 123)
    expect(map.get('a')).toMatchObject({ updateId: 'u2', at: 123, failedUpdateIds: ['bad'], channel: 'production' })
    // `a` was refreshed, so `b` is now the oldest.
    map.record({ ...launch('d', null) })
    expect(map.size).toBe(3)
    expect(map.get('b')).toBeUndefined()
    expect(map.get('a')).toBeDefined()
    expect(map.get('d')).toBeDefined()
  })

  test('the server hands every launch to it with no I/O', async () => {
    const { server } = await startNotify()
    expect(server.env.NOTIFY_ENABLED).toBe(true)
    expect(typeof server.env.NOTIFY_LAUNCH).toBe('function')
    const off = await startNotify({ secretsKey: undefined })
    expect(off.server.env.NOTIFY_ENABLED).toBeUndefined()
    expect(off.server.env.NOTIFY_LAUNCH).toBeUndefined()
  })
})

describe('binaryKey', () => {
  test('zero-pads the parts so a range is a text comparison', () => {
    expect(binaryKey('1.4.0')).toBe('000001.000004.000000.000000')
    expect(binaryKey('1.4')).toBe('000001.000004.000000.000000')
    expect(binaryKey('2.10.0/7')).toBe('000002.000010.000000.000007')
    expect((binaryKey('1.9.0') as string) < (binaryKey('1.10.0') as string)).toBe(true)
    expect(binaryKey('beta')).toBeNull()
    expect(binaryKey('1.2.3.4.5')).toBeNull()
  })
})
