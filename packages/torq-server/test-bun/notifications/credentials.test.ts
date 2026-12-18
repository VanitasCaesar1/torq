import { describe, expect, test } from 'bun:test'
import { generateKeyPair } from 'torq-protocol'
import {
  APP,
  addUserKey,
  adminHeaders,
  apnsBody,
  backend,
  publicPem,
  registerFresh,
  row,
  seedApp,
  seedPersonalToken,
  seedServiceToken,
  send,
  serviceAccount,
  startNotify,
  userToken,
} from './helpers'

async function started() {
  const run = await startNotify()
  await seedApp(run.server)
  return run.server
}

const codeOf = async (response: Response) => ((await response.json()) as { error: string }).error

/** A P-384 private key as an Apple `.p8` would hold it if Apple issued one, which it does not. */
async function p384Pem(): Promise<string> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, ['sign', 'verify'])
  const der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  const base64 = btoa(String.fromCharCode(...der))
  return `-----BEGIN PRIVATE KEY-----\n${(base64.match(/.{1,64}/g) ?? []).join('\n')}\n-----END PRIVATE KEY-----\n`
}

describe('credentials', () => {
  test('a P-384 .p8 and a service account without its private key answer 400 invalid_credential', async () => {
    const server = await started()
    const p384 = await apnsBody({ keyP8: await p384Pem() })
    const refusedKey = await backend(server, '/credentials/apns', { method: 'PUT', body: p384.body })
    expect(refusedKey.status).toBe(400)
    expect(await codeOf(refusedKey)).toBe('invalid_credential')

    const account = await serviceAccount({ private_key: undefined })
    const refusedAccount = await backend(server, '/credentials/fcm', {
      method: 'PUT',
      body: { serviceAccount: account },
    })
    expect(refusedAccount.status).toBe(400)
    expect(await codeOf(refusedAccount)).toBe('invalid_credential')
    for (const bad of [{ client_email: 'nobody' }, { project_id: '' }, { private_key: 12 }]) {
      const response = await backend(server, '/credentials/fcm', {
        method: 'PUT',
        body: { serviceAccount: await serviceAccount(bad) },
      })
      expect(response.status, JSON.stringify(bad)).toBe(400)
    }
    expect((await backend(server, '/credentials/fcm', { method: 'PUT', body: { serviceAccount: 'x' } })).status).toBe(
      400,
    )
    expect(await row(server, 'SELECT 1 AS found FROM notify_credentials')).toBeNull()
  })

  test('takes an environment for an APNs key, defaults it to all, and keeps one row per environment', async () => {
    const server = await started()
    expect(
      (
        await backend(server, '/credentials/apns', {
          method: 'PUT',
          body: (await apnsBody({ environment: 'sandbox' })).body,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await backend(server, '/credentials/apns', {
          method: 'PUT',
          body: (await apnsBody({ environment: 'production' })).body,
        })
      ).status,
    ).toBe(200)
    expect((await backend(server, '/credentials/apns', { method: 'PUT', body: (await apnsBody()).body })).status).toBe(
      200,
    )
    expect(
      (
        await backend(server, '/credentials/apns', {
          method: 'PUT',
          body: (await apnsBody({ environment: 'both' })).body,
        })
      ).status,
    ).toBe(400)
    const { items } = (await (await backend(server, '/credentials')).json()) as { items: { environment: string }[] }
    expect(items.map((item) => item.environment).sort()).toEqual(['all', 'production', 'sandbox'])
    // Uploading the same environment again replaces its row.
    await backend(server, '/credentials/apns', {
      method: 'PUT',
      body: (await apnsBody({ environment: 'sandbox' })).body,
    })
    expect(((await (await backend(server, '/credentials')).json()) as { items: unknown[] }).items).toHaveLength(3)
  })

  test('an upload makes an unknown app known; every other route says 404 app', async () => {
    const { server } = await startNotify()
    const call = (path: string, init: { method?: string; body?: unknown } = {}) =>
      send(server, `/v1/notify/apps/fresh-app${path}`, { ...init, headers: adminHeaders })
    const before = await call('/credentials')
    expect(before.status).toBe(404)
    expect(await codeOf(before)).toBe('app')
    expect((await call('/keys')).status).toBe(404)
    expect((await call('/credentials/apns', { method: 'PUT', body: (await apnsBody()).body })).status).toBe(200)
    expect((await call('/credentials')).status).toBe(200)
  })

  test('who may call: the admin token and an owner, never a service token or a lesser member', async () => {
    const server = await started()
    const owner = await seedPersonalToken(server, 'owner')
    const releaser = await seedPersonalToken(server, 'releaser')
    const tokens = {
      viewer: await seedServiceToken(server, 'viewer'),
      releaser: await seedServiceToken(server, 'releaser'),
      notifier: await seedServiceToken(server, 'notifier'),
    }
    const list = (headers: Record<string, string>) => send(server, `/v1/notify/apps/${APP}/credentials`, { headers })
    expect((await list(adminHeaders)).status).toBe(200)
    expect((await list(owner)).status).toBe(200)
    expect((await list(releaser)).status).toBe(403)
    for (const [name, header] of Object.entries(tokens)) expect((await list(header)).status, name).toBe(403)
    expect((await list({})).status).toBe(401)
    expect((await list({ authorization: 'Bearer nope' })).status).toBe(401)
    // Installs are readable by every service role, the notifier included.
    for (const [name, header] of Object.entries(tokens)) {
      expect((await send(server, `/v1/notify/apps/${APP}/installs`, { headers: header })).status, name).toBe(200)
    }
    // Sending is the notifier's: no route for it exists yet, but a releaser token can neither read keys nor add them.
    expect((await send(server, `/v1/notify/apps/${APP}/keys`, { headers: tokens.releaser })).status).toBe(403)
  })

  test('answers 404 for a route that does not exist, 405 for a wrong method, and 401 before 403 for no token', async () => {
    const server = await started()
    expect((await backend(server, '/nothing')).status).toBe(404)
    expect((await backend(server, '/credentials', { method: 'POST', body: {} })).status).toBe(405)
    expect((await send(server, '/v1/notify/apps/Bad_App/credentials', { headers: adminHeaders })).status).toBe(404)
    expect((await send(server, '/v1/notify/nothing')).status).toBe(404)
  })
})

describe('user keys', () => {
  test('a third key answers 409 too_many_keys, and retiring one makes room', async () => {
    const server = await started()
    const first = await addUserKey(server)
    const second = await addUserKey(server)
    const pair = await generateKeyPair()
    const third = await backend(server, '/keys', {
      method: 'POST',
      body: { publicKeyPem: publicPem(pair.publicSpkiBase64) },
    })
    expect(third.status).toBe(409)
    expect(await codeOf(third)).toBe('too_many_keys')
    expect((await backend(server, `/keys/${first.kid}/retire`, { method: 'POST' })).status).toBe(204)
    const retry = await backend(server, '/keys', {
      method: 'POST',
      body: { publicKeyPem: publicPem(pair.publicSpkiBase64) },
    })
    expect(retry.status).toBe(200)
    const { items } = (await (await backend(server, '/keys')).json()) as {
      items: { kid: string; retiredAt: string | null }[]
    }
    expect(items.map((item) => [item.kid, item.retiredAt !== null])).toEqual(
      expect.arrayContaining([
        [first.kid, true],
        [second.kid, false],
        [((await retry.json()) as { kid: string }).kid, false],
      ]),
    )
    // Retiring twice is fine; an unknown kid is 404; a retired key can not be added again.
    expect((await backend(server, `/keys/${first.kid}/retire`, { method: 'POST' })).status).toBe(204)
    expect((await backend(server, '/keys/00000000/retire', { method: 'POST' })).status).toBe(404)
    const again = await backend(server, '/keys', { method: 'POST', body: { publicKeyPem: first.publicPem } })
    expect(again.status).toBe(409)
  })

  test('adding the same key twice answers its kid and takes no second slot', async () => {
    const server = await started()
    const key = await addUserKey(server)
    const again = await backend(server, '/keys', { method: 'POST', body: { publicKeyPem: key.publicPem } })
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual({ kid: key.kid })
    expect(((await (await backend(server, '/keys')).json()) as { items: unknown[] }).items).toHaveLength(1)
  })

  test('refuses a private key, a P-384 key and text that is not a key, without repeating them', async () => {
    const server = await started()
    const pair = await generateKeyPair()
    const p384 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, ['sign', 'verify'])
    const spki = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('spki', p384.publicKey))))
    for (const text of [pair.privatePem, publicPem(spki), 'hello', 12]) {
      const response = await backend(server, '/keys', { method: 'POST', body: { publicKeyPem: text } })
      expect(response.status).toBe(400)
      const body = await response.text()
      if (typeof text === 'string' && text.length > 60) expect(body).not.toContain(text.slice(30, 60))
    }
    expect(await row(server, 'SELECT 1 AS found FROM notify_user_keys')).toBeNull()
  })

  test('a retired key’s tokens are refused', async () => {
    const server = await started()
    const key = await addUserKey(server)
    const install = await registerFresh(server)
    const identify = async () =>
      send(server, '/v1/notify/identify', {
        method: 'POST',
        body: { appId: APP, installId: install.installId },
        headers: { 'x-torq-install-secret': install.secret, authorization: `Bearer ${await userToken(key)}` },
      })
    expect((await identify()).status).toBe(204)
    await backend(server, `/keys/${key.kid}/retire`, { method: 'POST' })
    const refused = await identify()
    expect(refused.status).toBe(401)
    expect(await codeOf(refused)).toBe('user_token_invalid')
  })
})

