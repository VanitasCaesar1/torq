import { expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { chmod, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseCommand } from '../src/args'
import { realCliDeps, runCli } from '../src/cli'
import { readTorqConfig, writeTorqConfig } from '../src/config'
import {
  androidManifestBlock,
  deployOptions,
  infoPlistBlock,
  runDeploy,
  type DeployDeps,
  type RunResult,
  type WranglerRunner,
} from '../src/commands/deploy'
import { runInit } from '../src/commands/init'
import { makeServerKey, readServerKeyPub, serverKeyPubOfSecret, writeServerKeyPub } from '../src/keys'
import { cloudFetch, newCloud, type Cloud } from './cloud'
import { makeApp, makeContext } from './helpers'

type Health = (url: string) => Response | Promise<Response>

// The fake deployment of the current test: its device Worker's secrets answer health and the statement routes.
let cloud: Cloud = newCloud()

/** An app with `torq init` run, a fake bundled server (schema 2 unless told otherwise) and a fake /v1/health. */
async function setup(options: { migrations?: string[]; health?: Health } = {}) {
  const root = await makeApp({ name: 'MyApp' })
  const base = makeContext(root)
  const fetched: string[] = []
  cloud = newCloud()
  const answer = cloudFetch(cloud, { health: options.health })
  const ctx = {
    ...base.ctx,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      fetched.push(String(input))
      return answer(input, init)
    }) as typeof fetch,
  }
  await runInit(ctx, { noInstall: true })
  const assets = join(root, 'fake-server')
  await mkdir(join(assets, 'migrations'), { recursive: true })
  await mkdir(join(assets, 'assets'), { recursive: true })
  await Bun.write(join(assets, 'worker.js'), '// worker')
  await Bun.write(join(assets, 'console.js'), '// console')
  await Bun.write(join(assets, 'assets/index.html'), '<p>console</p>')
  for (const name of options.migrations ?? ['0001_init.sql', '0002_next.sql']) {
    await Bun.write(join(assets, 'migrations', name), `-- ${name}`)
  }
  const server: DeployDeps['server'] = {
    workerFile: join(assets, 'worker.js'),
    consoleFile: join(assets, 'console.js'),
    assetsDir: join(assets, 'assets'),
    migrationsDir: join(assets, 'migrations'),
    bunFile: join(assets, 'bun.js'),
  }
  return { root, ctx, lines: base.lines, server, fetched }
}

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })
const healthOf =
  (body: unknown): Health =>
  () =>
    Response.json(body)

interface Call {
  args: string[]
  stdin?: string
  cwd: string
}

/** A fake wrangler that remembers its database and each Worker's secrets across calls, like an account does. */
function fakeWrangler(
  calls: Call[] = [],
  options: {
    domain?: boolean
    /** Secrets each Worker has before the deploy. */
    secrets?: { device?: string[]; console?: string[] }
    /** What `secret list` answers for a Worker: its names (the default), a Worker that does not exist, or an error. */
    list?: { device?: 'missing' | 'broken'; console?: 'missing' | 'broken' }
    /** Fail every `secret put TORQ_ADMIN_TOKEN` on this Worker. */
    failAdminPut?: 'device' | 'console'
  } = {},
): WranglerRunner {
  let databases: { name: string; uuid: string }[] = []
  const secrets = {
    device: {
      add: (name: string, value = '') => void cloud.device.set(name, value),
      has: (name: string) => cloud.device.has(name),
      names: () => [...cloud.device.keys()],
    },
    console: new Set<string>(options.secrets?.console),
  }
  for (const name of options.secrets?.device ?? []) secrets.device.add(name)
  return async (args, { cwd, stdin }) => {
    calls.push({ args, stdin, cwd })
    const isConsole = cwd.endsWith('.torq/console')
    const key = args.slice(0, 3).join(' ')
    if (key.startsWith('d1 list')) return ok(JSON.stringify(databases))
    if (key.startsWith('d1 create')) {
      databases = [{ name: 'torq', uuid: 'uuid-1' }]
      return ok()
    }
    if (key.startsWith('r2 bucket list')) return ok('name:           other\nname:           torq-bundles\n')
    if (args[0] === 'deploy') {
      if (options.domain) return ok('Deployed\n  torq.example.com (custom domain)\n')
      return ok(`Deployed\n  https://${isConsole ? 'torq-console' : 'torq'}.someone.workers.dev\n`)
    }
    if (args[0] === 'secret' && args[1] === 'list') {
      const listed = options.list?.[isConsole ? 'console' : 'device']
      if (listed === 'missing') {
        return { code: 1, stdout: '', stderr: 'This Worker does not exist on your account. [code: 10007]' }
      }
      if (listed === 'broken') return { code: 1, stdout: '', stderr: 'API error 9109' }
      const listedNames = isConsole ? [...secrets.console] : secrets.device.names()
      return ok(JSON.stringify(listedNames.map((name) => ({ name, type: 'secret_text' }))))
    }
    if (args[0] === 'secret' && args[1] === 'put' && args[2]) {
      if (args[2] === 'TORQ_ADMIN_TOKEN' && options.failAdminPut === (isConsole ? 'console' : 'device')) {
        return { code: 1, stdout: '', stderr: 'put failed' }
      }
      if (isConsole) secrets.console.add(args[2])
      else secrets.device.add(args[2], (stdin ?? '').trim())
    }
    if (args[0] === 'secret' && args[1] === 'delete' && args[2] && !isConsole) cloud.device.delete(args[2])
    return ok()
  }
}

const rel = (root: string, cwd: string) => cwd.replace(`${root}/`, '')

