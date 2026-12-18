import { env } from './target'
import { describe, expect, it } from 'vitest'
import { ROUTES } from '../src/dash'
import { can, PERMISSIONS, type Action, type Principal } from '../src/permissions'
import { authenticate } from '../src/session'
import { sha256Url } from '../src/encoding'
import { ADMIN_TOKEN, adminHeaders, browserCall, consoleCall, freshIp, ORIGIN, seedMember } from './console-helpers'
import { seedToken } from './token-helpers'

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: string }).error
}

describe('request rules on /v1/auth/*', () => {
  const post = (init: RequestInit) => consoleCall('/v1/auth/signout', { method: 'POST', body: '{}', ...init })

  it('accepts a request that follows every rule', async () => {
    const response = await browserCall('/v1/auth/signout')
    expect(response.status).toBe(200)
  })

  it('refuses a missing X-Torq header with 403', async () => {
    const response = await post({ headers: { 'content-type': 'application/json', origin: ORIGIN } })
    expect(response.status).toBe(403)
    expect(await errorCode(response)).toBe('forbidden')
  })

  it('refuses a wrong X-Torq value with 403', async () => {
    const response = await post({ headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-torq': '0' } })
    expect(response.status).toBe(403)
  })

  it('refuses a missing Origin with 403', async () => {
    const response = await post({ headers: { 'content-type': 'application/json', 'x-torq': '1' } })
    expect(response.status).toBe(403)
  })

  it('refuses another site as the Origin with 403', async () => {
    const response = await post({
      headers: { 'content-type': 'application/json', 'x-torq': '1', origin: 'https://evil.example' },
    })
    expect(response.status).toBe(403)
  })

  it('refuses any content type but JSON with 415', async () => {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      const response = await post({ headers: { 'content-type': type, 'x-torq': '1', origin: ORIGIN } })
      expect(response.status, type).toBe(415)
      expect(await errorCode(response)).toBe('unsupported_media_type')
    }
    const none = await consoleCall('/v1/auth/signout', {
      method: 'POST',
      headers: { 'x-torq': '1', origin: ORIGIN },
    })
    expect(none.status).toBe(415)
  })

  it('takes a charset after the JSON type', async () => {
    const response = await post({
      headers: { 'content-type': 'application/json; charset=utf-8', 'x-torq': '1', origin: ORIGIN },
    })
    expect(response.status).toBe(200)
  })

  it('answers GET with 405 and an unknown route with 404, in the error shape', async () => {
    const wrong = await consoleCall('/v1/auth/signout')
    expect(wrong.status).toBe(405)
    const missing = await browserCall('/v1/auth/nothing')
    expect(missing.status).toBe(404)
    expect(await errorCode(missing)).toBe('not_found')
  })
})

describe('rate limit on /v1/auth/*', () => {
  it('refuses the 31st request in a minute from one IP and route with 429', async () => {
    // The local binding counts in fixed 60-second windows. Starting in a window's last 10 seconds could split the 31
    // requests across two windows, so wait for the next one.
    const into = Date.now() % 60_000
    if (into > 50_000) await new Promise((resolve) => setTimeout(resolve, 60_000 - into + 100))
    const ip = freshIp()
    const send = () => browserCall('/v1/auth/signout', { headers: { 'cf-connecting-ip': ip } })
    for (let i = 0; i < 30; i++) expect((await send()).status).toBe(200)
    const limited = await send()
    expect(limited.status).toBe(429)
    expect(await errorCode(limited)).toBe('rate_limited')
    // Another IP is not affected.
    expect((await browserCall('/v1/auth/signout')).status).toBe(200)
  }, 20_000)
})

describe('credentials on /v1/dash/*', () => {
  it('refuses a request with no credential with 401', async () => {
    const response = await consoleCall('/v1/dash/me')
    expect(response.status).toBe(401)
    expect(await errorCode(response)).toBe('unauthorized')
  })

  it('takes the admin token as a bearer credential, and it belongs to no member', async () => {
    const response = await consoleCall('/v1/dash/me', { headers: adminHeaders })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { member: unknown; deployment: { name: string; schema: number } }
    expect(body.member).toBeNull()
    expect(body.deployment.name).toBe('console.test')
  })

  it('refuses a wrong bearer token, and never falls back to the cookie', async () => {
    const member = await seedMember('owner')
    const response = await consoleCall('/v1/dash/me', {
      headers: { authorization: 'Bearer wrong', cookie: member.cookie },
    })
    expect(response.status).toBe(401)
    // The same cookie alone is fine.
    expect((await consoleCall('/v1/dash/me', { headers: { cookie: member.cookie } })).status).toBe(200)
  })

  it('knows the signed-in member by name and role', async () => {
    const member = await seedMember('releaser', { name: 'Sam' })
    const response = await consoleCall('/v1/dash/me', { headers: { cookie: member.cookie } })
    const body = (await response.json()) as { member: unknown }
    expect(body.member).toEqual({ id: member.userId, name: 'Sam', role: 'releaser' })
  })

  it('refuses an expired session, and a session whose member was removed', async () => {
    const old = await seedMember('viewer', { now: new Date(Date.now() - 31 * 86_400_000) })
    expect((await consoleCall('/v1/dash/me', { headers: { cookie: old.cookie } })).status).toBe(401)
    const removed = await seedMember('viewer')
    await env.DB.prepare('DELETE FROM members WHERE user_id = ?').bind(removed.userId).run()
    expect((await consoleCall('/v1/dash/me', { headers: { cookie: removed.cookie } })).status).toBe(401)
  })

  it('reports the device Worker, or null when it can not be reached, and counts a v4.1 server as schema 2', async () => {
    const member = await seedMember('viewer')
    const ask = async (device: Fetcher) => {
      const response = await consoleCall('/v1/dash/me', { headers: { cookie: member.cookie } }, { DEVICE: device })
      return ((await response.json()) as { deviceWorker: unknown }).deviceWorker
    }
    const device = (fetch: () => Promise<Response>) => ({ fetch }) as unknown as Fetcher
    const reply = (body: unknown, status = 200) => device(async () => Response.json(body, { status }))
    expect(await ask(reply({ ok: true, version: '9.9.9', schema: 7 }))).toEqual({ version: '9.9.9', schema: 7 })
    expect(await ask(reply({ ok: true, version: '4.1.0' }))).toEqual({ version: '4.1.0', schema: 2 })
    expect(await ask(reply({ error: 'x' }, 500))).toBeNull()
    expect(await ask(device(async () => Promise.reject(new Error('down'))))).toBeNull()
  })
})

describe('the session cache cookie', () => {
  async function cacheCookieOf(response: Response): Promise<string> {
    const header = response.headers.getSetCookie().find((c) => c.startsWith('__Host-torq_cache='))
    expect(header).toBeDefined()
    return (header as string).split(';')[0] as string
  }

  it('is set on a GET with the session cookie, with every protective attribute', async () => {
    const member = await seedMember('viewer')
    const response = await consoleCall('/v1/dash/me', { headers: { cookie: member.cookie } })
    const header = response.headers.getSetCookie().find((c) => c.startsWith('__Host-torq_cache=')) as string
    expect(header).toMatch(/Max-Age=300/)
    expect(header).toContain('Path=/')
    expect(header).toContain('HttpOnly')
    expect(header).toContain('SameSite=Strict')
    expect(header).toContain('Secure')
    expect(header).not.toContain('Domain')
  })

  it('saves the database read: a removed member keeps GET access for 5 minutes, and is refused without it', async () => {
    const member = await seedMember('owner')
    const first = await consoleCall('/v1/dash/me', { headers: { cookie: member.cookie } })
    const cache = await cacheCookieOf(first)
    await env.DB.prepare('DELETE FROM members WHERE user_id = ?').bind(member.userId).run()
    const cached = await consoleCall('/v1/dash/me', { headers: { cookie: `${member.cookie}; ${cache}` } })
    expect(cached.status).toBe(200)
    expect((await consoleCall('/v1/dash/me', { headers: { cookie: member.cookie } })).status).toBe(401)
  })

  it('stops vouching for the session after its 5 minutes', async () => {
    const member = await seedMember('viewer')
    const cache = await cacheCookieOf(await consoleCall('/v1/dash/me', { headers: { cookie: member.cookie } }))
    await env.DB.prepare('DELETE FROM members WHERE user_id = ?').bind(member.userId).run()
    // The dev clock moves the request six minutes on.
    const later = new Date(Date.now() + 6 * 60_000).toISOString()
    const response = await consoleCall(
      '/v1/dash/me',
      { headers: { cookie: `torq_session=${member.token}; ${cache.replace('__Host-', '')}`, 'x-torq-now': later } },
      { TORQ_DEV: '1' },
      'http://localhost',
    )
    expect(response.status).toBe(401)
  })

  it('writes read the role from the database: a demoted owner is a viewer to the next POST', async () => {
    const member = await seedMember('owner')
    const cache = await cacheCookieOf(await consoleCall('/v1/dash/me', { headers: { cookie: member.cookie } }))
    await env.DB.prepare("UPDATE members SET role = 'viewer' WHERE user_id = ?").bind(member.userId).run()
    const cookie = `${member.cookie}; ${cache}`
    const read = await authenticate(env as never, new Request(`${ORIGIN}/v1/dash/me`, { headers: { cookie } }))
    expect(read?.principal).toMatchObject({ kind: 'session', role: 'owner' })
    const write = await authenticate(
      env as never,
      new Request(`${ORIGIN}/v1/dash/me`, { method: 'POST', headers: { cookie } }),
    )
    expect(write?.principal).toMatchObject({ kind: 'session', role: 'viewer' })
  })

  it('ignores a forged cache cookie, and a cache made for another session', async () => {
    const owner = await seedMember('owner')
    const viewer = await seedMember('viewer')
    const ownerCache = await cacheCookieOf(await consoleCall('/v1/dash/me', { headers: { cookie: owner.cookie } }))
    // Another session's cache, with this session's cookie: the role comes from the database.
    const request = new Request(`${ORIGIN}/v1/dash/me`, { headers: { cookie: `${viewer.cookie}; ${ownerCache}` } })
    expect((await authenticate(env as never, request))?.principal).toMatchObject({ role: 'viewer' })
    // A payload edited to say owner no longer matches its signature.
    const [payload, mac] = ownerCache.split('=')[1]?.split('.') as [string, string]
    const forged = btoa(
      JSON.stringify({
        ...JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))),
        r: 'owner',
        m: viewer.userId,
      }),
    )
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    const tampered = new Request(`${ORIGIN}/v1/dash/me`, {
      headers: { cookie: `${viewer.cookie}; __Host-torq_cache=${forged}.${mac}` },
    })
    expect((await authenticate(env as never, tampered))?.principal).toMatchObject({ role: 'viewer' })
  })

  it('slides the expiry at most once a day', async () => {
    const stale = await seedMember('viewer', { now: new Date(Date.now() - 3 * 86_400_000) })
    const hash = await sha256Url(stale.token)
    const read = () =>
      env.DB.prepare('SELECT expires_at, refreshed_at FROM sessions WHERE id_hash = ?')
        .bind(hash)
        .first<{ expires_at: string; refreshed_at: string }>()
    const before = await read()
    await consoleCall('/v1/dash/me', { headers: { cookie: stale.cookie } })
    const after = await read()
    expect((after?.refreshed_at ?? '') > (before?.refreshed_at ?? '')).toBe(true)
    expect((after?.expires_at ?? '') > (before?.expires_at ?? '')).toBe(true)
    // A second read the same day writes nothing.
    await consoleCall('/v1/dash/me', { headers: { cookie: stale.cookie } })
    expect(await read()).toEqual(after)
  })

  it('sends the session cookie again with a fresh 30-day Max-Age when the expiry slides, and only then', async () => {
    const stale = await seedMember('viewer', { now: new Date(Date.now() - 3 * 86_400_000) })
    const sessionCookies = (response: Response) =>
      response.headers.getSetCookie().filter((c) => c.startsWith('__Host-torq_session='))
    const first = await consoleCall('/v1/dash/me', { headers: { cookie: stale.cookie } })
    expect(first.status).toBe(200)
    const [cookie] = sessionCookies(first)
    expect(sessionCookies(first)).toHaveLength(1)
    expect(cookie).toBe(
      `__Host-torq_session=${stale.token}; Max-Age=${30 * 86_400}; Path=/; HttpOnly; SameSite=Strict; Secure`,
    )
    // The same day, no cache cookie: the row is read, it is not a day old, and no cookie is sent.
    const second = await consoleCall('/v1/dash/me', { headers: { cookie: stale.cookie } })
    expect(second.status).toBe(200)
    expect(sessionCookies(second)).toEqual([])
    // A session made today has nothing to slide.
    const fresh = await seedMember('viewer')
    const third = await consoleCall('/v1/dash/me', { headers: { cookie: fresh.cookie } })
    expect(sessionCookies(third)).toEqual([])
  })
})

