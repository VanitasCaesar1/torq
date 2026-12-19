import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MIN_SILENT_NITRO_IOS } from 'torq-server/src/notifications/payload'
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

  let questions: string[] = []

  async function run(argv: string[], confirmation?: boolean) {
    const { ctx, lines } = makeContext(root, {}, undefined, undefined, confirmation, questions)
    const errors: string[] = []
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
    try {
      const code = await runCli(argv, ctx, realCliDeps)
      return { code, out: lines.join('\n'), err: errors.join('\n') }
    } finally {
      spy.mockRestore()
    }
  }

  describe('setup', () => {
    async function app(packageJson: object): Promise<string> {
      const dir = await makeApp({ name: 'MyApp' })
      await writeFile(join(dir, 'package.json'), JSON.stringify(packageJson))
      return dir
    }

    async function setup(dir: string) {
      const { ctx, lines } = makeContext(dir)
      const code = await runCli(['notify', 'setup'], ctx, realCliDeps)
      return { code, out: lines.join('\n') }
    }

    test('a NitroUI app gets the app delegate, the service, the channels and the Firebase plugin', async () => {
      const result = await setup(await app({ dependencies: { 'nitro-ui-torq': '*' } }))
      expect(result.code).toBe(0)
      expect(result.out).toContain('NitroUI app')
      expect(result.out).toContain('registerTorqNotifications()')
      expect(result.out).toContain('torqNotifications=true')
      expect(result.out).toContain('com.margelo.nitro.torq.TorqMessagingService')
      expect(result.out).toContain('dev.torq.notify.channels')
      // NitroUI's Gradle files are Kotlin scripts, and its activity initializer takes the tap: no MainActivity edit.
      expect(result.out).toContain('android/build.gradle.kts')
      expect(result.out).toContain('id("com.google.gms.google-services")')
      expect(result.out).not.toContain('MainActivity')
      expect(result.out).not.toContain('apply plugin')
    })

    test('says the edits need a new binary, and that NitroUI iOS gets no silent pushes yet', async () => {
      const nitro = await setup(await app({ dependencies: { 'nitro-ui-torq': '*' } }))
      expect(nitro.out).toContain('ship a new binary (a store build)')
      expect(nitro.out).toContain('`torq publish` does not carry them')
      expect(nitro.out).not.toContain('then run `torq publish` as usual')
      expect(nitro.out).toContain(`Do not turn on Background Modes > Remote notifications for a NitroUI app yet`)
      expect(nitro.out).toContain(`nitro-ui-torq below ${MIN_SILENT_NITRO_IOS}`)
      expect(nitro.out).not.toContain('To send silent pushes also turn on')
      const bare = await setup(await app({ dependencies: { 'react-native': '0.89.0' } }))
      expect(bare.out).toContain('ship a new binary (a store build)')
      expect(bare.out).toContain('`torq publish` does not carry them')
      expect(bare.out).not.toContain('nitro-ui-torq')
      expect(bare.out).toContain('To send silent pushes also turn on Background Modes')
    })

    test('a bare React Native app gets the loader calls and no service entry (its library manifest has it)', async () => {
      const result = await setup(await app({ dependencies: { 'react-native': '0.89.0' } }))
      expect(result.out).toContain('React Native app')
      expect(result.out).toContain('Torq.registerNotifications()')
      expect(result.out).not.toContain('TorqMessagingService')
      expect(result.out).toContain('torqNotifications=true')
    })

    test('an Expo app is pointed at the plugin option', async () => {
      const result = await setup(await app({ dependencies: { 'react-native': '0.89.0', expo: '59.0.0' } }))
      expect(result.out).toContain('"notifications": true')
      expect(result.out).toContain('googleServicesFile')
      expect(result.out).not.toContain('registerTorqNotifications')
    })

    test('needs no server and no token', async () => {
      const dir = await app({ dependencies: { 'nitro-ui-torq': '*' } })
      const { ctx } = makeContext(dir)
      ctx.fetch = (() => Promise.reject(new Error('no request expected'))) as unknown as typeof fetch
      expect(await runCli(['notify', 'setup'], ctx, realCliDeps)).toBe(0)
    })
  })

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
      // The run writes the message just after the test route answers: the first read finds none yet.
      if (reads === 1) return Response.json({ error: 'message', message: 'no such message' }, { status: 404 })
      return Response.json({
        id: 'M1',
        status: reads < 3 ? 'queued' : 'sent',
        reason: null,
        title: 'Torq test',
        body: 'b',
        createdAt: 'x',
        deliveries: [
          {
            installId: 'i-1',
            provider: 'apns',
            status: reads < 3 ? 'queued' : 'sent',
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
    expect(calls.slice(1).map((call) => call.url)).toEqual(Array(3).fill('/v1/notify/apps/myapp/messages/M1'))
    expect(result.out).toContain('Message M1: sent')
    expect(result.out).toContain('apns i-1: sent')
    expect((await run(['notify', 'test'])).err).toContain('missing --install')
    answer = () => Response.json({ error: 'install', message: 'no such install' }, { status: 404 })
    const missing = await run(['notify', 'test', '--install', 'nope'])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain('no such install')
  })

  const workflow = {
    key: 'order-shipped',
    app: 'myapp',
    sample: { data: { id: '7' } },
    steps: [{ type: 'push', title: 'Shipped', body: 'Order {{ data.id }} is on its way' }],
  }

  async function writeWorkflow(name: string, definition: unknown) {
    await mkdir(join(root, 'notifications'), { recursive: true })
    await writeFile(
      join(root, 'notifications', name),
      typeof definition === 'string' ? definition : JSON.stringify(definition),
    )
  }

  test('parses workflows and send', () => {
    expect(parseCommand(['notify', 'workflows', 'check', 'a.json', 'b.json'])).toMatchObject({
      subcommand: 'workflows',
      positionals: ['check', 'a.json', 'b.json'],
    })
    expect(parseCommand(['notify', 'workflows', 'deactivate', 'k'])).toMatchObject({ positionals: ['deactivate', 'k'] })
    expect(
      parseCommand(['notify', 'send', 'order-shipped', '--user', 'a', '--user', 'b', '--install', 'i', '--yes']),
    ).toMatchObject({ subcommand: 'send', values: { user: ['a', 'b'], install: ['i'], yes: true } })
    expect(() => parseCommand(['notify', 'send'])).toThrow(/Usage: torq notify send/)
    expect(commandHelp('notify', 'workflows')).toContain('check')
  })

  test('workflows check on a bad file exits non-zero and names the field, without calling the server', async () => {
    calls = []
    await writeWorkflow('bad.json', {
      ...workflow,
      steps: [
        { type: 'push', badge: 'lots' },
        { type: 'push', body: '{{ data.nope }}' },
      ],
    })
    const result = await run(['notify', 'workflows', 'check', 'notifications/bad.json'])
    expect(result.code).toBe(1)
    expect(result.out).toContain('notifications/bad.json: steps[0].badge')
    expect(result.err).toContain('problem(s)')
    expect(calls).toHaveLength(0)

    await writeWorkflow('bad.json', { ...workflow, steps: [{ type: 'push', body: '{{ data.nope }}' }] })
    const unknown = await run(['notify', 'workflows', 'check', 'notifications/bad.json'])
    expect(unknown.code).toBe(1)
    expect(unknown.out).toContain('steps[0].body')
    expect(unknown.out).toContain('undefined variable')

    await writeWorkflow('bad.json', '{ not json')
    const broken = await run(['notify', 'workflows', 'check', 'notifications/bad.json'])
    expect(broken.code).toBe(1)
    expect(broken.err).toContain('notifications/bad.json: not valid JSON')
    await rm(join(root, 'notifications', 'bad.json'))
  })

  test('workflows check prints the payload sizes and where the schema is', async () => {
    calls = []
    await writeWorkflow('order-shipped.json', workflow)
    const result = await run(['notify', 'workflows', 'check'])
    expect(result.code).toBe(0)
    expect(result.out).toContain('notifications/order-shipped.json: ok')
    expect(result.out).toMatch(/steps\[0\]: APNs \d+ bytes, FCM \d+ bytes/)
    expect(result.out).toContain('workflow.schema.json')
    expect(calls).toHaveLength(0)
  })

  test('workflows push checks first, then uploads each file; list, deactivate and activate call the routes', async () => {
    calls = []
    answer = (_url, method) => (method === 'PUT' ? Response.json({ version: 2, created: true }) : Response.json({}))
    const pushed = await run(['notify', 'workflows', 'push'])
    expect(pushed.code).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ method: 'PUT', url: '/v1/notify/apps/myapp/workflows/order-shipped' })
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({ definition: workflow })
    expect(pushed.out).toContain('order-shipped: version 2')

    // A file with a problem stops the push before anything is uploaded.
    await writeWorkflow('worse.json', { ...workflow, key: 'worse', steps: [] })
    calls = []
    const refused = await run(['notify', 'workflows', 'push'])
    expect(refused.code).toBe(1)
    expect(calls).toHaveLength(0)
    await rm(join(root, 'notifications', 'worse.json'))

    // A file for another app is refused locally.
    calls = []
    const other = await run(['notify', 'workflows', 'push', '--app', 'elsewhere'])
    expect(other.err).toContain('but this command runs for "elsewhere"')
    expect(calls).toHaveLength(0)

    answer = () => Response.json({ items: [{ key: 'order-shipped', version: 2, active: true, category: 'orders' }] })
    const listed = await run(['notify', 'workflows', 'list'])
    expect(listed.out).toMatch(/order-shipped\s+2\s+active\s+orders/)
    answer = () => new Response(null, { status: 204 })
    calls = []
    const off = await run(['notify', 'workflows', 'deactivate', 'order-shipped'])
    expect(off.code).toBe(0)
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/v1/notify/apps/myapp/workflows/order-shipped/deactivate' })
    expect(off.out).toContain('torq notify workflows activate order-shipped')
    calls = []
    const on = await run(['notify', 'workflows', 'activate', 'order-shipped'])
    expect(on.code).toBe(0)
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/v1/notify/apps/myapp/workflows/order-shipped/activate' })
  })

  test('workflows push shows the server’s problems with their fields', async () => {
    answer = () =>
      Response.json(
        {
          error: 'invalid_workflow',
          message: 'the workflow has 1 problem(s)',
          errors: [{ path: 'steps[0].body', message: 'bad template' }],
        },
        { status: 400 },
      )
    const result = await run(['notify', 'workflows', 'push'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('steps[0].body: bad template')
  })

  test('send to users runs the workflow and reports what was skipped', async () => {
    calls = []
    answer = () =>
      Response.json({ triggerId: 'T1', runs: 1, skipped: { unknownUser: 1, noInstall: 0 } }, { status: 202 })
    const result = await run([
      'notify',
      'send',
      'order-shipped',
      '--user',
      'ana',
      '--user',
      'ghost',
      '--data',
      '{"id":"7"}',
      '--idempotency-key',
      'k1',
    ])
    expect(result.code).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/v1/notify/apps/myapp/workflows/order-shipped/trigger' })
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({ recipients: ['ana', 'ghost'], data: { id: '7' } })
    expect(result.out).toContain('1 run(s)')
    expect(result.out).toContain('1 user(s) are not known')
    expect(questions).toHaveLength(0)
    const both = await run(['notify', 'send', 'order-shipped', '--user', 'a', '--platform', 'ios'])
    expect(both.err).toContain('but not both')
    const neither = await run(['notify', 'send', 'order-shipped'])
    expect(neither.err).toContain('name who gets it')
    expect((await run(['notify', 'send', 'order-shipped', '--user', 'a', '--data', '[1]'])).err).toContain(
      'must be a JSON object',
    )
  })

  test('send to an audience over 1,000 asks before sending, and sends the count it showed', async () => {
    questions = []
    calls = []
    answer = (url) => {
      if (url.pathname.endsWith('/audience/count')) return Response.json({ recipients: 4200, installs: 5000 })
      if (url.pathname.includes('/triggers/'))
        return Response.json({
          status: 'ready',
          counts: { recipients: 4200, installs: 5000, unknownUsers: 0, noInstalls: 0 },
        })
      return Response.json({ triggerId: 'T2' }, { status: 202 })
    }
    const declined = await run(['notify', 'send', 'order-shipped', '--platform', 'ios', '--binary', '>=1.4.0'], false)
    expect(declined.code).toBe(1)
    expect(declined.out).toContain('This reaches 4200 recipient(s) on 5000 install(s).')
    expect(declined.err).toContain('cancelled: nothing was sent')
    expect(questions).toEqual(['Send to 4200 recipients?'])
    expect(calls.map((call) => call.url)).toEqual(['/v1/notify/apps/myapp/audience/count'])
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({ audience: { platform: 'ios', binary: '>=1.4.0' } })

    questions = []
    calls = []
    const accepted = await run(['notify', 'send', 'order-shipped', '--platform', 'ios'], true)
    expect(accepted.code).toBe(0)
    expect(questions).toHaveLength(1)
    const trigger = calls.find((call) => call.url.endsWith('/trigger'))
    expect(JSON.parse(trigger?.body ?? '')).toEqual({ data: {}, audience: { platform: 'ios' }, confirm: 4200 })
    expect(accepted.out).toContain('4200 recipient(s), trigger T2')

    // --yes asks nothing, and with no way to ask the command says so.
    questions = []
    calls = []
    expect((await run(['notify', 'send', 'order-shipped', '--platform', 'ios', '--yes'])).code).toBe(0)
    expect(questions).toHaveLength(0)
    expect(calls.some((call) => call.url.endsWith('/trigger'))).toBe(true)
  })

  test('send to an audience of 1,000 or fewer asks nothing, and a refused send exits non-zero', async () => {
    questions = []
    calls = []
    answer = (url) => {
      if (url.pathname.endsWith('/audience/count')) return Response.json({ recipients: 1000, installs: 1000 })
      if (url.pathname.includes('/triggers/'))
        return Response.json({ status: 'refused', counts: null, reason: 'audience_grew' })
      return Response.json({ triggerId: 'T3' }, { status: 202 })
    }
    const result = await run(['notify', 'send', 'order-shipped', '--channel', 'beta'])
    expect(questions).toHaveLength(0)
    expect(result.code).toBe(1)
    expect(result.err).toContain('audience_grew')
    answer = (url) =>
      url.pathname.endsWith('/audience/count') ? Response.json({ recipients: 0, installs: 0 }) : Response.json({})
    calls = []
    const none = await run(['notify', 'send', 'order-shipped', '--channel', 'beta'])
    expect(none.err).toContain('no install matches')
    expect(calls).toHaveLength(1)
  })

  test('parses cancel and schedules', () => {
    expect(
      parseCommand(['notify', 'cancel', 'comment-added', '--cancellation-key', 'k', '--to', 'a,b', '--install', 'i']),
    ).toMatchObject({
      subcommand: 'cancel',
      positionals: ['comment-added'],
      values: { 'cancellation-key': 'k', to: 'a,b', install: ['i'] },
    })
    expect(() => parseCommand(['notify', 'cancel'])).toThrow(/Usage: torq notify cancel/)
    expect(parseCommand(['notify', 'schedules', 'create', 'morning', '--to', 'a', '--at', 'x'])).toMatchObject({
      subcommand: 'schedules',
      positionals: ['create', 'morning'],
    })
    expect(parseCommand(['notify', 'schedules', 'delete', 'S1'])).toMatchObject({ positionals: ['delete', 'S1'] })
    expect(commandHelp('notify', 'schedules')).toContain('--daily')
  })

  test('cancel sends the key and the recipients, and prints how many runs were cancelled', async () => {
    calls = []
    answer = () => Response.json({ cancelled: 3 })
    const result = await run([
      'notify',
      'cancel',
      'comment-added',
      '--cancellation-key',
      'order-9',
      '--to',
      'ana,bo',
      '--install',
      'i1',
    ])
    expect(result.code).toBe(0)
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/v1/notify/apps/myapp/workflows/comment-added/cancel' })
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({
      cancellationKey: 'order-9',
      recipients: ['ana', 'bo', { install: 'i1' }],
    })
    expect(result.out).toContain('Cancelled 3 run(s)')
    // With no recipients named every run with the key is cancelled, and the key is required.
    calls = []
    await run(['notify', 'cancel', 'comment-added', '--cancellation-key', 'order-9', '--json'])
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({ cancellationKey: 'order-9' })
    expect((await run(['notify', 'cancel', 'comment-added'])).err).toContain('--cancellation-key')
    answer = () => Response.json({ error: 'workflow', message: 'no such workflow' }, { status: 404 })
    const missing = await run(['notify', 'cancel', 'nope', '--cancellation-key', 'k'])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain('workflow')
  })

  test('schedules create builds the repeats from --daily and --weekly', async () => {
    calls = []
    answer = () => Response.json({ id: 'S1', nextAt: '2027-03-01T09:00:00.000Z' })
    const result = await run([
      'notify',
      'schedules',
      'create',
      'morning',
      '--to',
      'ana,bo',
      '--at',
      '2027-03-01T00:00:00Z',
      '--daily',
      '09:05',
      '--weekly',
      'mon,Wed@08:30',
      '--until',
      '2027-06-01T00:00:00Z',
      '--data',
      '{"a":1}',
    ])
    expect(result.code).toBe(0)
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/v1/notify/apps/myapp/schedules' })
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({
      workflow: 'morning',
      recipients: ['ana', 'bo'],
      data: { a: 1 },
      scheduledAt: '2027-03-01T00:00:00Z',
      repeats: [
        { frequency: 'daily', hours: 9, minutes: 5 },
        { frequency: 'weekly', days: ['mon', 'wed'], hours: 8, minutes: 30 },
      ],
      endingAt: '2027-06-01T00:00:00Z',
    })
    expect(result.out).toContain('Created schedule S1')
    expect(result.out).toContain('2027-03-01T09:00:00.000Z')
    // Without --daily or --weekly there are no repeats.
    calls = []
    await run(['notify', 'schedules', 'create', 'morning', '--to', 'ana', '--at', '2027-03-01T00:00:00Z'])
    expect(JSON.parse(calls[0]?.body ?? '')).not.toHaveProperty('repeats')
  })

  test('schedules create refuses bad times and missing options before calling the server', async () => {
    calls = []
    const base = ['notify', 'schedules', 'create', 'morning', '--to', 'ana', '--at', '2027-03-01T00:00:00Z']
    expect((await run([...base, '--daily', '9am'])).err).toContain('--daily needs a time such as 09:00')
    expect((await run([...base, '--weekly', 'mon'])).err).toContain('--weekly needs days and a time')
    expect((await run([...base, '--weekly', 'funday@09:00'])).err).toContain('--weekly days must be from')
    expect((await run(['notify', 'schedules', 'create', 'morning', '--at', 'x'])).err).toContain('name who gets it')
    expect((await run(['notify', 'schedules', 'create', 'morning', '--to', 'ana'])).err).toContain('--at')
    expect((await run(['notify', 'schedules', 'create', '--to', 'ana', '--at', 'x'])).err).toContain('workflow')
    expect((await run(['notify', 'schedules', 'frob'])).err).toContain('expected create, list or delete')
    expect(calls).toHaveLength(0)
  })

  test('schedules list shows a table and delete removes by id', async () => {
    calls = []
    answer = (_url, method) =>
      method === 'DELETE'
        ? new Response(null, { status: 204 })
        : Response.json({
            items: [
              {
                id: 'S1',
                workflow: 'morning',
                recipients: ['a', 'b'],
                scheduledAt: '2027-03-01T00:00:00.000Z',
                repeats: [{ frequency: 'weekly', days: ['mon', 'tue'] }],
                endingAt: null,
                nextAt: '2027-03-08T09:00:00.000Z',
                lastAt: '2027-03-01T09:00:00.000Z',
              },
            ],
          })
    const listed = await run(['notify', 'schedules', 'list'])
    expect(listed.code).toBe(0)
    expect(calls[0]).toMatchObject({ method: 'GET', url: '/v1/notify/apps/myapp/schedules' })
    expect(listed.out).toContain('S1')
    expect(listed.out).toContain('weekly mon,tue')
    expect(listed.out).toContain('2027-03-08T09:00:00.000Z')
    calls = []
    const removed = await run(['notify', 'schedules', 'delete', 'S1'])
    expect(removed.code).toBe(0)
    expect(calls[0]).toMatchObject({ method: 'DELETE', url: '/v1/notify/apps/myapp/schedules/S1' })
    expect((await run(['notify', 'schedules', 'delete'])).err).toContain('missing the schedule id')
  })

  test('parses log, erase and webhooks', () => {
    expect(
      parseCommand(['notify', 'log', '--user', 'ana', '--workflow', 'w', '--status', 'sent', '--limit', '5']),
    ).toMatchObject({ subcommand: 'log', values: { user: 'ana', workflow: 'w', status: 'sent', limit: '5' } })
    expect(parseCommand(['notify', 'erase', '--install', 'i1', '--yes'])).toMatchObject({
      subcommand: 'erase',
      values: { install: 'i1', yes: true },
    })
    expect(
      parseCommand(['notify', 'webhooks', 'add', 'https://x.example.com/h', '--events', 'message.sent']),
    ).toMatchObject({
      subcommand: 'webhooks',
      positionals: ['add', 'https://x.example.com/h'],
      values: { events: 'message.sent' },
    })
    expect(parseCommand(['notify', 'webhooks', 'remove', 'W1'])).toMatchObject({ positionals: ['remove', 'W1'] })
    expect(() => parseCommand(['notify', 'webhooks'])).toThrow(/Usage: torq notify webhooks/)
    expect(commandHelp('notify', 'webhooks')).toContain('message.bounced')
    expect(commandHelp('notify', 'log')).toContain('--status')
  })

  const message = (n: number, extra: Record<string, unknown> = {}) => ({
    id: `M${n}`,
    runId: 'R1',
    workflow: 'order-shipped',
    channel: 'push',
    recipient: 'u:ana',
    status: 'sent',
    reason: null,
    title: `Hi ${n}`,
    createdAt: `2027-03-01T10:00:0${n}.000Z`,
    openedAt: null,
    ...extra,
  })

  test('log asks for the recipient, workflow and status, and prints a table', async () => {
    calls = []
    answer = () =>
      Response.json({ items: [message(2, { status: 'skipped', reason: 'preference' }), message(1)], next: null })
    const result = await run(['notify', 'log', '--user', 'ana', '--workflow', 'order-shipped', '--status', 'sent'])
    expect(result.code).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ method: 'GET' })
    const url = new URL(`http://x${calls[0]?.url}`)
    expect(url.pathname).toBe('/v1/notify/apps/myapp/messages')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      recipient: 'u:ana',
      workflow: 'order-shipped',
      status: 'sent',
    })
    expect(result.out).toContain('M2')
    expect(result.out).toContain('preference')
    expect(result.out).toContain('order-shipped')
    expect(result.out).toContain('OPENED')

    calls = []
    await run(['notify', 'log', '--install', 'i1'])
    expect(new URL(`http://x${calls[0]?.url}`).searchParams.get('recipient')).toBe('i:i1')
    answer = () => Response.json({ items: [], next: null })
    expect((await run(['notify', 'log'])).out).toContain('No messages match.')
  })

  test('log shows when a message was opened, and nothing for one not opened', async () => {
    answer = () =>
      Response.json({ items: [message(2, { openedAt: '2027-03-01T10:05:00.000Z' }), message(1)], next: null })
    const lines = (await run(['notify', 'log'])).out.split('\n')
    const header = lines.find((line) => line.startsWith('TIME')) as string
    const column = header.indexOf('OPENED')
    expect(column).toBeGreaterThan(header.indexOf('STATUS'))
    expect(lines.find((line) => line.includes('M2'))?.slice(column)).toStartWith('2027-03-01T10:05:00.000Z')
    expect(lines.find((line) => line.includes('M1'))?.slice(column)).not.toContain('2027')
  })

  test('log follows the cursor up to --limit and trims to it', async () => {
    calls = []
    answer = (url) =>
      url.searchParams.get('cursor') === null
        ? Response.json({ items: [message(3), message(2)], next: 'C1' })
        : Response.json({ items: [message(1)], next: 'C2' })
    const result = await run(['notify', 'log', '--limit', '3', '--json'])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.out).items.map((item: { id: string }) => item.id)).toEqual(['M3', 'M2', 'M1'])
    expect(calls).toHaveLength(2)
    expect(new URL(`http://x${calls[1]?.url}`).searchParams.get('cursor')).toBe('C1')
    calls = []
    answer = () => Response.json({ items: [message(3), message(2)], next: 'C1' })
    expect(JSON.parse((await run(['notify', 'log', '--limit', '1', '--json'])).out).items).toHaveLength(1)
    expect(calls).toHaveLength(1)
    expect((await run(['notify', 'log', '--limit', '0'])).err).toContain('--limit must be 1 to 1000')
    expect((await run(['notify', 'log', '--limit', 'many'])).err).toContain('--limit must be 1 to 1000')
    expect((await run(['notify', 'log', '--user', 'a', '--install', 'b'])).err).toContain('not both')
  })

  test('erase asks first, and --yes answers for a script', async () => {
    calls = []
    questions = []
    answer = () => new Response(null, { status: 204 })
    const asked = await run(['notify', 'erase', '--user', 'ana'], true)
    expect(asked.code).toBe(0)
    expect(questions[0]).toContain('user ana')
    expect(calls[0]).toMatchObject({ method: 'DELETE', url: '/v1/notify/apps/myapp/users/ana' })
    expect(asked.out).toContain('Erased user ana.')

    calls = []
    questions = []
    const forced = await run(['notify', 'erase', '--install', 'i/1', '--yes'])
    expect(forced.code).toBe(0)
    expect(questions).toEqual([])
    expect(calls[0]).toMatchObject({ method: 'DELETE', url: '/v1/notify/apps/myapp/installs/i%2F1' })

    calls = []
    const declined = await run(['notify', 'erase', '--user', 'ana'], false)
    expect(declined.code).toBe(1)
    expect(declined.err).toContain('cancelled: nothing was erased')
    expect(calls).toEqual([])
    expect((await run(['notify', 'erase'])).err).toContain('name one of --user or --install')
    expect((await run(['notify', 'erase', '--user', 'a', '--install', 'b', '--yes'])).err).toContain('name one of')
    expect(calls).toEqual([])
  })

  test('webhooks add prints the secret once, and list, remove and test use the routes', async () => {
    calls = []
    answer = () => Response.json({ id: 'W1', secret: 'whsec_abc' })
    const added = await run([
      'notify',
      'webhooks',
      'add',
      'https://hooks.example.com/torq',
      '--events',
      'message.sent, message.bounced',
    ])
    expect(added.code).toBe(0)
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/v1/notify/apps/myapp/webhooks' })
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({
      url: 'https://hooks.example.com/torq',
      events: ['message.sent', 'message.bounced'],
    })
    expect(added.out).toContain('Added webhook W1')
    expect(added.out).toContain('Secret: whsec_abc')
    expect(added.out).toContain('never shows it again')
    expect((await run(['notify', 'webhooks', 'add', 'https://x.example.com/'])).err).toContain('--events')
    expect((await run(['notify', 'webhooks', 'add', '--events', 'message.sent'])).err).toContain('missing the URL')

    calls = []
    answer = () =>
      Response.json({
        items: [
          {
            id: 'W1',
            url: 'https://hooks.example.com/…',
            events: ['message.sent'],
            enabled: true,
            lastError: 'answered 500',
            lastErrorAt: '2027-03-01T10:00:00.000Z',
            createdAt: '2027-03-01T09:00:00.000Z',
          },
        ],
      })
    const listed = await run(['notify', 'webhooks', 'list'])
    expect(calls[0]).toMatchObject({ method: 'GET', url: '/v1/notify/apps/myapp/webhooks' })
    expect(listed.out).toContain('https://hooks.example.com/…')
    expect(listed.out).toContain('answered 500')
    expect(listed.out).not.toContain('whsec_')

    calls = []
    answer = () => new Response(null, { status: 204 })
    expect((await run(['notify', 'webhooks', 'remove', 'W1'])).code).toBe(0)
    expect(calls[0]).toMatchObject({ method: 'DELETE', url: '/v1/notify/apps/myapp/webhooks/W1' })
    expect((await run(['notify', 'webhooks', 'remove'])).err).toContain('missing the webhook id')

    calls = []
    answer = () => Response.json({ status: 200 })
    const tested = await run(['notify', 'webhooks', 'test', 'W1'])
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/v1/notify/apps/myapp/webhooks/W1/test' })
    expect(tested.out).toContain('answered 200')
    answer = () => Response.json({ status: 503 })
    expect((await run(['notify', 'webhooks', 'test', 'W1'])).out).toContain('should answer 2xx')
    answer = () => Response.json({ status: 0 })
    expect((await run(['notify', 'webhooks', 'test', 'W1'])).out).toContain('did not answer')
    answer = () => Response.json({ error: 'webhook', message: 'no such webhook' }, { status: 404 })
    const missing = await run(['notify', 'webhooks', 'test', 'nope'])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain('webhook')
    answer = () =>
      Response.json(
        { error: 'invalid_request', message: 'url must be an https: link to a public host' },
        { status: 400 },
      )
    expect((await run(['notify', 'webhooks', 'add', 'http://x', '--events', 'message.sent'])).err).toContain(
      'invalid_request',
    )
  })

  test('shows the server’s error code for a refusal', async () => {
    answer = () =>
      Response.json({ error: 'notifications_off', message: 'this server runs without notifications' }, { status: 503 })
    const result = await run(['notify', 'credentials', 'list'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('notifications_off')
  })
})
