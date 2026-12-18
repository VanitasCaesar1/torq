import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { commandHelp, parseCommand } from '../src/args'
import { realCliDeps, runCli } from '../src/cli'
import { writeTorqConfig } from '../src/config'
import { makeApp, makeContext } from './helpers'

const ADMIN = 'admin-token-value-1234567890'
const P8 = '-----BEGIN PRIVATE KEY-----\nQUJDREVGR0g=\n-----END PRIVATE KEY-----\n'

describe('torq notify', () => {
  let server: ReturnType<typeof Bun.serve>
  let calls: { method: string; url: string; authorization: string | null; type: string | null; body: string }[] = []
  let answer: (url: URL, method: string) => Response = () => Response.json({})
  let root: string

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        calls.push({
          method: request.method,
          url: url.pathname + url.search,
          authorization: request.headers.get('authorization'),
          type: request.headers.get('content-type'),
          body: await request.text(),
        })
        return answer(url, request.method)
      },
    })
    root = await makeApp({ name: 'MyApp' })
    await writeTorqConfig(root, {
      appId: 'myapp',
      channel: 'production',
      server: null,
      workerName: 'torq',
      console: `http://localhost:${server.port}`,
    })
    await mkdir(join(root, '.torq'), { recursive: true })
    await writeFile(join(root, '.torq/admin-token'), `${ADMIN}\n`)
    await writeFile(join(root, 'AuthKey.p8'), P8)
    await writeFile(
      join(root, 'service.json'),
      JSON.stringify({ project_id: 'shop-1', client_email: 'push@shop-1.iam.gserviceaccount.com', private_key: 'x' }),
    )
  })
  afterAll(() => server.stop(true))

  async function run(argv: string[]) {
    const { ctx, lines } = makeContext(root, {})
    const errors: string[] = []
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
    try {
      const code = await runCli(argv, ctx, realCliDeps)
      return { code, out: lines.join('\n'), err: errors.join('\n') }
    } finally {
      spy.mockRestore()
    }
  }

  test('parses each subcommand', () => {
    expect(
      parseCommand([
        'notify',
        'credentials',
        'apns',
        '--key',
        'k.p8',
        '--key-id',
        'A',
        '--team-id',
        'T',
        '--bundle-id',
        'b',
      ]),
    ).toMatchObject({
      subcommand: 'credentials',
      positionals: ['apns'],
      values: { key: 'k.p8', 'key-id': 'A', 'team-id': 'T', 'bundle-id': 'b' },
    })
    expect(parseCommand(['notify', 'credentials', 'remove', 'fcm'])).toMatchObject({ positionals: ['remove', 'fcm'] })
    expect(parseCommand(['notify', 'keys', 'retire', 'abcd1234'])).toMatchObject({ subcommand: 'keys' })
    expect(parseCommand(['notify', 'installs', '--user', 'ana'])).toMatchObject({ values: { user: 'ana' } })
    expect(parseCommand(['notify', 'test', '--install', 'i-1'])).toMatchObject({ subcommand: 'test' })
    expect(() => parseCommand(['notify', 'credentials'])).toThrow(/Usage: torq notify credentials/)
    expect(() => parseCommand(['notify', 'nope'])).toThrow(/unknown subcommand "nope"/)
    expect(commandHelp('notify')).toContain('credentials')
    expect(commandHelp('notify', 'keys')).toContain('retire')
  })

  test('credentials apns sends the key to the app’s route with the token, and prints the fingerprint only', async () => {
    calls = []
    answer = () => Response.json({ fingerprint: '0123456789abcdef' })
    const result = await run([
      'notify',
      'credentials',
      'apns',
      '--key',
      'AuthKey.p8',
      '--key-id',
      'ABC123DEFG',
      '--team-id',
      'TEAM123456',
      '--bundle-id',
      'com.example.shop',
      '--environment',
      'sandbox',
    ])
    expect(result.code).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      method: 'PUT',
      url: '/v1/notify/apps/myapp/credentials/apns',
      authorization: `Bearer ${ADMIN}`,
      type: 'application/json',
    })
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({
      keyP8: P8,
      keyId: 'ABC123DEFG',
      teamId: 'TEAM123456',
      topic: 'com.example.shop',
      environment: 'sandbox',
    })
    expect(result.out).toBe('Stored the APNs key. Fingerprint 0123456789abcdef')
    expect(result.out).not.toContain('PRIVATE KEY')
  })

  test('credentials apns needs every option and a real file, before it sends anything', async () => {
    calls = []
    const missing = await run(['notify', 'credentials', 'apns', '--key', 'AuthKey.p8'])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain('missing --key-id')
    const nofile = await run([
      'notify',
      'credentials',
      'apns',
      '--key',
      'nowhere.p8',
      '--key-id',
      'A',
      '--team-id',
      'T',
      '--bundle-id',
      'b',
    ])
    expect(nofile.err).toContain('no file at nowhere.p8')
    const environment = await run([
      'notify',
      'credentials',
      'apns',
      '--key',
      'AuthKey.p8',
      '--key-id',
      'A',
      '--team-id',
      'T',
      '--bundle-id',
      'b',
      '--environment',
      'both',
    ])
    expect(environment.err).toContain('--environment must be')
    expect(calls).toHaveLength(0)
  })

  test('credentials fcm sends the service account object', async () => {
    calls = []
    answer = () => Response.json({ fingerprint: 'fedcba9876543210' })
    const result = await run(['notify', 'credentials', 'fcm', '--service-account', 'service.json'])
    expect(result.code).toBe(0)
    expect(calls[0]).toMatchObject({ method: 'PUT', url: '/v1/notify/apps/myapp/credentials/fcm' })
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({
      serviceAccount: { project_id: 'shop-1', client_email: 'push@shop-1.iam.gserviceaccount.com', private_key: 'x' },
    })
    expect(result.out).toBe('Stored the FCM service account. Fingerprint fedcba9876543210')
  })

  test('credentials list prints a table, or JSON, and credentials remove calls DELETE', async () => {
    calls = []
    const items = [
      {
        provider: 'apns',
        environment: 'all',
        meta: { keyId: 'ABC123DEFG', teamId: 'TEAM123456', topic: 'com.example.shop' },
        fingerprint: '0123456789abcdef',
        breaker: { state: 'closed', reason: null },
        unreadable: false,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      {
        provider: 'fcm',
        environment: 'all',
        meta: { projectId: 'shop-1', clientEmail: 'push@x' },
        fingerprint: 'fedcba9876543210',
        breaker: { state: 'open', reason: 'credential_unreadable' },
        unreadable: true,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ]
    answer = () => Response.json({ items })
    const table = await run(['notify', 'credentials', 'list'])
    expect(calls[0]).toMatchObject({ method: 'GET', url: '/v1/notify/apps/myapp/credentials' })
    expect(table.out).toContain('0123456789abcdef')
    expect(table.out).toContain('keyId=ABC123DEFG')
    expect(table.out).toContain('unreadable: upload it again')
    expect(JSON.parse((await run(['notify', 'credentials', 'list', '--json'])).out)).toEqual({ items })

    calls = []
    answer = () => new Response(null, { status: 204 })
    const removed = await run(['notify', 'credentials', 'remove', 'apns', '--app', 'other'])
    expect(removed.code).toBe(0)
    expect(calls[0]).toMatchObject({ method: 'DELETE', url: '/v1/notify/apps/other/credentials/apns' })
    expect((await run(['notify', 'credentials', 'remove', 'sms'])).err).toContain('expected apns or fcm')
  })

  test('keys create writes the private PEM with mode 0600, uploads the public half and prints the kid', async () => {
    calls = []
    answer = () => Response.json({ kid: 'cafe1234' })
    const result = await run(['notify', 'keys', 'create'])
    expect(result.code).toBe(0)
    const path = join(root, '.torq/notify/myapp-user-key.pem')
    const pem = await readFile(path, 'utf8')
    expect(pem).toContain('BEGIN PRIVATE KEY')
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/v1/notify/apps/myapp/keys' })
    const sent = JSON.parse(calls[0]?.body ?? '') as { publicKeyPem: string }
    expect(sent.publicKeyPem).toContain('BEGIN PUBLIC KEY')
    expect(calls[0]?.body).not.toContain('PRIVATE')
    expect(result.out).toContain('cafe1234')
    expect(result.out).toContain(path)
    expect(result.out).not.toContain(pem.split('\n')[1] as string)

    // A second create would overwrite a key that may be in use: it refuses and sends nothing.
    calls = []
    const again = await run(['notify', 'keys', 'create'])
    expect(again.code).toBe(1)
    expect(again.err).toContain('already exists')
    expect(calls).toHaveLength(0)
  })

  test('keys create leaves no file behind when the upload fails', async () => {
    const other = await makeApp({ name: 'Other' })
    await writeTorqConfig(other, {
      appId: 'other',
      channel: 'production',
      server: null,
      workerName: 'torq',
      console: `http://localhost:${server.port}`,
    })
    await mkdir(join(other, '.torq'), { recursive: true })
    await writeFile(join(other, '.torq/admin-token'), `${ADMIN}\n`)
    answer = () =>
      Response.json({ error: 'too_many_keys', message: 'an app can have 2 live user keys' }, { status: 409 })
    const { ctx } = makeContext(other, {})
    const spy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      expect(await runCli(['notify', 'keys', 'create'], ctx, realCliDeps)).toBe(1)
    } finally {
      spy.mockRestore()
    }
    expect(await Bun.file(join(other, '.torq/notify/other-user-key.pem')).exists()).toBe(false)
  })

  test('keys add sends a public PEM, and refuses a private one before sending', async () => {
    await writeFile(join(root, 'public.pem'), '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n')
    calls = []
    answer = () => Response.json({ kid: 'beef5678' })
    const added = await run(['notify', 'keys', 'add', 'public.pem'])
    expect(added.out).toBe('Added user key beef5678')
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({
      publicKeyPem: '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n',
    })
    calls = []
    const refused = await run(['notify', 'keys', 'add', 'AuthKey.p8'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('private key')
    expect(calls).toHaveLength(0)
  })

  test('keys list and keys retire call their routes', async () => {
    calls = []
    answer = () =>
      Response.json({ items: [{ kid: 'beef5678', createdAt: '2026-12-01T00:00:00.000Z', retiredAt: null }] })
    const listed = await run(['notify', 'keys', 'list'])
    expect(calls[0]).toMatchObject({ method: 'GET', url: '/v1/notify/apps/myapp/keys' })
    expect(listed.out).toContain('beef5678')
    calls = []
    answer = () => new Response(null, { status: 204 })
    const retired = await run(['notify', 'keys', 'retire', 'beef5678'])
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/v1/notify/apps/myapp/keys/beef5678/retire' })
    expect(retired.out).toContain('Retired user key beef5678')
  })

  test('installs lists the app’s installs, filtered by user or install, following the pages', async () => {
    calls = []
    const install = (installId: string) => ({
      installId,
      platform: 'ios',
      framework: 'nitro-ui',
      sdkVersion: '1',
      provider: 'apns',
      hasToken: true,
      tokenKind: 'token',
      apnsEnvironment: 'sandbox',
      userId: 'ana',
      permission: 'granted',
      locale: null,
      timezone: null,
      channel: 'production',
      binaryVersion: '2.4.0/45',
      updateId: null,
      createdAt: 'x',
      updatedAt: 'x',
      lastLaunchDay: '2026-12-17',
      tokenError: null,
    })
    answer = (url) =>
      url.searchParams.get('cursor') === null
        ? Response.json({ items: [install('i-1')], next: 'i-1' })
        : Response.json({ items: [install('i-2')], next: null })
    const result = await run(['notify', 'installs', '--user', 'ana'])
    expect(result.code).toBe(0)
    expect(calls.map((call) => call.url)).toEqual([
      '/v1/notify/apps/myapp/installs?user=ana',
      '/v1/notify/apps/myapp/installs?user=ana&cursor=i-1',
    ])
    expect(result.out).toContain('i-1')
    expect(result.out).toContain('i-2')
    expect(result.out).toContain('2026-12-17')
    expect((await run(['notify', 'installs', '--user', 'a', '--install', 'b'])).err).toContain('not both')
    answer = () => Response.json({ items: [], next: null })
    expect((await run(['notify', 'installs'])).out).toBe('No installs match.')
  })

  test('test queues a push, waits for its status and prints what became of it', async () => {
    calls = []
    let reads = 0
    answer = (url, method) => {
      if (method === 'POST') return Response.json({ messageId: 'M1' })
      reads++
      return Response.json({
        id: 'M1',
        status: reads < 2 ? 'queued' : 'sent',
        reason: null,
        title: 'Torq test',
        body: 'b',
        createdAt: 'x',
        deliveries: [
          {
            installId: 'i-1',
            provider: 'apns',
            status: reads < 2 ? 'queued' : 'sent',
            reason: null,
            attempts: 1,
            sentAt: null,
          },
        ],
      })
    }
    const result = await run(['notify', 'test', '--install', 'i-1', '--title', 'Hi'])
    expect(result.code).toBe(0)
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: '/v1/notify/apps/myapp/test',
      authorization: `Bearer ${ADMIN}`,
    })
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({ installId: 'i-1', title: 'Hi' })
    expect(calls.slice(1).map((call) => call.url)).toEqual(Array(2).fill('/v1/notify/apps/myapp/messages/M1'))
    expect(result.out).toContain('Message M1: sent')
    expect(result.out).toContain('apns i-1: sent')
    expect((await run(['notify', 'test'])).err).toContain('missing --install')
    answer = () => Response.json({ error: 'install', message: 'no such install' }, { status: 404 })
    const missing = await run(['notify', 'test', '--install', 'nope'])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain('no such install')
  })

  test('shows the server’s error code for a refusal', async () => {
    answer = () =>
      Response.json({ error: 'notifications_off', message: 'this server runs without notifications' }, { status: 503 })
    const result = await run(['notify', 'credentials', 'list'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('notifications_off')
  })
})