test('deploy creates resources, deploys both Workers in order and prints both blocks', async () => {
  const { root, ctx, lines, server } = await setup()
  const calls: Call[] = []
  await runDeploy(ctx, { run: fakeWrangler(calls), server })

  expect(calls.map((c) => `${rel(root, c.cwd)}: ${c.args.join(' ')}`)).toEqual([
    '.torq/server: whoami',
    '.torq/server: d1 list --json',
    '.torq/server: d1 create torq',
    '.torq/server: d1 list --json',
    '.torq/server: r2 bucket list',
    '.torq/server: d1 migrations apply DB --remote',
    '.torq/server: deploy',
    '.torq/console: deploy',
    '.torq/console: secret list --format json',
    '.torq/server: secret list --format json',
    '.torq/server: secret put TORQ_ADMIN_TOKEN',
    '.torq/console: secret put TORQ_ADMIN_TOKEN',
    '.torq/console: secret put TORQ_AUTH_SECRET',
    '.torq/server: secret list --format json',
    '.torq/server: secret put TORQ_SERVER_KEY_A',
    '.torq/server: secret put TORQ_SERVER_KEY_CURRENT',
  ])
  const token = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  expect(token).toMatch(/^[0-9a-f]{64}$/)
  expect(statSync(join(root, '.torq/admin-token')).mode & 0o777).toBe(0o600)
  const puts = calls.filter((c) => c.args[0] === 'secret' && c.args[1] === 'put')
  expect(puts.slice(0, 2).map((c) => c.stdin)).toEqual([token, token])

  const device = JSON.parse(await Bun.file(join(root, '.torq/server/wrangler.jsonc')).text())
  expect(device).toEqual({
    name: 'torq',
    main: 'worker.js',
    compatibility_date: '2026-11-01',
    d1_databases: [{ binding: 'DB', database_name: 'torq', database_id: 'uuid-1', migrations_dir: 'migrations' }],
    r2_buckets: [{ binding: 'BUNDLES', bucket_name: 'torq-bundles' }],
    ratelimits: [
      { name: 'FEEDBACK_INSTALL_LIMIT', namespace_id: '1002', simple: { limit: 5, period: 60 } },
      { name: 'FEEDBACK_IP_LIMIT', namespace_id: '1003', simple: { limit: 10, period: 60 } },
      { name: 'REPLIES_LIMIT', namespace_id: '1004', simple: { limit: 30, period: 60 } },
      { name: 'ERRORS_IP_LIMIT', namespace_id: '1005', simple: { limit: 20, period: 60 } },
    ],
  })
  const consoleConfig = JSON.parse(await Bun.file(join(root, '.torq/console/wrangler.jsonc')).text())
  expect(consoleConfig).toMatchObject({
    name: 'torq-console',
    main: 'console.js',
    compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_id: 'uuid-1' }],
    r2_buckets: [{ binding: 'BUNDLES', bucket_name: 'torq-bundles' }],
    services: [{ binding: 'DEVICE', service: 'torq' }],
    ratelimits: [{ name: 'AUTH_LIMIT', namespace_id: '1001', simple: { limit: 30, period: 60 } }],
    assets: {
      directory: 'assets',
      binding: 'ASSETS',
      not_found_handling: 'single-page-application',
      run_worker_first: ['/v1/*'],
    },
  })
  expect(await Bun.file(join(root, '.torq/server/worker.js')).text()).toBe('// worker')
  expect(await Bun.file(join(root, '.torq/server/migrations/0001_init.sql')).exists()).toBe(true)
  expect(await Bun.file(join(root, '.torq/server/migrations/0002_next.sql')).exists()).toBe(true)
  expect(await Bun.file(join(root, '.torq/console/console.js')).text()).toBe('// console')
  expect(await Bun.file(join(root, '.torq/console/assets/index.html')).text()).toBe('<p>console</p>')
  const written = await Bun.file(join(root, 'torq.json')).json()
  expect(written.server).toBe('https://torq.someone.workers.dev')
  expect(written.console).toBe('https://torq-console.someone.workers.dev')

  const text = lines.join('\n')
  expect(text).toContain('Console: https://torq-console.someone.workers.dev')
  const publicKey = (await Bun.file(join(root, '.torq/public-key.txt')).text()).trim()
  expect(text).toContain('<key>Torq</key>')
  const backupKey = (await Bun.file(join(root, '.torq/backup-public-key.txt')).text()).trim()
  expect(backupKey).not.toBe(publicKey)
  expect(text).toContain(`<string>${publicKey}</string>`)
  expect(text).toContain(`<string>${backupKey}</string>`)
  expect(text).toContain('android:name="dev.torq.SERVER" android:value="https://torq.someone.workers.dev"')
  expect(text).toContain(`android:name="dev.torq.PUBLIC_KEYS" android:value="${publicKey},${backupKey}"`)
  expect(text).not.toContain('no backup public key')
})

test('deploy points at `torq console claim` without asking the server, so a failing network cannot fail the deploy', async () => {
  const { ctx, lines, server, fetched } = await setup()
  await runDeploy(ctx, { run: fakeWrangler(), server })
  const text = lines.join('\n')
  expect(text).toContain('If no one owns the console yet, run `torq console claim` to set the owner.')
  // The line comes right after the console address, before the config blocks.
  expect(text.indexOf('Console: ')).toBeLessThan(text.indexOf('torq console claim'))
  expect(text.indexOf('torq console claim')).toBeLessThan(text.indexOf('Add this to Info.plist'))
  // A first deploy asks the server only about its key: health, then the app's statement. Nothing for the hint.
  expect(fetched).toEqual([
    'https://torq.someone.workers.dev/v1/health',
    'https://torq.someone.workers.dev/v1/health',
    'https://torq.someone.workers.dev/v1/admin/server-statements',
    'https://torq.someone.workers.dev/v1/admin/server-statements/myapp',
  ])
})

test('deploy lists every public key in both blocks, with no warning for a third', async () => {
  const { root, ctx, lines, server } = await setup({ health: healthOf({ ok: true, version: 'x', schema: 2 }) })
  const third = 'third01:MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEextra'
  const backupPath = join(root, '.torq/backup-public-key.txt')
  await Bun.write(backupPath, `${(await Bun.file(backupPath).text()).trim()}\n${third}\n`)
  const keys = [
    (await Bun.file(join(root, '.torq/public-key.txt')).text()).trim(),
    ...(await Bun.file(backupPath).text()).trim().split('\n'),
  ]
  expect(keys).toHaveLength(3)
  // `torq init` printed its own warnings above; only the deploy output counts here.
  lines.length = 0
  await runDeploy(ctx, { run: fakeWrangler(), server })
  const text = lines.join('\n')
  expect(text).not.toContain('Warning')
  expect(text).not.toContain('at most two')
  expect(text).toContain(`Public keys in both blocks: ${keys.map((key) => key.split(':')[0]).join(', ')}`)
  for (const key of keys) expect(text).toContain(`<string>${key}</string>`)
  expect(text).toContain(`android:value="${keys.join(',')}"`)
})