describe('the local test server', () => {
  it('drops Secure and the __Host- prefix only with TORQ_DEV=1 and the host localhost', async () => {
    const member = await seedMember('viewer')
    const dev = await consoleCall(
      '/v1/dash/me',
      { headers: { cookie: `torq_session=${member.token}` } },
      { TORQ_DEV: '1' },
      'http://localhost',
    )
    expect(dev.status).toBe(200)
    const cookie = dev.headers.getSetCookie().find((c) => c.startsWith('torq_cache=')) as string
    expect(cookie).toBeDefined()
    expect(cookie).not.toContain('Secure')
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Strict')
    // TORQ_DEV on another host changes nothing: the dev cookie is not read, and the real one is.
    const elsewhere = await consoleCall(
      '/v1/dash/me',
      { headers: { cookie: `torq_session=${member.token}` } },
      { TORQ_DEV: '1' },
    )
    expect(elsewhere.status).toBe(401)
    // The host localhost without TORQ_DEV is a production request.
    const noFlag = await consoleCall(
      '/v1/dash/me',
      { headers: { cookie: `torq_session=${member.token}` } },
      {},
      'http://localhost',
    )
    expect(noFlag.status).toBe(401)
  })

  it('honours x-torq-now only with TORQ_DEV=1 and the host localhost', async () => {
    const member = await seedMember('viewer')
    // 40 days on, the 30-day session has ended.
    const future = new Date(Date.now() + 40 * 86_400_000).toISOString()
    const headers = { 'x-torq-now': future }
    const prod = await consoleCall('/v1/dash/me', { headers: { ...headers, cookie: member.cookie } })
    expect(prod.status).toBe(200)
    const noFlag = await consoleCall(
      '/v1/dash/me',
      { headers: { ...headers, cookie: `torq_session=${member.token}` } },
      {},
      'http://localhost',
    )
    expect(noFlag.status).toBe(401)
    const flagElsewhere = await consoleCall(
      '/v1/dash/me',
      { headers: { ...headers, cookie: member.cookie } },
      { TORQ_DEV: '1' },
    )
    expect(flagElsewhere.status).toBe(200)
    const dev = await consoleCall(
      '/v1/dash/me',
      { headers: { ...headers, cookie: `torq_session=${member.token}` } },
      { TORQ_DEV: '1' },
      'http://localhost',
    )
    expect(dev.status).toBe(401)
  })
})

