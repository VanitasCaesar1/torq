import { describe, expect, test } from 'bun:test'
import { APP, adminHeaders, apnsBody, newSecretsKey, seedApp, seedSession, send, startNotify } from './helpers'

const ORIGIN = 'https://torq.test'
const browser = { 'x-torq': '1', origin: ORIGIN }

async function started() {
  const run = await startNotify()
  await seedApp(run.server)
  return run.server
}

describe('the console routes under /v1/dash/notify/', () => {
  test('a PUT from a browser without the browser rules’ header is refused, and one with them goes through', async () => {
    const server = await started()
    const cookie = await seedSession(server, 'owner')
    const path = `/v1/dash/notify/apps/${APP}/credentials/apns`
    const { body } = await apnsBody()
    const bare = await send(server, path, { method: 'PUT', body, headers: { cookie } })
    expect(bare.status).toBe(403)
    const wrongOrigin = await send(server, path, {
      method: 'PUT',
      body,
      headers: { cookie, 'x-torq': '1', origin: 'https://evil.example' },
    })
    expect(wrongOrigin.status).toBe(403)
    const notJson = await send(server, path, {
      method: 'PUT',
      body: 'x',
      headers: { cookie, ...browser, 'content-type': 'text/plain' },
    })
    expect(notJson.status).toBe(415)
    expect(await server.env.DB.prepare('SELECT 1 FROM notify_credentials').first()).toBeNull()

    const good = await send(server, path, { method: 'PUT', body, headers: { cookie, ...browser } })
    expect(good.status).toBe(200)
    expect(await good.json()).toMatchObject({ fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) })
  })

  test('answers carry the security headers and are never cached, errors included', async () => {
    const server = await started()
    const cookie = await seedSession(server, 'owner')
    for (const response of [
      await send(server, `/v1/dash/notify/apps/${APP}/credentials`, { headers: { cookie } }),
      await send(server, `/v1/dash/notify/apps/${APP}/nothing`, { headers: { cookie } }),
      await send(server, `/v1/dash/notify/apps/${APP}/credentials`),
    ]) {
      expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('cache-control')).toBe('no-store')
    }
    const off = await startNotify({ secretsKey: undefined })
    const refused = await send(off.server, `/v1/dash/notify/apps/${APP}/credentials`, { headers: { cookie } })
    expect(refused.status).toBe(503)
    expect(refused.headers.get('content-security-policy')).not.toBeNull()
  })

  test('uses the member’s role: a viewer reads installs and nothing else', async () => {
    const server = await started()
    const viewer = await seedSession(server, 'viewer')
    const releaser = await seedSession(server, 'releaser')
    const owner = await seedSession(server, 'owner')
    const get = (cookie: string, rest: string) =>
      send(server, `/v1/dash/notify/apps/${APP}${rest}`, { headers: { cookie } })
    expect((await get(viewer, '/installs')).status).toBe(200)
    expect((await get(viewer, '/credentials')).status).toBe(403)
    expect((await get(releaser, '/credentials')).status).toBe(403)
    expect((await get(owner, '/credentials')).status).toBe(200)
    expect((await get('', '/installs')).status).toBe(401)
    expect((await get('__Host-torq_session=forged', '/installs')).status).toBe(401)
  })

  test('takes a bearer token with no browser headers, and never reads a cookie on the backend paths', async () => {
    const server = await started()
    const cookie = await seedSession(server, 'owner')
    const { body } = await apnsBody()
    const viaBearer = await send(server, `/v1/dash/notify/apps/${APP}/credentials/apns`, {
      method: 'PUT',
      body,
      headers: adminHeaders,
    })
    expect(viaBearer.status).toBe(200)
    // A cookie alone is a browser's request, and the backend path is made for servers.
    const backendWithCookie = await send(server, `/v1/notify/apps/${APP}/credentials`, { headers: { cookie } })
    expect(backendWithCookie.status).toBe(401)
    // A bearer request on the backend path has no security headers: it is not a page.
    const plain = await send(server, `/v1/notify/apps/${APP}/credentials`, { headers: adminHeaders })
    expect(plain.status).toBe(200)
    expect(plain.headers.get('cache-control')).toBe('no-store')
  })
})

describe('GET /v1/dash/me', () => {
  test('reports notifications on for a server that runs them, and off for one that does not', async () => {
    const on = await started()
    const off = await startNotify({ secretsKey: newSecretsKey().slice(0, 10) })
    const reported = async (server: typeof on) => {
      const me = (await (await send(server, '/v1/dash/me', { headers: adminHeaders })).json()) as {
        deployment: { target: string; features: { notifications: boolean } }
      }
      expect(me.deployment.target).toBe('docker')
      return me.deployment.features
    }
    expect(await reported(on)).toEqual({ notifications: true })
    // A key that is not valid leaves the routes off, so the console is told they are off.
    expect(await reported(off.server)).toEqual({ notifications: false })
  })

  test('a notifier token can be made on a server that runs notifications, and acts as a notifier', async () => {
    const server = await started()
    const cookie = await seedSession(server, 'owner')
    const made = await send(server, '/v1/dash/tokens', {
      method: 'POST',
      body: { kind: 'svc', label: 'backend', role: 'notifier' },
      headers: { cookie, ...browser },
    })
    expect(made.status).toBe(200)
    const { token, role } = (await made.json()) as { token: string; role: string }
    expect(role).toBe('notifier')
    const authorization = { authorization: `Bearer ${token}` }
    // It reads installs (notify.read) and nothing an older role could: no console read, no credentials.
    expect((await send(server, `/v1/notify/apps/${APP}/installs`, { headers: authorization })).status).toBe(200)
    expect((await send(server, '/v1/dash/projects', { headers: authorization })).status).toBe(403)
    expect((await send(server, `/v1/notify/apps/${APP}/credentials`, { headers: authorization })).status).toBe(403)
    // The device routes of the same server refuse it as well: `/v1/admin/*` is for viewers and releasers.
    expect(
      (await send(server, '/v1/admin/releases?appId=shop&platform=ios&channel=production', { headers: authorization }))
        .status,
    ).toBe(403)
  })
})
