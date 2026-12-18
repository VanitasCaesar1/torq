import { describe, expect, test } from 'bun:test'
import { generateKeyPair } from 'torq-protocol'
import { APP, addUserKey, adminHeaders, registerFresh, row, seedApp, send, startNotify, userToken } from './helpers'

const SECRET = 'x-torq-install-secret'

async function setup() {
  const { server } = await startNotify()
  await seedApp(server)
  const key = await addUserKey(server)
  const install = await registerFresh(server)
  const identify = (token: string | null, secret: string = install.secret, installId: string = install.installId) =>
    send(server, '/v1/notify/identify', {
      method: 'POST',
      body: { appId: APP, installId },
      headers: { [SECRET]: secret, ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
    })
  const boundTo = async (installId: string = install.installId) =>
    (
      await row<{ user_id: string | null }>(
        server,
        'SELECT user_id FROM notify_installs WHERE install_id = ?',
        installId,
      )
    )?.user_id
  return { server, key, install, identify, boundTo }
}

const now = () => Math.floor(Date.now() / 1000)

async function code(response: Response): Promise<string> {
  return ((await response.json()) as { error: string }).error
}

describe('user tokens', () => {
  test('a token 25 seconds past exp is accepted and one 35 seconds past is refused as expired', async () => {
    const { key, identify, boundTo } = await setup()
    const within = await identify(await userToken(key, { sub: 'ana', iat: now() - 3600, exp: now() - 25 }))
    expect(within.status).toBe(204)
    expect(await boundTo()).toBe('ana')
    const past = await identify(await userToken(key, { sub: 'bo', iat: now() - 3600, exp: now() - 35 }))
    expect(past.status).toBe(401)
    expect(await code(past)).toBe('user_token_expired')
    expect(await boundTo()).toBe('ana')
  })

  test('refuses a bad signature, another app, an unknown or retired key and a 25-hour lifetime as invalid', async () => {
    const { server, key, identify, boundTo } = await setup()
    const good = await userToken(key)
    const [head, payload, signature] = good.split('.')
    const flipped = `${head}.${payload}.${signature!.slice(0, -2)}${signature!.endsWith('AA') ? 'BB' : 'AA'}`
    const stranger = await generateKeyPair()
    const cases: Record<string, string> = {
      'a bad signature': flipped,
      'another key with the same kid': await userToken({ kid: key.kid, privatePem: stranger.privatePem }),
      'a wrong aud': await userToken(key, { aud: 'other-app' }),
      'an unknown kid': await userToken({ kid: 'deadbeef', privatePem: key.privatePem }),
      'a 25-hour lifetime': await userToken(key, { iat: now(), exp: now() + 25 * 3600 }),
      'a header that is not ES256': await userToken(key, {}, { alg: 'none' }),
      'a missing sub': await userToken(key, { sub: '' }),
      'text that is not a JWT': 'not.a.jwt.at.all',
      'a token with two parts': `${head}.${payload}`,
    }
    for (const [name, token] of Object.entries(cases)) {
      const response = await identify(token)
      expect(response.status, name).toBe(401)
      expect(await code(response), name).toBe('user_token_invalid')
    }
    expect(await boundTo()).toBeNull()

    // A 24-hour token is the longest allowed.
    expect((await identify(await userToken(key, { iat: now(), exp: now() + 86_400 }))).status).toBe(204)

    // Retiring the key refuses what it signed, at once.
    const retired = await send(server, `/v1/notify/apps/${APP}/keys/${key.kid}/retire`, {
      method: 'POST',
      headers: adminHeaders,
    })
    expect(retired.status).toBe(204)
    const after = await identify(good)
    expect(after.status).toBe(401)
    expect(await code(after)).toBe('user_token_invalid')
  })

  test('asks for the install secret before it looks at the token, and for a bearer token at all', async () => {
    const { key, identify } = await setup()
    const good = await userToken(key)
    const wrongSecret = await identify(good, 'wrong')
    expect(wrongSecret.status).toBe(401)
    expect(await code(wrongSecret)).toBe('install_secret')
    const noToken = await identify(null)
    expect(noToken.status).toBe(401)
    expect(await code(noToken)).toBe('user_token_invalid')
  })

  test('identify with a second user’s token rebinds the install, and sign-out unbinds it', async () => {
    const { server, key, install, identify, boundTo } = await setup()
    await server.env.DB.prepare(
      "INSERT INTO notify_preferences (app_id, recipient, preferences, updated_at) VALUES (?, ?, '{}', '2026-12-01T00:00:00.000Z')",
    )
      .bind(APP, `i:${install.installId}`)
      .run()
    expect((await identify(await userToken(key, { sub: 'ana' }))).status).toBe(204)
    expect(await boundTo()).toBe('ana')
    // The install's own preferences go once it has a user, and the user is known to the app.
    expect(
      await row(server, 'SELECT 1 AS found FROM notify_preferences WHERE recipient = ?', `i:${install.installId}`),
    ).toBeNull()
    expect(await row(server, 'SELECT user_id FROM notify_users WHERE app_id = ? AND user_id = ?', APP, 'ana')).toEqual({
      user_id: 'ana',
    })

    expect((await identify(await userToken(key, { sub: 'bo' }))).status).toBe(204)
    expect(await boundTo()).toBe('bo')

    const signOut = await send(server, '/v1/notify/identify', {
      method: 'DELETE',
      body: { appId: APP, installId: install.installId },
      headers: { [SECRET]: install.secret },
    })
    expect(signOut.status).toBe(204)
    expect(await boundTo()).toBeNull()
    // Signing out needs the secret too.
    const refused = await send(server, '/v1/notify/identify', {
      method: 'DELETE',
      body: { appId: APP, installId: install.installId },
      headers: { [SECRET]: 'wrong' },
    })
    expect(refused.status).toBe(401)
  })

  test('answers the error without echoing the token', async () => {
    const { key, identify } = await setup()
    const token = await userToken(key, { aud: 'other-app' })
    const text = await (await identify(token)).text()
    expect(text).not.toContain(token)
    expect(text).not.toContain(token.split('.')[1] as string)
  })
})