describe('sign-out', () => {
  it('ends the session and clears every cookie', async () => {
    const member = await seedMember('viewer')
    const response = await browserCall('/v1/auth/signout', { cookie: member.cookie })
    expect(response.status).toBe(200)
    const cleared = response.headers.getSetCookie()
    for (const name of ['__Host-torq_session', '__Host-torq_cache', '__Host-torq_challenge']) {
      expect(cleared.some((c) => c.startsWith(`${name}=;`) && c.includes('Max-Age=0'))).toBe(true)
    }
    expect((await consoleCall('/v1/dash/me', { headers: { cookie: member.cookie } })).status).toBe(401)
    const row = await env.DB.prepare('SELECT 1 AS found FROM sessions WHERE id_hash = ?')
      .bind(await sha256Url(member.token))
      .first()
    expect(row).toBeNull()
  })

  it('is a success with no session at all', async () => {
    expect((await browserCall('/v1/auth/signout')).status).toBe(200)
  })
})

describe('the permission table', () => {
  // Written out by hand from dashboard.md, "Permissions", so a slip in permissions.ts can't also slip in the test.
  // Columns: viewer, releaser, owner, admin token, service token (viewer, releaser), personal token = member's role.
  const GRID: Record<
    Action,
    {
      session: ('viewer' | 'releaser' | 'owner')[]
      admin: boolean
      service: ('viewer' | 'releaser' | 'notifier')[]
      sessionOnly: boolean
    }
  > = {
    read: {
      session: ['viewer', 'releaser', 'owner'],
      admin: true,
      service: ['viewer', 'releaser'],
      sessionOnly: false,
    },
    'release.act': { session: ['releaser', 'owner'], admin: true, service: ['releaser'], sessionOnly: false },
    'release.upload': { session: ['releaser', 'owner'], admin: true, service: ['releaser'], sessionOnly: false },
    // Ship's build numbers (ship.md, D7): the owner and the admin token, by token or session, never a service token.
    'build_number.raise': { session: ['owner'], admin: true, service: [], sessionOnly: false },
    'item.update': { session: ['releaser', 'owner'], admin: true, service: ['releaser'], sessionOnly: false },
    'announcement.publish': { session: ['releaser', 'owner'], admin: true, service: ['releaser'], sessionOnly: false },
    'feedback.admin': { session: ['owner'], admin: true, service: [], sessionOnly: false },
    members: { session: ['owner'], admin: false, service: [], sessionOnly: true },
    'tokens.own': { session: ['viewer', 'releaser', 'owner'], admin: false, service: [], sessionOnly: true },
    // A token revokes itself. A session passes the row, and its handler refuses it.
    'token.self': {
      session: ['viewer', 'releaser', 'owner'],
      admin: false,
      service: ['viewer', 'releaser'],
      sessionOnly: false,
    },
    'passkeys.own': { session: ['viewer', 'releaser', 'owner'], admin: false, service: [], sessionOnly: true },
    'owner.settings': { session: ['owner'], admin: false, service: [], sessionOnly: true },
    'owner.claim': { session: [], admin: true, service: [], sessionOnly: false },
    // notifications.md, section 9. A `notifier` is on none of the rows above and only on some of these.
    'notify.read': {
      session: ['viewer', 'releaser', 'owner'],
      admin: true,
      service: ['viewer', 'releaser', 'notifier'],
      sessionOnly: false,
    },
    'notify.send': { session: ['releaser', 'owner'], admin: true, service: ['notifier'], sessionOnly: false },
    'notify.workflows': { session: ['releaser', 'owner'], admin: true, service: ['notifier'], sessionOnly: false },
    'notify.users': { session: ['owner'], admin: true, service: ['notifier'], sessionOnly: false },
    'notify.admin': { session: ['owner'], admin: true, service: [], sessionOnly: false },
  }
  const roles = ['viewer', 'releaser', 'owner'] as const

  it('has exactly the rows of the design', () => {
    expect(Object.keys(PERMISSIONS).sort()).toEqual(Object.keys(GRID).sort())
  })

  for (const [action, want] of Object.entries(GRID) as [Action, (typeof GRID)[Action]][]) {
    it(`${action}: who can do it`, () => {
      expect(can(action, { kind: 'admin' })).toBe(want.admin)
      for (const role of roles) {
        const session: Principal = { kind: 'session', userId: 'u', role }
        expect(can(action, session), `session ${role}`).toBe(want.session.includes(role))
        // A personal token acts as its member, except on session-only rows.
        const personal: Principal = { kind: 'personal', tokenId: 't', userId: 'u', role }
        expect(can(action, personal), `personal ${role}`).toBe(!want.sessionOnly && want.session.includes(role))
      }
      for (const role of ['viewer', 'releaser', 'notifier'] as const) {
        const service: Principal = { kind: 'service', tokenId: 't', role }
        expect(can(action, service), `service ${role}`).toBe(want.service.includes(role))
      }
    })
  }

  it('is named by every route', () => {
    expect(ROUTES.length).toBeGreaterThan(0)
    for (const route of ROUTES) expect(PERMISSIONS[route.action], String(route.pattern)).toBeDefined()
  })
})

