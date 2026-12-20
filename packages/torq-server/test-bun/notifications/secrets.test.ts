import { describe, expect, test } from 'bun:test'
import { createSecrets, parseSecretsKey } from '../../src/notifications/secrets'
import { toBase64Url } from '../../src/encoding'
import {
  APP,
  adminHeaders,
  apnsBody,
  backend,
  newSecretsKey,
  row,
  seedApp,
  send,
  serviceAccount,
  startNotify,
} from './helpers'

const keyBytes = () => crypto.getRandomValues(new Uint8Array(32))

describe('sealing', () => {
  test('seal then open returns the input, with a fresh IV each time and the AAD bound in', async () => {
    const secrets = await createSecrets(keyBytes())
    const a = await secrets.seal('shop:apns', 'the key text')
    const b = await secrets.seal('shop:apns', 'the key text')
    expect(await secrets.open('shop:apns', a)).toBe('the key text')
    expect(a.iv).not.toBe(b.iv)
    expect(a.ciphertext).not.toBe(b.ciphertext)
    // A 12-byte IV is 16 characters of base64url.
    expect(a.iv).toHaveLength(16)
    expect(a.ciphertext).not.toContain('the key text')
    // Another AAD, another key, a changed IV and a changed ciphertext all fail to open.
    expect(await secrets.open('shop:fcm', a)).toBeNull()
    expect(await (await createSecrets(keyBytes())).open('shop:apns', a)).toBeNull()
    expect(await secrets.open('shop:apns', { ...a, iv: b.iv })).toBeNull()
    // Change the first character: all six of its bits are data, so the bytes always change. (Swapping in a fixed
    // ending left them unchanged whenever the ciphertext already ended that way.)
    const tampered = `${a.ciphertext.startsWith('A') ? 'B' : 'A'}${a.ciphertext.slice(1)}`
    expect(await secrets.open('shop:apns', { ...a, ciphertext: tampered })).toBeNull()
    expect(await secrets.open('shop:apns', { ciphertext: '!!', iv: '!!' })).toBeNull()
  })

  test('reads only a 32-byte base64url key', () => {
    expect(parseSecretsKey(newSecretsKey())).toHaveLength(32)
    expect(parseSecretsKey(`  ${newSecretsKey()}\n`)).toHaveLength(32)
    expect(parseSecretsKey(undefined)).toBeNull()
    expect(parseSecretsKey('')).toBeNull()
    expect(parseSecretsKey(toBase64Url(new Uint8Array(16)))).toBeNull()
    expect(parseSecretsKey(toBase64Url(new Uint8Array(33)))).toBeNull()
    expect(parseSecretsKey('not base64url!')).toBeNull()
  })
})

describe('a server without a usable key', () => {
  for (const [name, secretsKey, line] of [
    ['a 16-byte key', toBase64Url(new Uint8Array(16)), 'must be 32 bytes'],
    ['no key', undefined, 'is not set'],
  ] as const) {
    test(`with ${name} answers 503 notifications_off on every notification route, and says so once`, async () => {
      const { server, logs } = await startNotify({ secretsKey })
      await seedApp(server)
      expect(logs.filter((entry) => entry.includes('notifications are off'))).toHaveLength(1)
      expect(logs.join('\n')).toContain(line)
      const calls = [
        send(server, '/v1/notify/installs', { method: 'POST', body: {} }),
        send(server, '/v1/notify/identify', { method: 'POST', body: {} }),
        send(server, `/v1/notify/apps/${APP}/credentials`, { headers: adminHeaders }),
        send(server, `/v1/dash/notify/apps/${APP}/credentials`, { headers: adminHeaders }),
        send(server, '/v1/notify/inbox'),
      ]
      for (const response of await Promise.all(calls)) {
        expect(response.status).toBe(503)
        expect(await response.json()).toMatchObject({ error: 'notifications_off' })
      }
      // The rest of the server works, and the feature is not offered.
      expect((await send(server, '/v1/health')).status).toBe(200)
      expect(server.env.NOTIFY_ENABLED).toBeUndefined()
    })
  }
})

describe('credentials under a changed key', () => {
  test('a server started with another valid key keeps notifications on, lists the credentials as unreadable, and an upload makes the check row match', async () => {
    const first = await startNotify()
    await seedApp(first.server)
    const upload = await apnsBody()
    expect((await backend(first.server, '/credentials/apns', { method: 'PUT', body: upload.body })).status).toBe(200)
    const check = await row<{ ciphertext: string }>(
      first.server,
      'SELECT ciphertext FROM notify_secrets_check WHERE id = 1',
    )
    expect(check).not.toBeNull()
    await first.server.stop()

    // Same data folder, another valid key.
    const second = await startNotify({ dataDir: first.config.dataDir, secretsKey: newSecretsKey() })
    expect(second.logs.join('\n')).toContain('upload them again')
    expect(second.server.env.NOTIFY_ENABLED).toBe(true)
    const listed = await backend(second.server, '/credentials')
    expect(listed.status).toBe(200)
    const listText = await listed.text()
    const { items } = JSON.parse(listText) as {
      items: { provider: string; unreadable: boolean; breaker: { state: string; reason: string } }[]
    }
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      provider: 'apns',
      unreadable: true,
      breaker: { state: 'open', reason: 'credential_unreadable' },
    })
    expect(listText).not.toContain(upload.p8)

    // Uploading again, under the current key, makes the credential readable and the check row follow the key.
    const again = await apnsBody()
    expect((await backend(second.server, '/credentials/apns', { method: 'PUT', body: again.body })).status).toBe(200)
    const after = (await (await backend(second.server, '/credentials')).json()) as { items: { unreadable: boolean }[] }
    expect(after.items.map((item) => item.unreadable)).toEqual([false])
    await second.server.stop()
    const third = await startNotify({ dataDir: first.config.dataDir, secretsKey: second.config.secretsKey })
    expect(third.logs.join('\n')).not.toContain('upload them again')
  })

  test('a credential row moved to another provider does not open: the AAD names the provider', async () => {
    const { server } = await startNotify()
    await seedApp(server)
    const upload = await apnsBody()
    await backend(server, '/credentials/apns', { method: 'PUT', body: upload.body })
    await server.env.DB.prepare("UPDATE notify_credentials SET provider = 'fcm' WHERE app_id = ?").bind(APP).run()
    const { items } = (await (await backend(server, '/credentials')).json()) as { items: { unreadable: boolean }[] }
    expect(items.map((item) => item.unreadable)).toEqual([true])
  })
})

