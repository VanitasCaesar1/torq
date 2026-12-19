import { randomBytes } from 'node:crypto'
import { cp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { makeServerKey, serverKeyPubOfSecret } from '../../packages/torq-cli/src/keys'
import {
  COMPATIBILITY_DATE,
  consoleConfig,
  consoleWorkerName,
  deviceConfig,
} from '../../packages/torq-cli/src/wrangler-config'
import { LOGS, REPO, WORK, WRANGLER } from './paths'
import { freePort, killTree, must, run, sleep, waitFor } from './util'

/** What the harness runs against: the Workers under `wrangler dev` (the default), or the Docker entry run directly with bun. */
export type Target = 'cloudflare' | 'docker'

/** Reads `--target <name>` or `--target=<name>` from the arguments. */
export function parseTarget(args: string[]): Target {
  const at = args.findIndex((arg) => arg === '--target' || arg.startsWith('--target='))
  if (at < 0) return 'cloudflare'
  const value = args[at]!.includes('=') ? args[at]!.slice('--target='.length) : args[at + 1]
  if (value !== 'cloudflare' && value !== 'docker')
    throw new Error(`--target must be cloudflare or docker, not ${value ?? 'missing'}`)
  return value
}

export interface LocalServer {
  target: Target
  /** The one origin that reaches both Workers (see router-worker.ts). */
  url: string
  /** The console Worker's URL. The harness's router serves both Workers from `url`, so this is the same origin. */
  consoleUrl: string
  token: string
  /**
   * The server key's public half, `<keyId>:<base64 SPKI>`, as `torq deploy` would write it to `.torq/server-key.pub`. The
   * server holds the private half in slot A. `initTorq` copies this line and runs `torq keys certify`.
   */
  serverKey: string
  /**
   * The private half of the server key the server started with (slot A), as the server stores it. It lets the harness
   * play someone who stole the key. It stays valid after a rotation, which keeps slot A. Never printed or logged.
   */
  serverKeySecret: string
  /**
   * What `torq keys rotate-server` does to a deployment: a new key goes into slot B and B becomes current, then the
   * server restarts on the same port and data (a local server has no secret store to write to). `serverKey` becomes the
   * new key's public half. The caller then copies it to `.torq/server-key.pub` and runs `torq keys certify`.
   */
  rotateServerKey(): Promise<void>
  stop(): Promise<void>
  /**
   * Runs the console Worker's cron trigger once, as if the clock read `at` (it becomes the run's scheduled time, which
   * `runChecks` takes as its `now`). Workers only: the Docker entry's timer runs on the real clock, which the harness
   * can't move.
   */
  runCron?(at: Date): Promise<void>
  /**
   * Runs one SQL statement against the local D1 database and returns its rows. Workers only. For what no route shows,
   * such as the notification outbox, and for a row no route may write: the alert-target routes need a browser session.
   */
  sql?(statement: string): Promise<Record<string, unknown>[]>
  /**
   * Docker only: stops the process and starts it again on the same port and data folder. The Docker entry keeps its
   * rate limits in memory, so this gives a section of the harness a clean count. `wrangler dev` enforces them too, in
   * 60-second windows aligned to the wall clock, and has no restart: a section there waits for the next window instead.
   */
  restart?(): Promise<void>
  /**
   * Workers only: where the local Workers keep their files. `persist` is the state directory (the local D1 and R2),
   * `deviceConfig` is `device.jsonc`, and `dir` and `env` are what a wrangler command against the local database runs in
   * (`wrangler d1 export --local` reads the state from `dir/.wrangler/state`, which is a link to `persist`).
   */
  workers?: { dir: string; persist: string; deviceConfig: string; env: Record<string, string> }
  /**
   * Workers only: what a redeploy with other variables does locally. It sets (a string) or removes (`null`) variables of
   * the device Worker, the console Worker or both, and restarts `wrangler dev` on the same port and data.
   * `rotateServerKey` and `TORQ_MOVING` both go through it.
   */
  restartWithVars?(vars: {
    device?: Record<string, string | null>
    console?: Record<string, string | null>
  }): Promise<void>
}

/**
 * A `fetch` for a harness that gives the CLI and the phones an `https://` address (`parseServerUrl` accepts only https,
 * and a statement names the address a build was made for) while the server listens on plain http: a request to one of
 * `origins` goes to `local()` with the same path and query. `local` is read for each request, so the harness can move the
 * address from one server to another, as a DNS change does. Anything else goes to `base` unchanged.
 */
export function mapFetch(origins: string[], local: () => string, base: typeof fetch = fetch): typeof fetch {
  const mapped = (input: string | URL | Request): string | null => {
    const text = input instanceof Request ? input.url : String(input)
    const origin = origins.find(
      (entry) => text === entry || text.startsWith(`${entry}/`) || text.startsWith(`${entry}?`),
    )
    return origin === undefined ? null : `${local()}${text.slice(origin.length)}`
  }
  return ((input: string | URL | Request, init?: RequestInit) => {
    const to = mapped(input)
    if (to === null) return base(input as never, init)
    return base(input instanceof Request ? new Request(to, input) : to, init)
  }) as typeof fetch
}

/** Builds torq-server and torq-cli, so the test runs the artifacts that ship. */
export async function buildPackages(): Promise<void> {
  await must(['bun', 'run', 'build'], { cwd: join(REPO, 'packages/torq-server'), log: join(LOGS, 'build-server.log') })
  await must(['bun', 'run', 'build'], { cwd: join(REPO, 'packages/torq-cli'), log: join(LOGS, 'build-cli.log') })
}

export interface StartOptions {
  /** What to run: the Workers under `wrangler dev` (the default), or the Docker entry run directly with bun. */
  target?: Target
  /**
   * A local browser-test server (`TORQ_DEV=1`): on the host `localhost` it drops the cookies' `Secure` flag and
   * `__Host-` prefix, so WebKit keeps them over http, and it honours `x-torq-now`. A deployed console never sets this.
   */
  dev?: boolean
  /** A fixed port, for a browser-test runner that has to know the address before the server is up. */
  port?: number
  /** A SQL file applied to the database after the migrations and before the Workers start. Workers only. */
  seedSql?: string
  /**
   * Docker only: the data folder to start on, which already holds `torq.db` and `objects/` (what a move copies to the
   * host). It is left as it is; without it the server starts on an empty `data/` under the work directory.
   */
  dataDir?: string
  /** Docker only: the admin token to start with, instead of a generated one. A moved server keeps the Workers' token. */
  token?: string
  /** Docker only: the server key (slot A) to start with, instead of a generated one: K2, for a moved server. */
  serverKeySecret?: string
  /** Docker only: more variables for the process, as a `.env` on the host would give it. `PORT` and `TORQ_DATA` stay the harness's. */
  env?: Record<string, string>
}

/** Starts the server of the given target. Nothing is deployed and no container is used. */
export function startServer(options: StartOptions = {}): Promise<LocalServer> {
  return options.target === 'docker' ? startDocker(options) : startWorkers(options)
}

/**
 * Starts the Docker entry, `dist/bun.js`, directly with bun (no container): one process serves both handlers over a
 * SQLite file and a folder under the work directory, with the real migrations applied at start. It is stopped with
 * SIGTERM, as `docker stop` does, so it closes the database before it exits.
 */
async function startDocker(options: StartOptions): Promise<LocalServer> {
  if (options.seedSql) throw new Error("seedSql seeds the Workers' local D1 and is not supported by the docker target")
  const dir = join(WORK, 'docker')
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const token = options.token ?? randomBytes(24).toString('hex')
  let key: { secret: string; line: string }
  if (options.serverKeySecret) {
    const pub = await serverKeyPubOfSecret(options.serverKeySecret)
    if (!pub) throw new Error('serverKeySecret is not a server key')
    key = { secret: options.serverKeySecret, line: pub.line }
  } else {
    key = await makeServerKey()
  }
  const port = options.port ?? (await freePort())
  const url = `http://${options.dev ? 'localhost' : '127.0.0.1'}:${port}`
  const logFile = join(LOGS, 'docker-server.log')
  await Bun.write(logFile, '')
  const env = {
    ...process.env,
    TORQ_AUTH_SECRET: randomBytes(32).toString('base64url'),
    TORQ_PUBLIC_URL: url,
    // Notifications run when the Bun is 1.4.4 or later; with an older one the server says they are off.
    TORQ_SECRETS_KEY: randomBytes(32).toString('base64url'),
    ...options.env,
    PORT: String(port),
    TORQ_DATA: options.dataDir ?? join(dir, 'data'),
    TORQ_ADMIN_TOKEN: token,
    TORQ_SERVER_KEY_A: key.secret,
    TORQ_SERVER_KEY_CURRENT: 'A',
    ...(options.dev ? { TORQ_DEV: '1' } : {}),
  } as Record<string, string>
  const spawn = () =>
    Bun.spawn(['bun', join(REPO, 'packages/torq-server/dist/bun.js')], {
      cwd: dir,
      env,
      stdin: 'ignore',
      stdout: Bun.file(logFile),
      stderr: Bun.file(join(LOGS, 'docker-server.err.log')),
    })
  const ready = () =>
    waitFor('the Docker entry to answer /v1/health', async () => (await fetch(`${url}/v1/health`)).ok, 30_000, 200)
  let child = spawn()
  const stop = async () => {
    child.kill('SIGTERM')
    // The server exits 0 on SIGTERM. A hung process is killed, so the harness never waits on it for long.
    if ((await Promise.race([child.exited, sleep(10_000).then(() => 'late')])) === 'late') killTree(child.pid)
  }
  const server: LocalServer = {
    target: 'docker',
    url,
    consoleUrl: url,
    token,
    serverKey: key.line,
    serverKeySecret: key.secret,
    stop,
    restart: async () => {
      await stop()
      child = spawn()
      await ready()
    },
    rotateServerKey: async () => {
      const next = await makeServerKey()
      env.TORQ_SERVER_KEY_B = next.secret
      env.TORQ_SERVER_KEY_CURRENT = 'B'
      server.serverKey = next.line
      await server.restart!()
    },
  }
  try {
    await ready()
  } catch (error) {
    await stop()
    throw error
  }
  return server
}

/**
 * Starts both built Workers with one `wrangler dev --local`: the same D1 database (with the real migrations applied)
 * and R2 bucket, persisted under the work directory, the console Worker's assets, and the DEVICE service binding.
 * Only the first config is served over HTTP, so that is a test-only router (`router-worker.ts`). Nothing is deployed.
 */
async function startWorkers(options: StartOptions): Promise<LocalServer> {
  const dir = join(WORK, 'server')
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  await cp(join(REPO, 'packages/torq-server/dist/worker.js'), join(dir, 'worker.js'))
  await cp(join(REPO, 'packages/torq-server/dist/console.js'), join(dir, 'console.js'))
  await cp(join(REPO, 'packages/torq-server/assets'), join(dir, 'assets'), { recursive: true })
  await cp(join(REPO, 'packages/torq-server/migrations'), join(dir, 'migrations'), { recursive: true })
  await cp(join(import.meta.dir, 'router-worker.ts'), join(dir, 'router.ts'))

  const token = randomBytes(24).toString('hex')
  const key = await makeServerKey()
  // The same configs `torq deploy` writes, with a placeholder database id for the local database. A local server has no
  // secret store, so both Workers' secrets are variables here.
  const input = {
    workerName: 'torq-e2e',
    databaseName: 'torq-e2e',
    databaseId: '00000000-0000-0000-0000-000000000000',
    bucketName: 'torq-e2e-bundles',
  }
  const configs = {
    'router.jsonc': {
      name: 'torq-e2e-router',
      main: 'router.ts',
      compatibility_date: COMPATIBILITY_DATE,
      // Gives a service binding `scheduled()`, so the cron run can be forwarded to the console Worker. Experimental:
      // `wrangler dev --local` runs workerd with `--experimental`, and this Worker is never deployed.
      compatibility_flags: ['service_binding_extra_handlers'],
      services: [
        { binding: 'DEVICE', service: input.workerName },
        { binding: 'CONSOLE', service: consoleWorkerName(input.workerName) },
      ],
    },
    // The server key is a secret of the device Worker only, as on Cloudflare.
    'device.jsonc': {
      ...deviceConfig(input),
      vars: { TORQ_ADMIN_TOKEN: token, TORQ_SERVER_KEY_A: key.secret, TORQ_SERVER_KEY_CURRENT: 'A' },
    },
    'console.jsonc': {
      ...consoleConfig(input),
      vars: {
        TORQ_ADMIN_TOKEN: token,
        TORQ_AUTH_SECRET: randomBytes(32).toString('base64url'),
        ...(options.dev ? { TORQ_DEV: '1' } : {}),
      },
    },
  }
  for (const [name, config] of Object.entries(configs)) await Bun.write(join(dir, name), JSON.stringify(config))

  const persist = join(dir, 'state')
  const env = {
    WRANGLER_SEND_METRICS: 'false',
    WRANGLER_LOG_PATH: join(LOGS, 'wrangler-logs'),
    CI: '1',
    NO_COLOR: '1',
  }
  await must([WRANGLER, 'd1', 'migrations', 'apply', 'DB', '--local', '--persist-to', persist, '-c', 'device.jsonc'], {
    cwd: dir,
    env,
    log: join(LOGS, 'wrangler-migrate.log'),
  })

  if (options.seedSql) {
    await must(
      [
        WRANGLER,
        'd1',
        'execute',
        'DB',
        '--local',
        '--persist-to',
        persist,
        '-c',
        'device.jsonc',
        '--file',
        options.seedSql,
      ],
      {
        cwd: dir,
        env,
        log: join(LOGS, 'wrangler-seed.log'),
      },
    )
  }

  const port = options.port ?? (await freePort())
  const inspector = await freePort()
  const logFile = Bun.file(join(LOGS, 'wrangler-dev.log'))
  await Bun.write(logFile, '')
  const spawn = () =>
    Bun.spawn(
      [
        WRANGLER,
        'dev',
        '--local',
        '--ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--inspector-port',
        String(inspector),
        '--persist-to',
        persist,
        '-c',
        'router.jsonc',
        '-c',
        'device.jsonc',
        '-c',
        'console.jsonc',
      ],
      {
        cwd: dir,
        env: { ...process.env, ...env } as Record<string, string>,
        stdin: 'ignore',
        stdout: Bun.file(join(LOGS, 'wrangler-dev.log')),
        stderr: Bun.file(join(LOGS, 'wrangler-dev.err.log')),
      },
    )
  let child = spawn()
  const url = `http://${options.dev ? 'localhost' : '127.0.0.1'}:${port}`
  const ready = async () => {
    await waitFor('wrangler dev to answer /v1/health', async () => (await fetch(`${url}/v1/health`)).ok, 120_000, 500)
    await waitFor(
      'the console Worker to answer',
      async () => (await fetch(`${url}/v1/health`, { headers: { 'x-torq-worker': 'console' } })).ok,
      60_000,
      500,
    )
  }
  const server: LocalServer = {
    target: 'cloudflare',
    url,
    consoleUrl: url,
    token,
    serverKey: key.line,
    serverKeySecret: key.secret,
    workers: { dir, persist, deviceConfig: join(dir, 'device.jsonc'), env },
    stop: async () => killTree(child.pid),
    restartWithVars: async (vars) => {
      for (const [name, config] of [
        ['device.jsonc', configs['device.jsonc']],
        ['console.jsonc', configs['console.jsonc']],
      ] as const) {
        const changes = vars[name === 'device.jsonc' ? 'device' : 'console']
        if (changes === undefined) continue
        const next: Record<string, string> = { ...(config.vars as Record<string, string>) }
        for (const [key, value] of Object.entries(changes)) {
          if (value === null) delete next[key]
          else next[key] = value
        }
        ;(config as { vars: Record<string, string> }).vars = next
        await Bun.write(join(dir, name), JSON.stringify(config))
      }
      killTree(child.pid)
      await sleep(1000)
      child = spawn()
      await ready()
    },
    runCron: async (at) => {
      // The first config's own handler (the router's), with the cron expression the console Worker's trigger has.
      const response = await fetch(`${url}/cdn-cgi/local/scheduled?cron=*/15+*+*+*+*&time=${at.getTime()}`)
      if (!response.ok) throw new Error(`the cron trigger answered ${response.status}: ${await response.text()}`)
    },
    sql: async (statement) => {
      const out = await must(
        [
          WRANGLER,
          'd1',
          'execute',
          'DB',
          '--local',
          '--persist-to',
          persist,
          '-c',
          'device.jsonc',
          '--command',
          statement,
          '--json',
        ],
        { cwd: dir, env },
      )
      const found = JSON.parse(out.stdout.slice(out.stdout.indexOf('['))) as { results: Record<string, unknown>[] }[]
      return found.flatMap((entry) => entry.results)
    },
    rotateServerKey: async () => {
      const next = await makeServerKey()
      await server.restartWithVars!({ device: { TORQ_SERVER_KEY_B: next.secret, TORQ_SERVER_KEY_CURRENT: 'B' } })
      server.serverKey = next.line
    },
  }
  try {
    await ready()
  } catch (error) {
    await server.stop()
    throw error
  }
  return server
}

/** True when `git` and the platform tools needed for the device part exist. */
export async function have(cmd: string[]): Promise<boolean> {
  try {
    return (await run(cmd)).code === 0
  } catch {
    return false
  }
}