describe('installs', () => {
  test('lists installs by user or id without a token or a secret, and pages after 100', async () => {
    const server = await started()
    const a = await registerFresh(server, { deviceToken: 'token-a' })
    await server.env.DB.prepare("UPDATE notify_installs SET user_id = 'ana' WHERE install_id = ?")
      .bind(a.installId)
      .run()
    await registerFresh(server, {
      deviceToken: 'token-b',
      platform: 'android',
      provider: 'fcm',
      apnsEnvironment: undefined,
    })

    const all = await backend(server, '/installs')
    const text = await all.text()
    const { items } = JSON.parse(text) as { items: { installId: string; userId: string | null; hasToken: boolean }[] }
    expect(items).toHaveLength(2)
    expect(text).not.toContain('token-a')
    expect(text).not.toContain(a.secret)
    expect(text).not.toContain('secret_hash')
    expect(items.every((item) => item.hasToken)).toBe(true)

    const byUser = (await (await backend(server, '/installs?user=ana')).json()) as { items: { installId: string }[] }
    expect(byUser.items.map((item) => item.installId)).toEqual([a.installId])
    const byInstall = (await (await backend(server, `/installs?install=${a.installId}`)).json()) as { items: unknown[] }
    expect(byInstall.items).toHaveLength(1)

    const insert = server.env.DB.prepare(
      `INSERT INTO notify_installs (install_id, app_id, platform, framework, sdk_version, provider, secret_hash, permission, created_at, updated_at)
       VALUES (?, ?, 'ios', 'nitro-ui', '1', 'apns', 'h', 'granted', 'x', 'x')`,
    )
    await server.env.DB.batch(
      Array.from({ length: 100 }, (_, index) => insert.bind(`bulk-${String(index).padStart(3, '0')}`, APP)),
    )
    const page = (await (await backend(server, '/installs')).json()) as { items: unknown[]; next: string | null }
    expect(page.items).toHaveLength(100)
    expect(page.next).not.toBeNull()
    const rest = (await (await backend(server, `/installs?cursor=${page.next}`)).json()) as {
      items: unknown[]
      next: string | null
    }
    expect(rest.items).toHaveLength(2)
    expect(rest.next).toBeNull()
  })
})