test('deploy creates TORQ_AUTH_SECRET once and never prints or stores it or the admin token', async () => {
  const { root, ctx, lines, server } = await setup({ health: healthOf({ ok: true, version: 'x', schema: 2 }) })
  const calls: Call[] = []
  const run = fakeWrangler(calls)
  await runDeploy(ctx, { run, server })
  const authPuts = () => calls.filter((c) => c.args.join(' ') === 'secret put TORQ_AUTH_SECRET')
  expect(authPuts()).toHaveLength(1)
  const authSecret = authPuts()[0]?.stdin ?? ''
  expect(authSecret).toMatch(/^[A-Za-z0-9_-]{43}$/)

  // The second deploy finds the secret in `secret list` and leaves it alone, so sessions survive a redeploy.
  await runDeploy(ctx, { run, server })
  expect(authPuts()).toHaveLength(1)

  const token = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  const output = lines.join('\n')
  for (const secret of [authSecret, token]) {
    expect(output).not.toContain(secret)
    expect(calls.some((c) => c.args.some((arg) => arg.includes(secret)))).toBe(false)
    expect(JSON.stringify(await Bun.file(join(root, 'torq.json')).json())).not.toContain(secret)
    for (const dir of ['.torq/server', '.torq/console']) {
      for (const file of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
        if (file.isFile()) expect(readFileSync(join(file.parentPath, file.name), 'utf8')).not.toContain(secret)
      }
    }
  }
})

test('deploy reuses existing resources and the existing admin token, and keeps console in torq.json', async () => {
  const { root, ctx, server } = await setup({ health: healthOf({ ok: true, version: 'x', schema: 2 }) })
  await Bun.write(join(root, '.torq/admin-token'), 'kept\n')
  // One fake account for both runs, so the second finds the database, bucket and secrets from the first.
  const calls: Call[] = []
  const run = fakeWrangler(calls)
  await runDeploy(ctx, { run, server })
  const afterFirst = await Bun.file(join(root, 'torq.json')).json()

  calls.length = 0
  await runDeploy(ctx, { run, server })
  const keys = calls.map((c) => c.args.join(' '))
  expect(keys.some((c) => c.startsWith('d1 create') || c.startsWith('r2 bucket create'))).toBe(false)
  expect(keys).not.toContain('secret put TORQ_AUTH_SECRET')
  expect((await Bun.file(join(root, '.torq/admin-token')).text()).trim()).toBe('kept')
  // Each deploy certifies the app again, so only `minStatementSeq` moves.
  const afterSecond = await Bun.file(join(root, 'torq.json')).json()
  expect(afterSecond.minStatementSeq).toBeGreaterThan(afterFirst.minStatementSeq)
  expect({ ...afterSecond, minStatementSeq: 0 }).toEqual({ ...afterFirst, minStatementSeq: 0 })
  expect(afterFirst.console).toBe('https://torq-console.someone.workers.dev')
})

const COPY_THE_TOKEN =
  'Copy .torq/admin-token from the repo that deployed this server, or run with --rotate-admin-token'
const adminPuts = (calls: Call[]) => calls.filter((c) => c.args.join(' ') === 'secret put TORQ_ADMIN_TOKEN')
const listed = (calls: Call[]) =>
  calls
    .filter((c) => c.args[0] === 'secret' && c.args[1] === 'list')
    .map((c) => (c.cwd.endsWith('.torq/console') ? 'console' : 'device'))
const tokenFileExists = (root: string) => Bun.file(join(root, '.torq/admin-token')).exists()

test('a first deploy creates the admin token and sets it on both Workers', async () => {
  const { root, ctx, lines, server } = await setup()
  const calls: Call[] = []
  await runDeploy(ctx, { run: fakeWrangler(calls), server })
  const token = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  expect(token).toMatch(/^[0-9a-f]{64}$/)
  expect(adminPuts(calls).map((c) => [rel(root, c.cwd), c.stdin])).toEqual([
    ['.torq/server', token],
    ['.torq/console', token],
  ])
  expect(lines.join('\n')).toContain('Created the admin token in .torq/admin-token')
  expect(lines.join('\n')).not.toContain(token)
})

test('a secret list that fails stops the deploy, even one that says the Worker is missing, and makes no token', async () => {
  for (const which of ['device', 'console'] as const) {
    const { root, ctx, server } = await setup()
    const calls: Call[] = []
    // The deploy has just made both Workers, so "missing" means something is wrong, not a first deploy.
    const run = fakeWrangler(calls, { list: { [which]: 'missing' } })
    await expect(runDeploy(ctx, { run, server })).rejects.toThrow(/secret list/)
    expect(await Bun.file(join(root, '.torq/admin-token')).exists()).toBe(false)
    expect(adminPuts(calls)).toEqual([])
  }
})

test("a token on hand is stored on both Workers, and only the console's secrets are listed", async () => {
  const { root, ctx, server } = await setup()
  await Bun.write(join(root, '.torq/admin-token'), 'kept\n')
  const calls: Call[] = []
  const run = fakeWrangler(calls, { secrets: { device: ['TORQ_ADMIN_TOKEN'], console: ['TORQ_ADMIN_TOKEN'] } })
  await runDeploy(ctx, { run, server })
  expect(adminPuts(calls).map((c) => c.stdin)).toEqual(['kept', 'kept'])
  // One `secret list` serves the admin check and TORQ_AUTH_SECRET. The device Worker's is read for its key slots.
  expect(listed(calls)).toEqual(['console', 'device'])
  expect((await Bun.file(join(root, '.torq/admin-token')).text()).trim()).toBe('kept')
})

test('a token on hand sets the Worker that lacks the secret, whichever one it is', async () => {
  for (const missingOn of ['device', 'console'] as const) {
    const { root, ctx, server } = await setup()
    await Bun.write(join(root, '.torq/admin-token'), 'kept\n')
    const calls: Call[] = []
    const has = missingOn === 'device' ? { console: ['TORQ_ADMIN_TOKEN'] } : { device: ['TORQ_ADMIN_TOKEN'] }
    await runDeploy(ctx, { run: fakeWrangler(calls, { secrets: has }), server })
    expect(adminPuts(calls).map((c) => [rel(root, c.cwd), c.stdin])).toEqual([
      ['.torq/server', 'kept'],
      ['.torq/console', 'kept'],
    ])
  }
})

