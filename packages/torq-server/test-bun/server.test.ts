import { existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, spyOn, test } from 'bun:test'
import { generateKeyPair, pemToDer } from 'torq-protocol'
import { ConfigError, readConfig, start, type RunningServer, type ServerConfig } from '../src/bun'
import consoleWorker from '../src/console'
import deviceWorker from '../src/device'
import { randomToken, sha256Url } from '../src/encoding'
import { SoftwareAuthenticator } from '../test/webauthn'
import { ASSETS, MIGRATIONS, cleanup, tempDir, withEnv } from './helpers'

const ADMIN = 'admin-token-for-tests'

function config(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    publicUrl: 'https://torq.test',
    adminToken: ADMIN,
    authSecret: 'auth-secret-for-tests',
    dataDir: tempDir(),
    port: 0,
    trustProxy: false,
    dev: false,
    migrationsDir: MIGRATIONS,
    consoleDir: ASSETS,
    timer: false,
    log: () => undefined,
    ...overrides,
  }
}

async function run(overrides: Partial<ServerConfig> = {}): Promise<RunningServer> {
  const server = await start(config(overrides))
  cleanup(() => server.stop())
  return server
}

const at = (server: RunningServer, path: string, init: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${server.port}${path}`, init)

describe('the server over HTTP', () => {
  test('reports the server keys in its health', async () => {
    const pair = await generateKeyPair()
    const secret = btoa(String.fromCharCode(...pemToDer(pair.privatePem, 'PRIVATE KEY')))
    const server = await run({ serverKeyA: secret, serverKeyCurrent: 'A' })
    expect(await (await at(server, '/v1/health')).json()).toMatchObject({
      ok: true,
      protocol: 2,
      serverKey: `${pair.keyId}:${pair.publicSpkiBase64}`,
      serverKeySlot: 'A',
      previousServerKeyId: null,
      previousServerKeySlot: null,
    })
    // A server with no key reports the fields as null.
    const bare = await run()
    expect(await (await at(bare, '/v1/health')).json()).toMatchObject({ protocol: 2, serverKey: null })
  })

  test('serves the health route, the console page and its security headers on one port', async () => {
    const server = await run()
    const health = await at(server, '/v1/health')
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ ok: true, version: 'test', schema: server.migrated.schema })

    const page = await at(server, '/')
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toContain('text/html')
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    // A client-side route gets the same page.
    expect(await (await at(server, '/members')).text()).toBe(await page.text())
  })

  test('sends device routes to the device handlers and the rest to the console', async () => {
    const server = await run()
    // The device Worker's launch route wants a JSON body; the console's unknown /v1 route is a JSON 404.
    const launch = await at(server, '/v1/launch', {
      method: 'POST',
      body: 'not json',
      headers: { 'content-type': 'application/json' },
    })
    expect(launch.status).toBe(400)
    expect((await at(server, '/v1/launch')).status).toBe(405)
    const unknown = await at(server, '/v1/nope')
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toMatchObject({ error: 'not_found' })
    expect((await at(server, '/v1/dash/me')).status).toBe(401)
  })

  test('the admin routes need the token', async () => {
    const server = await run()
    const path = '/v1/admin/releases?appId=app&platform=ios&channel=production'
    expect((await at(server, path)).status).toBe(401)
    expect((await at(server, path, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401)
    const listed = await at(server, path, { headers: { authorization: `Bearer ${ADMIN}` } })
    expect(listed.status).toBe(200)
    expect(await listed.json()).toEqual({ releases: [] })
  })

  test('handles a request for the public origin whatever Host it came with', async () => {
    const server = await run()
    const response = await at(server, '/v1/health', { headers: { host: 'evil.example' } })
    expect(response.status).toBe(200)
  })

  test('limits launches per socket address, and ignores addresses a client claims', async () => {
    const server = await run({ launchLimit: 2 })
    const launch = (headers: Record<string, string> = {}) =>
      at(server, '/v1/launch', {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json', ...headers },
      })
    expect((await launch({ 'x-forwarded-for': '1.1.1.1', 'cf-connecting-ip': '2.2.2.2' })).status).not.toBe(429)
    expect((await launch({ 'x-forwarded-for': '3.3.3.3', 'cf-connecting-ip': '4.4.4.4' })).status).not.toBe(429)
    const third = await launch({ 'x-forwarded-for': '5.5.5.5', 'cf-connecting-ip': '6.6.6.6' })
    expect(third.status).toBe(429)
    expect(await third.json()).toMatchObject({ error: 'rate_limited' })
  })

  test('behind a trusted proxy the limit counts the address the proxy added', async () => {
    const server = await run({ launchLimit: 1, trustProxy: true })
    const launch = (ip: string) =>
      at(server, '/v1/launch', {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': `9.9.9.9, ${ip}` },
      })
    expect((await launch('198.51.100.1')).status).not.toBe(429)
    expect((await launch('198.51.100.1')).status).toBe(429)
    expect((await launch('198.51.100.2')).status).not.toBe(429)
  })

  test('the launch limit counts an IPv6 /64 as one address', async () => {
    const server = await run({ launchLimit: 1, trustProxy: true })
    const launch = (ip: string) =>
      at(server, '/v1/launch', {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      })
    expect((await launch('2001:db8:0:1::1')).status).not.toBe(429)
    expect((await launch('2001:db8:0:1:aaaa:bbbb:cccc:dddd')).status).toBe(429)
    expect((await launch('2001:db8:0:2::1')).status).not.toBe(429)
  })

  test('keeps its data across a restart', async () => {
    const dataDir = tempDir()
    const first = await start(config({ dataDir }))
    await first.env.DB.prepare(
      "INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq) VALUES ('app', 'ios', ?, '1.0.0', 'now', 0)",
    )
      .bind('f'.repeat(64))
      .run()
    await first.env.BUNDLES.put('abc', 'bundle bytes')
    await first.stop()

    const second = await run({ dataDir })
    expect(second.migrated.applied).toEqual([])
    const row = await second.env.DB.prepare('SELECT count(*) AS n FROM binaries').first<{ n: number }>()
    expect(row?.n).toBe(1)
    expect(await new Response((await second.env.BUNDLES.get('abc'))?.body).text()).toBe('bundle bytes')
  })

  test('stop folds the write-ahead log into the database file', async () => {
    const dataDir = tempDir()
    const server = await start(config({ dataDir }))
    await at(server, '/v1/health')
    await server.stop()
    expect(existsSync(join(dataDir, 'torq.db-wal')) ? statSync(join(dataDir, 'torq.db-wal')).size : 0).toBe(0)
  })

  test('stop lets a download in flight finish before it closes the database', async () => {
    const server = await start(config())
    const sha = 'b'.repeat(64)
    const size = 16 * 1024 * 1024
    await server.env.BUNDLES.put(sha, new Uint8Array(size))
    const response = await at(server, `/v1/bundles/${sha}`)
    const reader = (response.body as ReadableStream<Uint8Array>).getReader()
    let got = (await reader.read()).value?.byteLength ?? 0
    const stopped = server.stop()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      got += value.byteLength
      await Bun.sleep(1)
    }
    await stopped
    expect(got).toBe(size)
  })

  test('stop closes a request that is still open after the grace', async () => {
    const server = await start(config())
    const sha = 'c'.repeat(64)
    await server.env.BUNDLES.put(sha, new Uint8Array(16 * 1024 * 1024))
    const response = await at(server, `/v1/bundles/${sha}`)
    const reader = (response.body as ReadableStream<Uint8Array>).getReader()
    await reader.read()
    // The client now reads nothing, so the download cannot finish.
    await server.stop(200)
    let failed = false
    try {
      for (;;) if ((await reader.read()).done) break
    } catch {
      failed = true
    }
    expect(failed).toBe(true)
  })

  test('tick runs the checks once, and a pass that is still running is skipped', async () => {
    const server = await run()
    await Promise.all([server.tick(), server.tick()])
    const runs = await server.env.DB.prepare('SELECT count(*) AS n FROM check_runs').first<{ n: number }>()
    expect(runs?.n).toBe(1)
  })

  test('refuses to start on a database from a newer Torq', async () => {
    const dataDir = tempDir()
    const newer = tempDir()
    for (const name of ['0001_a.sql', '0002_b.sql'])
      writeFileSync(join(newer, name), 'CREATE TABLE IF NOT EXISTS x (y INTEGER);')
    const { Database } = await import('bun:sqlite')
    const { migrate } = await import('../src/adapters/migrate')
    const db = new Database(join(dataDir, 'torq.db'), { create: true })
    migrate(db, { migrations: newer, backups: join(dataDir, 'backups') })
    db.close()
    await expect(start(config({ dataDir }))).rejects.toThrow('written by a newer version')
  })
})

describe('moving mode and the console origin', () => {
  const PUBLIC = 'https://torq.test'
  const CONSOLE = 'https://console.torq.test'

  async function seedOwner(server: RunningServer): Promise<string> {
    const userId = randomToken(16)
    const token = randomToken(32)
    const now = new Date().toISOString()
    await server.env.DB.batch([
      server.env.DB.prepare('INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)').bind(userId, 'Sam', now),
      server.env.DB.prepare('INSERT INTO members (user_id, role, created_at) VALUES (?, ?, ?)').bind(
        userId,
        'owner',
        now,
      ),
      server.env.DB.prepare(
        'INSERT INTO sessions (id_hash, user_id, expires_at, refreshed_at, reauth_at) VALUES (?, ?, ?, ?, ?)',
      ).bind(await sha256Url(token), userId, new Date(Date.now() + 86_400_000).toISOString(), now, now),
    ])
    return `__Host-torq_session=${token}`
  }

  const browser = (server: RunningServer, path: string, cookie: string, origin: string, body: unknown = {}) =>
    at(server, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-torq': '1', origin, cookie },
      body: JSON.stringify(body),
    })

  const checkRuns = (server: RunningServer) => server.env.DB.prepare('SELECT COUNT(*) AS n FROM check_runs').first('n')

  test('a server started with moving: true ticks without writing a check_runs row', async () => {
    const moving = await run({ moving: true })
    await moving.tick(new Date())
    expect(await checkRuns(moving)).toBe(0)
    expect(await moving.env.DB.prepare("SELECT COUNT(*) AS n FROM lease WHERE name = 'checks'").first('n')).toBe(0)
    // The same call on a server that is not moving does run a pass.
    const running = await run()
    await running.tick(new Date())
    expect(await checkRuns(running)).toBe(1)
  })

  test('a moving server serves health and bundles and refuses the rest', async () => {
    const server = await run({ moving: true })
    expect(await (await at(server, '/v1/health')).json()).toMatchObject({ ok: true, moving: true, target: 'docker' })
    const launch = await at(server, '/v1/launch', { method: 'POST', body: '{}' })
    expect(launch.status).toBe(503)
    expect(await launch.json()).toMatchObject({ error: 'moving' })
    expect((await at(server, '/v1/dash/me')).status).toBe(503)
    expect((await at(server, '/v1/admin/releases')).status).toBe(503)
    // The notification routes write too, and they are handled before the Workers' own allow-list.
    const register = await at(server, '/v1/notify/installs', { method: 'POST', body: '{}' })
    expect(register.status).toBe(503)
    expect(await register.json()).toMatchObject({ error: 'moving' })
    expect(await (await at(server, '/v1/dash/notify/apps/a/workflows')).json()).toMatchObject({ error: 'moving' })
    // The device handler's own answer for a bundle nobody has stored: not the moving refusal.
    expect((await at(server, `/v1/bundles/${'0'.repeat(64)}`)).status).toBe(404)
    // The console's files still load.
    expect((await at(server, '/')).status).toBe(200)
  })

  test('a server that is not moving reports moving: false and target docker', async () => {
    const server = await run()
    expect(await (await at(server, '/v1/health')).json()).toMatchObject({ moving: false, target: 'docker' })
  })

  test('a passkey ceremony on the console origin succeeds', async () => {
    const server = await run({ consoleUrl: CONSOLE })
    const cookie = await seedOwner(server)
    const options = await browser(server, '/v1/dash/passkeys/options', cookie, CONSOLE)
    expect(options.status).toBe(200)
    const challenge = (await options.json()) as Parameters<SoftwareAuthenticator['register']>[0]
    // The relying party is the console origin's host, so a passkey made at the old console host stays valid.
    expect(challenge.rp.id).toBe('console.torq.test')
    const credential = await new SoftwareAuthenticator(CONSOLE, 'console.torq.test').register(challenge)
    // The ceremony's challenge travels in a cookie the options answer sets, as it does in a browser.
    const challengeCookie = options.headers.getSetCookie().map((header) => header.split(';')[0])
    const finish = await browser(server, '/v1/dash/passkeys/finish', [cookie, ...challengeCookie].join('; '), CONSOLE, {
      credential,
    })
    expect(finish.status).toBe(200)
  })

  test('a console POST at the server address fails the Origin rule, and a GET still works', async () => {
    const server = await run({ consoleUrl: CONSOLE })
    const cookie = await seedOwner(server)
    const refused = await browser(server, '/v1/dash/passkeys/options', cookie, PUBLIC)
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ error: 'forbidden' })
    // Reads and bearer requests work at either: the Origin rule is for requests that write.
    expect((await at(server, '/v1/dash/me', { headers: { cookie, origin: PUBLIC } })).status).toBe(200)
  })

  test('without TORQ_CONSOLE_URL the console origin is the public URL, as before', async () => {
    const server = await run()
    const cookie = await seedOwner(server)
    expect((await browser(server, '/v1/dash/passkeys/options', cookie, PUBLIC)).status).toBe(200)
    expect((await browser(server, '/v1/dash/passkeys/options', cookie, CONSOLE)).status).toBe(403)
  })

  test('a device route is answered as publicUrl and a console route as consoleUrl, whatever Host it came with', async () => {
    const server = await run({ consoleUrl: CONSOLE })
    const device = spyOn(deviceWorker, 'fetch')
    const consoleSide = spyOn(consoleWorker, 'fetch')
    cleanup(() => {
      device.mockRestore()
      consoleSide.mockRestore()
    })
    const host = { host: 'console.torq.test' }
    await at(server, '/v1/launch', {
      method: 'POST',
      body: '{}',
      headers: { ...host, 'content-type': 'application/json' },
    })
    await at(server, '/v1/bundles/abc', { headers: host })
    await at(server, '/v1/admin/releases', { headers: host })
    await at(server, '/v1/health', { headers: host })
    await at(server, '/v1/dash/me', { headers: host })
    await at(server, '/members', { headers: host })
    const origins = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls.map(([request]) => new URL((request as Request).url).origin)
    expect(origins(device)).toEqual([PUBLIC, PUBLIC, PUBLIC])
    expect(origins(consoleSide)).toEqual([CONSOLE, CONSOLE, CONSOLE])
  })
})

describe('readConfig', () => {
  const base = { TORQ_ADMIN_TOKEN: 'a', TORQ_AUTH_SECRET: 'b', TORQ_PUBLIC_URL: 'https://torq.example.com/' }
  /** `dist/` of a package that was never built: its `migrations`, and the fixed test page standing in for `assets/`. */
  function unbuiltDist(): string {
    const root = tempDir()
    symlinkSync(MIGRATIONS, join(root, 'migrations'))
    symlinkSync(ASSETS, join(root, 'assets'))
    mkdirSync(join(root, 'dist'))
    return join(root, 'dist')
  }

  test('reads the settings and defaults the rest', () => {
    const bundleDir = unbuiltDist()
    const read = readConfig(base, bundleDir)
    expect(read).toMatchObject({
      publicUrl: 'https://torq.example.com',
      port: 8787,
      dataDir: '/data',
      trustProxy: false,
      dev: false,
    })
    expect(read.launchLimit).toBeUndefined()
    expect(read.resendKey).toBeUndefined()
    // With nothing next to `bun.js`, the folders are the package's own.
    expect(read.migrationsDir).toBe(join(bundleDir, '..', 'migrations'))
    expect(read.consoleDir).toBe(join(bundleDir, '..', 'assets'))
  })

  test('reads the server key slots, and counts an empty value as unset', () => {
    const bundleDir = unbuiltDist()
    const keys = { TORQ_SERVER_KEY_A: ' AAAA ', TORQ_SERVER_KEY_B: '', TORQ_SERVER_KEY_CURRENT: ' A ' }
    expect(readConfig({ ...base, ...keys }, bundleDir)).toMatchObject({
      serverKeyA: 'AAAA',
      serverKeyB: undefined,
      serverKeyCurrent: 'A',
    })
    expect(readConfig(base, bundleDir).serverKeyA).toBeUndefined()
  })

  test('reads the optional settings', () => {
    const bundleDir = unbuiltDist()
    const read = readConfig(
      {
        ...base,
        PORT: '9000',
        TORQ_DATA: '/srv/torq',
        TORQ_TRUST_PROXY: '1',
        TORQ_DEV: '1',
        RESEND_API_KEY: ' re_x ',
        TORQ_LAUNCH_LIMIT: '30',
      },
      bundleDir,
    )
    expect(read).toMatchObject({
      port: 9000,
      dataDir: '/srv/torq',
      trustProxy: true,
      dev: true,
      resendKey: 're_x',
      launchLimit: 30,
    })
  })

  test('reads TORQ_MOVING, TORQ_CHECKS and TORQ_CONSOLE_URL', () => {
    const bundleDir = unbuiltDist()
    // Unset: not moving, the timer on, no separate console origin.
    expect(readConfig(base, bundleDir)).toMatchObject({ moving: false, timer: true, consoleUrl: undefined })
    // Only `TORQ_MOVING=1` is moving; only `TORQ_CHECKS=0` turns the timer off.
    expect(readConfig({ ...base, TORQ_MOVING: '1' }, bundleDir).moving).toBe(true)
    expect(readConfig({ ...base, TORQ_MOVING: '0' }, bundleDir).moving).toBe(false)
    expect(readConfig({ ...base, TORQ_MOVING: 'true' }, bundleDir).moving).toBe(false)
    expect(readConfig({ ...base, TORQ_CHECKS: '0' }, bundleDir).timer).toBe(false)
    expect(readConfig({ ...base, TORQ_CHECKS: ' 0 ' }, bundleDir).timer).toBe(false)
    expect(readConfig({ ...base, TORQ_CHECKS: '1' }, bundleDir).timer).toBe(true)
    expect(readConfig({ ...base, TORQ_CHECKS: '' }, bundleDir).timer).toBe(true)
    expect(readConfig({ ...base, TORQ_CONSOLE_URL: ' https://console.example.com/ ' }, bundleDir).consoleUrl).toBe(
      'https://console.example.com',
    )
    expect(readConfig({ ...base, TORQ_CONSOLE_URL: '' }, bundleDir).consoleUrl).toBeUndefined()
  })

  test('validates TORQ_CONSOLE_URL like TORQ_PUBLIC_URL', () => {
    const bundleDir = unbuiltDist()
    for (const bad of [
      'console.example.com',
      'ftp://console.example.com',
      'https://console.example.com/path',
      'https://a@b.example',
      'https://c.example.com/?q=1',
    ]) {
      expect(() => readConfig({ ...base, TORQ_CONSOLE_URL: bad }, bundleDir)).toThrow(
        'TORQ_CONSOLE_URL must be an address such as https://torq.example.com, with no path',
      )
    }
    // Both problems come in one error.
    const error = (() => {
      try {
        readConfig({ ...base, TORQ_PUBLIC_URL: 'nope', TORQ_CONSOLE_URL: 'nope' }, bundleDir)
      } catch (caught) {
        return caught as Error
      }
    })()
    expect(error).toBeInstanceOf(ConfigError)
    expect(error?.message).toContain('TORQ_PUBLIC_URL must be an address')
    expect(error?.message).toContain('TORQ_CONSOLE_URL must be an address')
  })

  test('reads the process environment through withEnv, and puts it back', () => {
    const bundleDir = unbuiltDist()
    process.env.TORQ_MOVING = 'kept'
    delete process.env.TORQ_CHECKS
    withEnv({ ...base, TORQ_MOVING: '1', TORQ_CHECKS: '0' }, () => {
      expect(readConfig(process.env, bundleDir)).toMatchObject({ moving: true, timer: false })
    })
    expect(process.env.TORQ_MOVING).toBe('kept')
    expect('TORQ_CHECKS' in process.env).toBe(false)
    delete process.env.TORQ_MOVING
  })

  test('lists every problem at once', () => {
    const bundleDir = unbuiltDist()
    const error = (() => {
      try {
        readConfig({ TORQ_PUBLIC_URL: 'https://torq.example.com/path', PORT: 'abc', TORQ_LAUNCH_LIMIT: '0' }, bundleDir)
      } catch (caught) {
        return caught
      }
    })()
    expect(error).toBeInstanceOf(ConfigError)
    const message = (error as Error).message
    expect(message).toContain('TORQ_ADMIN_TOKEN is not set')
    expect(message).toContain('TORQ_AUTH_SECRET is not set')
    expect(message).toContain('TORQ_PUBLIC_URL must be an address')
    expect(message).toContain('PORT must be a whole number')
    expect(message).toContain('TORQ_LAUNCH_LIMIT must be 1 or more')
  })

  test('prefers the folders next to bun.js, as in the image', () => {
    const image = tempDir()
    mkdirSync(join(image, 'migrations'))
    mkdirSync(join(image, 'console'))
    const read = readConfig(base, image)
    expect(read.migrationsDir).toBe(join(image, 'migrations'))
    expect(read.consoleDir).toBe(join(image, 'console'))
  })
})