describe('the notifier role', () => {
  /** A service token as `POST /v1/dash/tokens` leaves a notifier: a viewer row, listed in `notifier_tokens`. */
  async function seedNotifier() {
    const token = await seedToken('svc', 'viewer')
    await env.DB.prepare('INSERT INTO notifier_tokens (token_id) VALUES (?)').bind(token.id).run()
    return token
  }

  it('is refused read, release.act, release.upload and token.self, whatever its stored role says', async () => {
    const notifier = await seedNotifier()
    const call = (path: string, method: string) =>
      consoleCall(path, {
        method,
        headers: { ...notifier.headers, 'content-type': 'application/json' },
        body: method === 'GET' ? undefined : '{}',
      })
    expect((await call('/v1/dash/projects', 'GET')).status).toBe(403)
    expect((await call('/v1/dash/rollback', 'POST')).status).toBe(403)
    expect((await call('/v1/dash/assets/missing', 'POST')).status).toBe(403)
    expect((await call('/v1/dash/tokens/self', 'DELETE')).status).toBe(403)
    // The token itself is still valid: it is a viewer in every table the notifier is not named in.
    const principal = await authenticate(
      env,
      new Request('https://console.test/v1/dash/me', { headers: notifier.headers }),
    )
    expect(principal?.principal).toMatchObject({ kind: 'service', role: 'notifier' })
  })

  it('is not granted to a releaser token: notify.send is the notifier’s alone', async () => {
    const releaser = await seedToken('svc', 'releaser')
    const principal = await authenticate(
      env,
      new Request('https://console.test/v1/dash/me', { headers: releaser.headers }),
    )
    expect(principal?.principal).toMatchObject({ kind: 'service', role: 'releaser' })
    for (const action of ['notify.send', 'notify.workflows', 'notify.users', 'notify.admin'] as const) {
      expect(can(action, principal?.principal as Principal), action).toBe(false)
    }
    expect(can('notify.read', principal?.principal as Principal)).toBe(true)
  })

  it('cannot be made on a server that does not run notifications', async () => {
    const owner = await seedMember('owner')
    const refused = await browserCall(
      '/v1/dash/tokens',
      { body: { kind: 'svc', label: 'backend', role: 'notifier' }, cookie: owner.cookie },
      { NOTIFY_ENABLED: undefined },
    )
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ error: 'notifications_off' })
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens WHERE label = 'backend'").first<{ n: number }>()
    expect(rows?.n).toBe(0)
  })

  it('is made as a viewer plus a notifier_tokens row when notifications run, and listed as notifier', async () => {
    const owner = await seedMember('owner')
    const made = await browserCall(
      '/v1/dash/tokens',
      { body: { kind: 'svc', label: 'backend-on', role: 'notifier' }, cookie: owner.cookie },
      { NOTIFY_ENABLED: true },
    )
    expect(made.status).toBe(200)
    const body = (await made.json()) as { id: string; role: string; token: string }
    expect(body.role).toBe('notifier')
    const stored = await env.DB.prepare(
      'SELECT t.role, n.token_id FROM tokens t LEFT JOIN notifier_tokens n ON n.token_id = t.id WHERE t.id = ?',
    )
      .bind(body.id)
      .first<{ role: string; token_id: string | null }>()
    expect(stored).toEqual({ role: 'viewer', token_id: body.id })
    const listed = await browserCall('/v1/dash/tokens', { method: 'GET', cookie: owner.cookie })
    const tokens = ((await listed.json()) as { tokens: { id: string; role: string }[] }).tokens
    expect(tokens.find((token) => token.id === body.id)?.role).toBe('notifier')
  })
})

describe('responses', () => {
  it('carry the console security headers and are never cached', async () => {
    const response = await consoleCall('/v1/dash/me')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response.headers.get('permissions-policy')).toBe('camera=(), microphone=(), geolocation=()')
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('never contain a secret', async () => {
    const member = await seedMember('owner')
    const texts = [
      await (await consoleCall('/v1/dash/me', { headers: { cookie: member.cookie } })).text(),
      await (await consoleCall('/v1/dash/me', { headers: adminHeaders })).text(),
      await (await consoleCall('/v1/dash/me')).text(),
    ]
    for (const text of texts) {
      expect(text).not.toContain(env.TORQ_AUTH_SECRET)
      expect(text).not.toContain(ADMIN_TOKEN)
      expect(text).not.toContain(member.token)
    }
  })
})