test('deploy stops with no token when either Worker already has the secret', async () => {
  const cases: { name: string; secrets: { device?: string[]; console?: string[] } }[] = [
    { name: 'both', secrets: { device: ['TORQ_ADMIN_TOKEN'], console: ['TORQ_ADMIN_TOKEN'] } },
    // A deployment that predates the console has the secret on the device Worker only.
    { name: 'the device Worker only', secrets: { device: ['TORQ_ADMIN_TOKEN'] } },
    { name: 'the console Worker only', secrets: { console: ['TORQ_ADMIN_TOKEN'] } },
  ]
  for (const { name, secrets } of cases) {
    const { root, ctx, server } = await setup()
    const calls: Call[] = []
    const run = fakeWrangler(calls, { secrets })
    await expect(runDeploy(ctx, { run, server }), name).rejects.toThrow(COPY_THE_TOKEN)
    expect(adminPuts(calls), name).toEqual([])
    expect(
      calls.some((c) => c.args.join(' ') === 'secret put TORQ_AUTH_SECRET'),
      name,
    ).toBe(false)
    expect(await tokenFileExists(root), name).toBe(false)
    expect((await Bun.file(join(root, 'torq.json')).json()).server, name).toBeNull()
  }
})

test('deploy stops when the secret exists and the token file is empty', async () => {
  const { root, ctx, server } = await setup()
  await Bun.write(join(root, '.torq/admin-token'), '\n')
  const calls: Call[] = []
  const run = fakeWrangler(calls, { secrets: { device: ['TORQ_ADMIN_TOKEN'], console: ['TORQ_ADMIN_TOKEN'] } })
  await expect(runDeploy(ctx, { run, server })).rejects.toThrow(/--rotate-admin-token/)
  expect(adminPuts(calls)).toEqual([])
})

test('deploy uses TORQ_ADMIN_TOKEN from the environment and does not write it to a file', async () => {
  const { root, ctx, server } = await setup()
  const calls: Call[] = []
  const run = fakeWrangler(calls, { secrets: { device: ['TORQ_ADMIN_TOKEN'], console: ['TORQ_ADMIN_TOKEN'] } })
  await runDeploy({ ...ctx, env: { TORQ_ADMIN_TOKEN: ' from-env \n' } }, { run, server })
  expect(adminPuts(calls).map((c) => c.stdin)).toEqual(['from-env', 'from-env'])
  expect(await tokenFileExists(root)).toBe(false)
})

test('deploy stops with the wrangler output when secret list fails for another reason', async () => {
  for (const broken of ['console', 'device'] as const) {
    const { root, ctx, server } = await setup()
    const calls: Call[] = []
    const run = fakeWrangler(calls, { list: { [broken]: 'broken' } })
    const message =
      broken === 'console' ? /secret list \(console\) failed:\nAPI error 9109/ : /secret list failed:\nAPI error 9109/
    await expect(runDeploy(ctx, { run, server })).rejects.toThrow(message)
    expect(adminPuts(calls)).toEqual([])
    expect(await tokenFileExists(root)).toBe(false)
  }
})

test('a failed first put keeps the new token, so the next deploy sets it on both Workers', async () => {
  const { root, ctx, server } = await setup()
  await expect(runDeploy(ctx, { run: fakeWrangler([], { failAdminPut: 'console' }), server })).rejects.toThrow(
    /secret put \(console\) failed:\nput failed/,
  )
  const token = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  expect(token).toMatch(/^[0-9a-f]{64}$/)
  // The device Worker now has the token and the console Worker does not: the next deploy finds the file.
  const calls: Call[] = []
  const retry = fakeWrangler(calls, { secrets: { device: ['TORQ_ADMIN_TOKEN'] } })
  await runDeploy(ctx, { run: retry, server })
  expect(adminPuts(calls).map((c) => c.stdin)).toEqual([token, token])
})

test('--rotate-admin-token replaces the file and both secrets, and never lists the admin secret', async () => {
  const { root, ctx, lines, server } = await setup()
  await Bun.write(join(root, '.torq/admin-token'), 'old-token\n')
  await chmod(join(root, '.torq/admin-token'), 0o644)
  const calls: Call[] = []
  const run = fakeWrangler(calls, { secrets: { device: ['TORQ_ADMIN_TOKEN'], console: ['TORQ_ADMIN_TOKEN'] } })
  await runDeploy(ctx, { run, server }, { rotateAdminToken: true })
  const token = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  expect(token).toMatch(/^[0-9a-f]{64}$/)
  expect(token).not.toBe('old-token')
  expect(statSync(join(root, '.torq/admin-token')).mode & 0o777).toBe(0o600)
  expect(adminPuts(calls).map((c) => [rel(root, c.cwd), c.stdin])).toEqual([
    ['.torq/server', token],
    ['.torq/console', token],
  ])
  expect(listed(calls)).toEqual(['console', 'device'])
  expect(lines.join('\n')).toContain('Rotated the admin token on both Workers')
  expect(lines.join('\n')).not.toContain(token)
})

test('--rotate-admin-token works with no token file and no secrets', async () => {
  const { root, ctx, server } = await setup()
  const calls: Call[] = []
  await runDeploy(ctx, { run: fakeWrangler(calls), server }, { rotateAdminToken: true })
  const token = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  expect(token).toMatch(/^[0-9a-f]{64}$/)
  expect(adminPuts(calls).map((c) => c.stdin)).toEqual([token, token])
})

test('--rotate-admin-token ignores TORQ_ADMIN_TOKEN and says it is now stale', async () => {
  const { root, ctx, lines, server } = await setup()
  const calls: Call[] = []
  const run = fakeWrangler(calls, { secrets: { device: ['TORQ_ADMIN_TOKEN'], console: ['TORQ_ADMIN_TOKEN'] } })
  await runDeploy({ ...ctx, env: { TORQ_ADMIN_TOKEN: 'stale' } }, { run, server }, { rotateAdminToken: true })
  const token = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  expect(token).not.toBe('stale')
  expect(adminPuts(calls).map((c) => c.stdin)).toEqual([token, token])
  expect(lines.join('\n')).toContain('TORQ_ADMIN_TOKEN is set here and still holds the old token')
})