describe('what answers and the database hold', () => {
  test('upload, list and remove never contain the .p8 text, the private key or the service account', async () => {
    const { server, logs } = await startNotify()
    await seedApp(server)
    const apns = await apnsBody()
    const account = await serviceAccount()
    const privateKey = account.private_key as string
    const texts: string[] = []
    const keep = async (response: Response) => {
      texts.push(await response.text())
      return response
    }

    expect((await keep(await backend(server, '/credentials/apns', { method: 'PUT', body: apns.body }))).status).toBe(
      200,
    )
    expect(
      (await keep(await backend(server, '/credentials/fcm', { method: 'PUT', body: { serviceAccount: account } })))
        .status,
    ).toBe(200)
    const listed = await keep(await backend(server, '/credentials'))
    expect(listed.status).toBe(200)
    // Bad uploads: their error answers must not quote what was sent.
    const garbage = await keep(
      await backend(server, '/credentials/apns', {
        method: 'PUT',
        body: { ...apns.body, keyP8: apns.p8.replace('KEY-----\n', 'KEY-----\ngarbage!!') },
      }),
    )
    expect(garbage.status).toBe(400)
    expect(
      (
        await keep(
          await backend(server, '/credentials/fcm', {
            method: 'PUT',
            body: { serviceAccount: { ...account, project_id: undefined } },
          }),
        )
      ).status,
    ).toBe(400)
    expect(
      (
        await keep(
          await backend(server, '/credentials/fcm', {
            method: 'PUT',
            body: { serviceAccount: { ...account, private_key: 'not a key' } },
          }),
        )
      ).status,
    ).toBe(400)
    expect(
      (await keep(await backend(server, '/credentials/apns', { method: 'PUT', body: { ...apns.body, teamId: 'x' } })))
        .status,
    ).toBe(400)
    expect((await keep(await backend(server, '/credentials/apns', { method: 'PUT', body: 'not json' }))).status).toBe(
      400,
    )
    const removed = await keep(await backend(server, '/credentials/fcm', { method: 'DELETE' }))
    expect(removed.status).toBe(204)
    texts.push(await (await backend(server, '/credentials')).text())

    const bodyOf = (pem: string) => pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '')
    for (const text of texts) {
      expect(text).not.toContain('-----BEGIN')
      expect(text).not.toContain('private_key')
      expect(text).not.toContain(bodyOf(apns.p8))
      expect(text).not.toContain(bodyOf(privateKey))
      expect(text).not.toContain('garbage')
    }
    // The list shows metadata and a fingerprint of 16 hex characters.
    const { items } = JSON.parse(texts[2] as string) as {
      items: { provider: string; meta: Record<string, string>; fingerprint: string }[]
    }
    expect(items.map((item) => item.provider)).toEqual(['apns', 'fcm'])
    expect(items[0]?.meta).toEqual({ keyId: 'ABC123DEFG', teamId: 'TEAM123456', topic: 'com.example.shop' })
    expect(items[1]?.meta).toEqual({ projectId: 'shop-1234', clientEmail: 'push@shop-1234.iam.gserviceaccount.com' })
    for (const item of items) expect(item.fingerprint).toMatch(/^[0-9a-f]{16}$/)

    // The database holds ciphertext only, and the audit rows hold no secret.
    const stored = await server.env.DB.prepare('SELECT * FROM notify_credentials').all()
    const dump =
      JSON.stringify(stored.results) +
      JSON.stringify((await server.env.DB.prepare('SELECT * FROM audit').all()).results)
    expect(dump).not.toContain(bodyOf(apns.p8))
    expect(dump).not.toContain(bodyOf(privateKey))
    expect(dump).not.toContain('-----BEGIN')
    expect(logs.join('\n')).not.toContain(bodyOf(apns.p8))
    // Removing a credential is idempotent, and the remaining provider is untouched.
    expect((await backend(server, '/credentials/fcm', { method: 'DELETE' })).status).toBe(204)
    expect((await backend(server, '/credentials/other', { method: 'DELETE' })).status).toBe(400)
  })

  test('the server never starts with the key in a log line', async () => {
    const config = { secretsKey: newSecretsKey() }
    const { logs } = await startNotify(config)
    expect(logs.join('\n')).not.toContain(config.secretsKey)
  })
})