test('deploy stops, changing nothing, when TORQ_ADMIN_TOKEN differs from .torq/admin-token', async () => {
  const { root, ctx, server } = await setup()
  const calls: Call[] = []
  const run = fakeWrangler(calls)
  await runDeploy(ctx, { run, server })
  const file = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  await runDeploy(ctx, { run, server }, { rotateAdminToken: true })
  const rotated = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  calls.length = 0
  const error = await runDeploy({ ...ctx, env: { TORQ_ADMIN_TOKEN: file } }, { run, server }).catch((e: Error) => e)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toContain('TORQ_ADMIN_TOKEN in the environment differs from .torq/admin-token')
  expect((error as Error).message).not.toContain(file)
  expect((error as Error).message).not.toContain(rotated)
  expect(calls).toEqual([])
  expect((await Bun.file(join(root, '.torq/admin-token')).text()).trim()).toBe(rotated)
})

test('an environment token equal to the file, or with no file, is not a conflict, and --rotate-admin-token skips the check', async () => {
  const { root, ctx, server } = await setup()
  const calls: Call[] = []
  const run = fakeWrangler(calls)
  await runDeploy(ctx, { run, server })
  const file = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  await runDeploy({ ...ctx, env: { TORQ_ADMIN_TOKEN: ` ${file}\n` } }, { run, server })
  await runDeploy({ ...ctx, env: { TORQ_ADMIN_TOKEN: 'stale' } }, { run, server }, { rotateAdminToken: true })
  expect((await Bun.file(join(root, '.torq/admin-token')).text()).trim()).not.toBe(file)
})

test('a failed device put during rotation keeps the old token file and changes no secret', async () => {
  const { root, ctx, server } = await setup()
  await Bun.write(join(root, '.torq/admin-token'), 'old-token\n')
  const calls: Call[] = []
  const run = fakeWrangler(calls, { failAdminPut: 'device' })
  await expect(runDeploy(ctx, { run, server }, { rotateAdminToken: true })).rejects.toThrow(
    /secret put failed:\nput failed/,
  )
  expect((await Bun.file(join(root, '.torq/admin-token')).text()).trim()).toBe('old-token')
  expect(adminPuts(calls)).toHaveLength(1)
})

test('a failed console put during rotation saves the new token and says to run deploy again', async () => {
  const { root, ctx, server } = await setup()
  await Bun.write(join(root, '.torq/admin-token'), 'old-token\n')
  const run = fakeWrangler([], { failAdminPut: 'console' })
  await expect(runDeploy(ctx, { run, server }, { rotateAdminToken: true })).rejects.toThrow(
    /secret put \(console\) failed:\nput failed\nThe device Worker has the new token, .* Run `torq deploy` again/,
  )
  // The device Worker no longer accepts "old-token", so the file holds the token it does accept.
  const token = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  expect(token).toMatch(/^[0-9a-f]{64}$/)
})

test('torq deploy --rotate-admin-token reaches runDeploy', async () => {
  const { root, ctx, server } = await setup()
  await Bun.write(join(root, '.torq/admin-token'), 'old-token\n')
  const calls: Call[] = []
  const deps = { ...realCliDeps, deploy: () => ({ run: fakeWrangler(calls), server }) }
  expect(await runCli(['deploy', '--rotate-admin-token'], ctx, deps)).toBe(0)
  const token = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  expect(token).not.toBe('old-token')
  expect(adminPuts(calls).map((c) => c.stdin)).toEqual([token, token])
})

test('deploy explains how to enable R2', async () => {
  const { ctx, server } = await setup()
  const run: WranglerRunner = async (args) => {
    if (args[0] === 'd1') return ok(JSON.stringify([{ name: 'torq', uuid: 'u' }]))
    if (args[0] === 'r2')
      return { code: 1, stdout: '', stderr: 'Please enable R2 through the Cloudflare Dashboard. [code: 10042]' }
    return ok()
  }
  await expect(runDeploy(ctx, { run, server })).rejects.toThrow(/R2 is not enabled.*dashboard/i)
})

test('deploy stops with the wrangler output on failure and when logged out', async () => {
  const { ctx, server } = await setup()
  const loggedOut: WranglerRunner = async () => ({ code: 1, stdout: '', stderr: '' })
  await expect(runDeploy(ctx, { run: loggedOut, server })).rejects.toThrow(/login/)
  const broken: WranglerRunner = async (args) =>
    args[0] === 'whoami' ? ok() : { code: 1, stdout: '', stderr: 'boom from wrangler' }
  await expect(runDeploy(ctx, { run: broken, server })).rejects.toThrow(/boom from wrangler/)
})

test('deploy stops when the console Worker fails to deploy, after the device Worker did', async () => {
  const { root, ctx, server } = await setup()
  const calls: Call[] = []
  const inner = fakeWrangler(calls)
  const run: WranglerRunner = async (args, options) =>
    args[0] === 'deploy' && options.cwd.endsWith('.torq/console')
      ? { code: 1, stdout: '', stderr: 'console boom' }
      : inner(args, options)
  await expect(runDeploy(ctx, { run, server })).rejects.toThrow(/console boom/)
  expect(calls.filter((c) => c.args[0] === 'deploy').map((c) => rel(root, c.cwd))).toEqual(['.torq/server'])
  // No server or console URL was saved for a half-finished deploy.
  expect((await Bun.file(join(root, 'torq.json')).json()).server).toBeNull()
})

test('deploy refuses to replace a newer server, and --force allows it', async () => {
  const { root, ctx, server, fetched } = await setup({ health: healthOf({ ok: true, version: '9', schema: 3 }) })
  await writeTorqConfig(root, { ...(await readTorqConfig(root)), server: 'https://torq.someone.workers.dev/' })
  const calls: Call[] = []
  await expect(runDeploy(ctx, { run: fakeWrangler(calls), server })).rejects.toThrow(
    /newer than this torq-cli \(its schema is 3, this CLI carries 2\).*Update torq-cli/,
  )
  expect(fetched).toEqual(['https://torq.someone.workers.dev/v1/health'])
  expect(calls).toEqual([])

  const { lines } = makeContext(root)
  await runDeploy({ ...ctx, out: (line) => lines.push(line) }, { run: fakeWrangler(calls), server }, { force: true })
  expect(calls.length).toBeGreaterThan(0)
  // No schema check, but the Docker-target check reads health once, and the key check twice and the statement.
  expect(fetched.slice(1)).toEqual([
    'https://torq.someone.workers.dev/v1/health',
    'https://torq.someone.workers.dev/v1/health',
    'https://torq.someone.workers.dev/v1/health',
    'https://torq.someone.workers.dev/v1/admin/server-statements',
    'https://torq.someone.workers.dev/v1/admin/server-statements/myapp',
  ])
  expect(lines.join('\n')).toContain('--force')
})

test('deploy refuses an address that a Docker server answers for, with or without --force', async () => {
  const { root, ctx, server } = await setup({
    health: healthOf({ ok: true, version: 'x', schema: 2, target: 'docker' }),
  })
  await writeTorqConfig(root, { ...(await readTorqConfig(root)), server: 'https://torq.someone.workers.dev' })
  for (const options of [{}, { force: true }]) {
    const calls: Call[] = []
    await expect(runDeploy(ctx, { run: fakeWrangler(calls), server }, options)).rejects.toThrow(
      /runs on Docker.*target: docker/,
    )
    expect(calls).toEqual([])
  }
})

test('deploy allows an equal or older server, and counts a v4.1 server with no schema as 2', async () => {
  for (const [body, migrations, allowed] of [
    [{ ok: true, version: 'x', schema: 2 }, ['0001_init.sql', '0002_next.sql'], true],
    [{ ok: true, version: 'x', schema: 1 }, ['0001_init.sql', '0002_next.sql'], true],
    [{ ok: true, version: 'x' }, ['0001_init.sql', '0002_next.sql'], true],
    [{ ok: true, version: 'x' }, ['0001_init.sql'], false],
  ] as const) {
    const { root, ctx, server } = await setup({ migrations: [...migrations], health: healthOf(body) })
    await writeTorqConfig(root, { ...(await readTorqConfig(root)), server: 'https://torq.someone.workers.dev' })
    const result = runDeploy(ctx, { run: fakeWrangler(), server })
    if (allowed) await result
    else await expect(result).rejects.toThrow(/newer than this torq-cli \(its schema is 2, this CLI carries 1\)/)
  }
})

test('deploy skips the version check on a first deploy', async () => {
  const { ctx, server, fetched } = await setup()
  await runDeploy(ctx, { run: fakeWrangler(), server })
  // The server is new, so only the key check asks it: health twice and the statement.
  expect(fetched.map((url) => new URL(url).pathname)).toEqual([
    '/v1/health',
    '/v1/health',
    '/v1/admin/server-statements',
    '/v1/admin/server-statements/myapp',
  ])
})

test('deploy stops with the --force hint when the server cannot be checked', async () => {
  const unreachable: Health = () => Promise.reject(new Error('connect ECONNREFUSED'))
  const failing: Health = () => new Response('down', { status: 503 })
  const notJson: Health = () => new Response('<html>', { status: 200 })
  for (const health of [unreachable, failing, notJson]) {
    const { root, ctx, server } = await setup({ health })
    await writeTorqConfig(root, { ...(await readTorqConfig(root)), server: 'https://torq.someone.workers.dev' })
    const calls: Call[] = []
    await expect(runDeploy(ctx, { run: fakeWrangler(calls), server })).rejects.toThrow(
      /could not read https:\/\/torq\.someone\.workers\.dev\/v1\/health.*torq deploy --force/,
    )
    expect(calls).toEqual([])
  }
})

test('deploy --domain routes both Workers, and saves and prints the custom domain', async () => {
  const { root, ctx, lines, server } = await setup()
  await runDeploy(ctx, { run: fakeWrangler([], { domain: true }), server }, { domain: 'torq.example.com' })
  const device = JSON.parse(await Bun.file(join(root, '.torq/server/wrangler.jsonc')).text())
  const consoleConfig = JSON.parse(await Bun.file(join(root, '.torq/console/wrangler.jsonc')).text())
  expect(device.routes).toEqual([{ pattern: 'torq.example.com', custom_domain: true }])
  expect(consoleConfig.routes).toEqual([{ pattern: 'console.torq.example.com', custom_domain: true }])
  const written = await Bun.file(join(root, 'torq.json')).json()
  expect(written.server).toBe('https://torq.example.com')
  expect(written.console).toBe('https://console.torq.example.com')
  const text = lines.join('\n')
  expect(text).toContain('Console: https://console.torq.example.com')
  expect(text).toContain('<string>https://torq.example.com</string>')
  expect(text).toContain('android:name="dev.torq.SERVER" android:value="https://torq.example.com"')
})

/** A deploy with --domain, so torq.json holds a custom-domain server; then every call is counted from zero. */
async function deployedOnDomain() {
  const made = await setup()
  const calls: Call[] = []
  await runDeploy(
    made.ctx,
    { run: fakeWrangler(calls, { domain: true }), server: made.server },
    { domain: 'torq.example.com' },
  )
  calls.length = 0
  return { ...made, calls }
}

test('deploy without --domain refuses to move a custom-domain server to workers.dev, before changing anything', async () => {
  const { root, ctx, server, calls } = await deployedOnDomain()
  const before = await Bun.file(join(root, 'torq.json')).text()
  const statements = JSON.stringify([...cloud.statements])
  await expect(runDeploy(ctx, { run: fakeWrangler(calls), server })).rejects.toThrow(
    /server in torq\.json is torq\.example\.com.*torq deploy --domain torq\.example\.com.*new store builds/s,
  )
  expect(calls).toEqual([])
  expect(await Bun.file(join(root, 'torq.json')).text()).toBe(before)
  expect(JSON.stringify([...cloud.statements])).toBe(statements)
})

test('deploy --domain with another domain refuses unless --move-server, and keeps the same domain working', async () => {
  const { root, ctx, server, calls } = await deployedOnDomain()
  await expect(
    runDeploy(ctx, { run: fakeWrangler(calls, { domain: true }), server }, { domain: 'other.example.com' }),
  ).rejects.toThrow(/torq\.example\.com, but --domain is other\.example\.com.*--move-server/s)
  expect(calls).toEqual([])
  await runDeploy(ctx, { run: fakeWrangler(calls, { domain: true }), server }, { domain: 'torq.example.com' })
  expect((await Bun.file(join(root, 'torq.json')).json()).server).toBe('https://torq.example.com')
})

test('--move-server lets a deploy change a custom-domain server', async () => {
  const { root, ctx, server, calls } = await deployedOnDomain()
  await runDeploy(
    ctx,
    { run: fakeWrangler(calls, { domain: true }), server },
    { domain: 'other.example.com', moveServer: true },
  )
  expect((await Bun.file(join(root, 'torq.json')).json()).server).toBe('https://other.example.com')
  await runDeploy(ctx, { run: fakeWrangler(calls), server }, { moveServer: true })
  expect((await Bun.file(join(root, 'torq.json')).json()).server).toMatch(/workers\.dev$/)
})

test('deploy options come from the command line', () => {
  const parse = (args: string[]) =>
    deployOptions(parseCommand(['deploy', ...args]) as Parameters<typeof deployOptions>[0])
  expect(parse([])).toEqual({
    domain: undefined,
    force: false,
    rotateAdminToken: false,
    moveServer: false,
    newStatementKey: false,
  })
  expect(parse(['--domain', 'Torq.Example.com', '--force'])).toEqual({
    domain: 'torq.example.com',
    force: true,
    rotateAdminToken: false,
    moveServer: false,
    newStatementKey: false,
  })
  expect(parse(['--move-server'])).toMatchObject({ moveServer: true })
  expect(parse(['--new-statement-key'])).toMatchObject({ newStatementKey: true })
  expect(parse(['--rotate-admin-token'])).toMatchObject({ rotateAdminToken: true })
  expect(() => parse(['--domain', 'https://torq.example.com'])).toThrow(/--domain must be a host name/)
})

test('torq.json keeps console through a read and a write', async () => {
  const { root } = await setup()
  const config = { ...(await readTorqConfig(root)), console: 'https://torq-console.x.workers.dev/' }
  await writeTorqConfig(root, config)
  expect((await readTorqConfig(root)).console).toBe('https://torq-console.x.workers.dev')
  await Bun.write(join(root, 'torq.json'), JSON.stringify({ ...config, console: 5 }))
  await expect(readTorqConfig(root)).rejects.toThrow(/console must be a string/)
  const { console: _drop, ...without } = config
  await writeTorqConfig(root, without)
  expect(await readTorqConfig(root)).not.toHaveProperty('console')
})

test('torq deploy --help lists --domain, --force, --rotate-admin-token and --move-server', async () => {
  const { ctx, lines } = await setup()
  expect(await runCli(['deploy', '--help'], ctx)).toBe(0)
  expect(lines.join('\n')).toContain('torq deploy [--domain <host>] [--force] [--rotate-admin-token] [--move-server]')
})

test('config blocks', () => {
  const config = { appId: 'a', channel: 'c', server: null, workerName: 'torq' }
  expect(infoPlistBlock(config, 'https://s', ['k1:AAA', 'k2:BBB'])).toContain('<string>k2:BBB</string>')
  expect(androidManifestBlock(config, 'https://s', ['k1:AAA', 'k2:BBB'])).toContain('android:value="k1:AAA,k2:BBB"')
  // Without signedAnswers the blocks are what they were before protocol v2.
  expect(infoPlistBlock(config, 'https://s', ['k1:AAA'])).not.toContain('SignedAnswers')
  expect(androidManifestBlock(config, 'https://s', ['k1:AAA'])).not.toContain('SIGNED_ANSWERS')
  const signed = { ...config, signedAnswers: true, minStatementSeq: 1796000000 }
  expect(infoPlistBlock(signed, 'https://s', ['k1:AAA'])).toContain(
    '  </array>\n  <key>SignedAnswers</key>\n  <true/>\n  <key>MinStatementSeq</key>\n  <integer>1796000000</integer>\n</dict>',
  )
  const android = androidManifestBlock(signed, 'https://s', ['k1:AAA'])
  expect(android).toContain('<meta-data android:name="dev.torq.SIGNED_ANSWERS" android:value="true" />')
  expect(android).toContain('<meta-data android:name="dev.torq.MIN_STATEMENT_SEQ" android:value="1796000000" />')
})

test('torq.json carries signedAnswers and minStatementSeq, and refuses bad values', async () => {
  const { root } = await setup()
  const config = await readTorqConfig(root)
  expect(config).toMatchObject({ signedAnswers: true, minStatementSeq: 0 })
  const bad = async (patch: object) => {
    await Bun.write(join(root, 'torq.json'), JSON.stringify({ ...config, ...patch }))
    return readTorqConfig(root)
  }
  await expect(bad({ signedAnswers: 'yes' })).rejects.toThrow(/signedAnswers must be true or false/)
  await expect(bad({ minStatementSeq: -1 })).rejects.toThrow(/minStatementSeq must be an integer/)
  await expect(bad({ minStatementSeq: 1.5 })).rejects.toThrow(/minStatementSeq must be an integer/)
  await expect(bad({ minStatementSeq: 2 ** 31 })).rejects.toThrow(/minStatementSeq must be an integer/)
  // An app from before 0.2 has neither field, and reads back without them.
  const { signedAnswers: _a, minStatementSeq: _m, ...old } = config
  await Bun.write(join(root, 'torq.json'), JSON.stringify(old))
  expect(await readTorqConfig(root)).toEqual(old)
})

const SLOT_A = 'TORQ_SERVER_KEY_A'
const KEY_PUTS = (calls: Call[]) => calls.filter((c) => c.args.join(' ').startsWith('secret put TORQ_SERVER_KEY'))

test('a first deploy creates the server key in slot A, writes its public half and certifies the app', async () => {
  const { root, ctx, lines, server } = await setup()
  const calls: Call[] = []
  await runDeploy(ctx, { run: fakeWrangler(calls), server })

  const puts = KEY_PUTS(calls)
  expect(puts.map((c) => [c.args[2], rel(root, c.cwd)])).toEqual([
    [SLOT_A, '.torq/server'],
    ['TORQ_SERVER_KEY_CURRENT', '.torq/server'],
  ])
  expect(puts[1]?.stdin).toBe('A')
  const secret = puts[0]?.stdin as string
  expect(secret).toMatch(/^[A-Za-z0-9+/]+=*$/)
  const pub = await readServerKeyPub(root)
  expect(pub?.line).toBe((await serverKeyPubOfSecret(secret))?.line)
  expect(cloud.statements.get('myapp')?.keyId).toBe(pub?.keyId)
  const config = await readTorqConfig(root)
  expect(config.signedAnswers).toBe(true)
  expect(config.minStatementSeq).toBe(cloud.statements.get('myapp')?.seq as number)

  const text = lines.join('\n')
  expect(text).toContain(`Created the server key ${pub?.keyId} in slot A`)
  expect(text).toContain('<key>SignedAnswers</key>')
  expect(text).toContain(`<integer>${config.minStatementSeq}</integer>`)
  expect(text).toContain('android:name="dev.torq.SIGNED_ANSWERS" android:value="true"')
  expect(text).toContain(`android:name="dev.torq.MIN_STATEMENT_SEQ" android:value="${config.minStatementSeq}"`)
  expect(text).toContain('Devices check the server')
  // The private half is kept nowhere else: not in output, arguments, torq.json or any file the deploy wrote.
  expect(text).not.toContain(secret)
  expect(calls.some((c) => c.args.some((arg) => arg.includes(secret)))).toBe(false)
  for (const file of readdirSync(join(root, '.torq'), { recursive: true, withFileTypes: true })) {
    if (file.isFile() && !file.name.endsWith('private-key.pem')) {
      expect(readFileSync(join(file.parentPath, file.name), 'utf8')).not.toContain(secret)
    }
  }
})

test('a redeploy never replaces the server key: both secrets and .torq/server-key.pub stay as they are', async () => {
  const { root, ctx, server } = await setup()
  const run = fakeWrangler()
  await runDeploy(ctx, { run, server })
  const secrets = new Map(cloud.device)
  const pub = await Bun.file(join(root, '.torq/server-key.pub')).text()
  const calls: Call[] = []
  await runDeploy(ctx, { run: fakeWrangler(calls), server })
  expect(KEY_PUTS(calls)).toEqual([])
  expect(cloud.device.get(SLOT_A)).toBe(secrets.get(SLOT_A))
  expect(await Bun.file(join(root, '.torq/server-key.pub')).text()).toBe(pub)
})

test('with a slot set and no TORQ_SERVER_KEY_CURRENT, deploy sets it to that slot and keeps the key', async () => {
  const { root, ctx, lines, server } = await setup()
  const key = await makeServerKey()
  await writeServerKeyPub(root, key)
  cloud.device.set('TORQ_SERVER_KEY_B', key.secret)
  const calls: Call[] = []
  await runDeploy(ctx, { run: fakeWrangler(calls), server })
  expect(KEY_PUTS(calls).map((c) => [c.args[2], c.stdin])).toEqual([['TORQ_SERVER_KEY_CURRENT', 'B']])
  expect(cloud.device.get('TORQ_SERVER_KEY_B')).toBe(key.secret)
  expect(cloud.device.has(SLOT_A)).toBe(false)
  expect(lines.join('\n')).toContain('Set TORQ_SERVER_KEY_CURRENT to B')
  expect(cloud.statements.get('myapp')?.keyId).toBe(key.keyId)
})

test('with both slots set and no TORQ_SERVER_KEY_CURRENT, deploy stops with the two commands that fix it', async () => {
  const { ctx, server } = await setup()
  cloud.device.set(SLOT_A, (await makeServerKey()).secret)
  cloud.device.set('TORQ_SERVER_KEY_B', (await makeServerKey()).secret)
  const calls: Call[] = []
  await expect(runDeploy(ctx, { run: fakeWrangler(calls), server })).rejects.toThrow(
    /Both server key slots are set but TORQ_SERVER_KEY_CURRENT is not[\s\S]*echo A \|[\s\S]*echo B \|/,
  )
  expect(KEY_PUTS(calls)).toEqual([])
  expect(cloud.statements.size).toBe(0)
})

test('deploy stops when .torq/server-key.pub is missing or is not the server key', async () => {
  const COPY = 'Copy .torq/server-key.pub from the repo that deployed this server'
  const key = await makeServerKey()
  for (const local of [null, await makeServerKey()]) {
    const { root, ctx, server } = await setup()
    cloud.device.set(SLOT_A, key.secret)
    cloud.device.set('TORQ_SERVER_KEY_CURRENT', 'A')
    if (local) await writeServerKeyPub(root, local)
    const calls: Call[] = []
    await expect(runDeploy(ctx, { run: fakeWrangler(calls), server })).rejects.toThrow(COPY)
    expect(KEY_PUTS(calls)).toEqual([])
    expect(cloud.uploads).toEqual([])
    expect(cloud.device.get(SLOT_A)).toBe(key.secret)
  }
})

test('deploy marks an app from before 0.2 as signedAnswers, and keeps an explicit false', async () => {
  for (const explicit of [undefined, false] as const) {
    const { root, ctx, lines, server } = await setup()
    const { signedAnswers: _a, minStatementSeq: _m, ...old } = await readTorqConfig(root)
    await writeTorqConfig(root, explicit === undefined ? old : { ...old, signedAnswers: explicit })
    lines.length = 0
    await runDeploy(ctx, { run: fakeWrangler(), server })
    const config = await readTorqConfig(root)
    expect(config.signedAnswers).toBe(explicit ?? true)
    const text = lines.join('\n')
    if (explicit === undefined) {
      expect(text).toContain('Set "signedAnswers": true in torq.json.')
      expect(text).toContain('<key>SignedAnswers</key>')
    } else {
      expect(text).toContain('"signedAnswers" is false in torq.json')
      expect(text).not.toContain('SignedAnswers')
      expect(text).not.toContain('SIGNED_ANSWERS')
    }
  }
})

test('deploy refuses when the server does not report the new key in time', async () => {
  const { ctx, server } = await setup()
  // A Worker whose secrets never reach health: the fake answers as a server with no key.
  ctx.fetch = cloudFetch(newCloud())
  await expect(runDeploy(ctx, { run: fakeWrangler(), server })).rejects.toThrow(/does not report the new key yet/)
})

test('a Cloudflare deploy keeps target in torq.json', async () => {
  const { root, ctx, server } = await setup({ health: healthOf({ ok: true, schema: 2 }) })
  const config = await readTorqConfig(root)
  await writeTorqConfig(root, { ...config, server: 'https://old.example.workers.dev', target: 'cloudflare' })
  await runDeploy(ctx, { run: fakeWrangler(), server })
  expect((await readTorqConfig(root)).target).toBe('cloudflare')
})
