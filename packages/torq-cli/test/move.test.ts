import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, expect, test } from 'bun:test'
import { migrate } from '../../torq-server/src/adapters/migrate'
import { AdminApi } from '../src/api'
import { parseCommand, type ParsedCommand } from '../src/args'
import { readTorqConfig, writeTorqConfig } from '../src/config'
import { readHealth } from '../src/health'
import { CliError } from '../src/errors'
import { runDockerDeploy } from '../src/commands/deploy-docker'
import {
  migrationsSchema,
  runDeploy,
  type DeployDeps,
  type RunResult,
  type WranglerRunner,
} from '../src/commands/deploy'
import { runInit } from '../src/commands/init'
import { runMove, type MoveDeps } from '../src/commands/move'
import { movePaths, readState, writeState } from '../src/commands/move-files'
import type { MoveServerConfig, RunningMoveServer } from '../src/commands/move-server'
import type { ObjectStore } from '../src/commands/move-objects'
import { makeServerKey, readServerKeyPub, signServerStatement, writeServerKeyPub } from '../src/keys'
import { cloudFetch, newCloud, type Cloud } from './cloud'
import { makeApp, makeContext } from './helpers'

const SERVER_PKG = join(import.meta.dir, '../../torq-server')
const MIGRATIONS = join(SERVER_PKG, 'migrations')
const ASSETS = join(SERVER_PKG, 'test/assets')
const SERVER = 'https://torq.example.com'
const CONSOLE = 'https://console.torq.example.com'
const ACCOUNT = 'a'.repeat(32)
const FRAMEWORK = 'f'.repeat(64)
const R2_KEY = 'AKIDEXAMPLE0123'
const R2_SECRET = 'r2-secret-value-0123456789'
const CF_TOKEN = 'cf-token-value-0123456789'
const NOW = new Date('2026-12-19T10:00:00.000Z')

let schema = 0
let startFromSource: (config: MoveServerConfig) => Promise<RunningMoveServer>

beforeAll(async () => {
  schema = await migrationsSchema(MIGRATIONS)
  // `bun.ts` reads the two names the build replaces. The server suite sets them the same way.
  Object.assign(globalThis, { __TORQ_VERSION__: 'test', __TORQ_SCHEMA__: schema })
  const entry = await import('../../torq-server/src/bun')
  startFromSource = (config) => entry.start(config as never) as Promise<RunningMoveServer>
})

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })

// ---- A fake Cloudflare account: a D1 database, two Workers, a bucket, the address ------------------------------------

/** What the account holds and what the host does, changed by the fake wrangler and the fake resolver. */
interface World {
  /** The D1 database: a migrated SQLite file the fake `wrangler d1` reads. */
  d1: Database
  moving: boolean
  target: 'cloudflare' | 'docker'
  /** The tables whose rows the dump leaves out (a broken export). */
  dropFromDump: string[]
  /** The error text of a failed export; wrangler prints the presigned link beside it. */
  exportError: string | null
  /** Replaces the dump text (a broken export). */
  dumpOverride: string | null
  /** `Worker <dir>` for each wrangler `delete`, and each `deploy` with its moving flag. */
  events: string[]
  /** How many resolver calls fail before the names resolve. */
  resolveFailures: number
  /** The check pass the database reports as not finished. */
  unfinishedChecks: number
  cloud: Cloud
  /** What the Docker host reports once it answers: another key, or statements at other numbers (a stale copy). */
  hostKey: string | null
  hostSeqShift: number
}

const literal = (value: unknown): string => {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString('hex')}'`
  return `'${String(value).replaceAll("'", "''")}'`
}

/**
 * `wrangler d1 export` in D1's default format (spike, 2026-12-19): a PRAGMA first and no BEGIN, quoted names, each table
 * then its rows, then `sqlite_sequence` (deleted and set again), then the indexes, then the triggers on one line.
 */
function dumpOf(db: Database, skip: string[]): string {
  const objects = db
    .query("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'")
    .all() as { type: string; name: string; sql: string }[]
  const out: string[] = ['PRAGMA defer_foreign_keys=TRUE;']
  for (const table of objects.filter((o) => o.type === 'table')) out.push(`${table.sql};`)
  for (const table of objects.filter((o) => o.type === 'table')) {
    if (skip.includes(table.name)) continue
    for (const row of db.query(`SELECT * FROM "${table.name}"`).all() as Record<string, unknown>[]) {
      const names = Object.keys(row)
      out.push(
        `INSERT INTO "${table.name}" (${names.map((n) => `"${n}"`).join(',')}) VALUES(${names.map((n) => literal(row[n])).join(',')});`,
      )
    }
  }
  const counters = db.query('SELECT name, seq FROM sqlite_sequence').all() as { name: string; seq: number }[]
  out.push('DELETE FROM sqlite_sequence;')
  for (const { name, seq } of counters)
    out.push(`INSERT INTO "sqlite_sequence" ("name","seq") VALUES(${literal(name)},${seq});`)
  for (const other of objects.filter((o) => o.type === 'index')) out.push(`${other.sql};`)
  for (const other of objects.filter((o) => o.type === 'trigger')) out.push(`${other.sql.replace(/\s*\n\s*/g, ' ')};`)
  return `${out.join('\n')}\n`
}

/** The link wrangler prints for a dump: presigned, good for an hour. */
const PRESIGNED = 'https://dumps.r2.example/db-export.sql?X-Amz-Signature=abc123def456'

function fakeWrangler(world: World, calls: string[]): WranglerRunner {
  return async (args, { cwd }) => {
    calls.push(`${cwd.split('/').slice(-1)[0]}: ${args.join(' ').replace(/--command .*/, '--command <sql>')}`)
    if (args[0] === 'whoami') return ok('logged in')
    if (args[0] === 'deploy') {
      const config = JSON.parse(readFileSync(join(cwd, 'wrangler.jsonc'), 'utf8')) as {
        vars?: { TORQ_MOVING?: string }
      }
      world.moving = config.vars?.TORQ_MOVING === '1'
      // A deploy with its route gives the address back to Cloudflare.
      world.target = 'cloudflare'
      // The deploy's routes attach the Custom Domains again, and the address answers from Cloudflare.
      if (world.cloud.domains.length === 0) {
        world.cloud.domains.push(
          { id: 'dom-1', hostname: 'torq.example.com' },
          { id: 'dom-2', hostname: 'console.torq.example.com' },
        )
      }
      world.cloud.host = null
      world.events.push(`deploy ${cwd.split('/').slice(-1)[0]} moving=${world.moving}`)
      return ok('Deployed')
    }
    if (args[0] === 'delete') {
      // Deleting a Worker removes its Custom Domain too (spike, 2026-12-19).
      world.cloud.domains = []
      world.events.push(`delete ${cwd.split('/').slice(-1)[0]}`)
      return ok('Deleted')
    }
    if (args[0] === 'd1' && args[1] === 'execute') {
      const sql = args[args.indexOf('--command') + 1] as string
      if (/FROM check_runs/.test(sql)) {
        return ok(JSON.stringify([{ results: Array.from({ length: world.unfinishedChecks }, (_, id) => ({ id })) }]))
      }
      const rows = world.d1.query(sql).all()
      const meta = {
        rows_read: rows.length,
        rows_written: 0,
        size_after: statSync(world.d1.filename).size,
        duration: 1,
      }
      return ok(` ⛅️ wrangler 4.0\n${JSON.stringify([{ results: rows, success: true, meta }])}`)
    }
    if (args[0] === 'd1' && args[1] === 'export') {
      if (world.exportError !== null) return { code: 1, stdout: `Exporting\n${PRESIGNED}`, stderr: world.exportError }
      await writeFile(
        args[args.indexOf('--output') + 1] as string,
        world.dumpOverride ?? dumpOf(world.d1, world.dropFromDump),
      )
      return ok(`Exporting database\nYour database is at ${PRESIGNED}\n`)
    }
    return { code: 1, stdout: '', stderr: `no fake for: ${args.join(' ')}` }
  }
}

// ---- The fixture -----------------------------------------------------------------------------------------------------

interface Fixture {
  root: string
  cloud: Cloud
  world: World
  calls: string[]
  prompts: string[]
  /** Everything every command printed. */
  lines: string[]
  secrets: string[]
  /** The config of each in-process server `export` started. */
  started: MoveServerConfig[]
  /** The objects the fake bucket holds, by key. */
  bucket: Map<string, Uint8Array>
  r2Opened: { accessKeyId: string; secretAccessKey: string; bucket: string }[]
  deps: MoveDeps
  k1: Awaited<ReturnType<typeof makeServerKey>>
  appId: string
  /** The bundle the one release points at. */
  bundle: Uint8Array
  run: (
    argv: string[],
    secret?: string | string[],
    confirmation?: boolean,
    env?: Record<string, string>,
  ) => Promise<string[]>
}

interface SetupOptions {
  server?: string
  signedBuild?: boolean
  /** Another app on the same server with a signed build. */
  otherApp?: boolean
  rampActive?: boolean
  version?: string
}

async function setup(options: SetupOptions = {}): Promise<Fixture> {
  const root = await makeApp({ name: 'MyApp' })
  const cloud = newCloud()
  const base = makeContext(root)
  await runInit(base.ctx, { noInstall: true })
  const config = await readTorqConfig(root)
  const appId = config.appId
  const server = options.server ?? SERVER
  await writeTorqConfig(root, { ...config, server, console: CONSOLE, signedAnswers: true })

  // K1: Cloudflare's server key, current in slot A.
  const k1 = await makeServerKey()
  cloud.device.set('TORQ_SERVER_KEY_A', k1.secret)
  cloud.device.set('TORQ_SERVER_KEY_CURRENT', 'A')
  await writeServerKeyPub(root, k1)
  await mkdir(join(root, '.torq/server'), { recursive: true })
  await writeFile(join(root, '.torq/admin-token'), 'admin-token-0123456789\n')
  await writeFile(
    join(root, '.torq/server/wrangler.jsonc'),
    JSON.stringify({
      name: config.workerName,
      d1_databases: [{ binding: 'DB', database_name: config.workerName, database_id: 'db-1' }],
      r2_buckets: [{ binding: 'BUNDLES', bucket_name: `${config.workerName}-bundles` }],
    }),
  )

  // The D1 database: migrated, with one release, its bundle, a signed build and the stored statement for K1.
  const d1 = new Database(join(root, 'd1.sqlite'), { create: true })
  d1.exec('PRAGMA foreign_keys = ON')
  migrate(d1, { migrations: MIGRATIONS, backups: join(root, 'd1-backups') })
  const bundle = new TextEncoder().encode('console.log("bundle")')
  const bundleSha = sha(bundle)
  d1.query(
    `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature, bundle_sha256, bundle_size, created_at)
     VALUES ('rel-1', ?, 'ios', 'production', ?, ?, 'sig', ?, ?, ?)`,
  ).run(
    appId,
    FRAMEWORK,
    JSON.stringify({ bundle: { sha256: bundleSha } }),
    bundleSha,
    bundle.length,
    '2026-12-01T00:00:00.000Z',
  )
  const apps = [appId, ...(options.otherApp ? ['other-app'] : [])]
  for (const app of apps) {
    for (const [index, id] of ['1.0.0', '1.1.0'].entries()) {
      d1.query(
        `INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq, signed_answers) VALUES (?, 'ios', ?, ?, ?, 0, ?)`,
      ).run(app, FRAMEWORK, id, '2026-12-01T00:00:00.000Z', options.signedBuild === false ? 0 : 1)
      void index
    }
    if (options.signedBuild !== false) {
      d1.query(
        `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature, bundle_sha256, bundle_size, created_at)
        SELECT 'rel-' || ?, ?, 'ios', 'production', ?, manifest, 'sig', bundle_sha256, bundle_size, created_at FROM releases WHERE id = 'rel-1' AND ? != app_id`,
      ).run(app, app, FRAMEWORK, app)
    }
  }
  // The statement Cloudflare holds for K1, in D1 and in the fake admin API, for each app with a signed build.
  const keyId = k1.keyId
  const uploadedAt = '2026-11-01T00:00:00.000Z'
  if (options.signedBuild !== false) {
    for (const app of apps) {
      const stored = await signServerStatement(root, { env: {} }, { appId: app, server, key: k1, seq: 1_700_000_000 })
      d1.query(
        'INSERT INTO server_statements (app_id, seq, key_id, statement, signature, uploaded_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(app, 1_700_000_000, keyId, stored.statement, stored.signature, uploadedAt)
      cloud.statements.set(app, {
        appId: app,
        seq: 1_700_000_000,
        keyId,
        statement: stored.statement,
        signature: stored.signature,
        uploadedAt,
      })
      cloud.binaries.set(`${app}:ios`, [{ frameworkId: FRAMEWORK, firstSeen: uploadedAt, signedAnswers: true }])
    }
  }
  if (options.rampActive) {
    insertRamp(d1, appId)
  }
  cloud.zones.push({ id: 'zone-1', name: 'example.com' })
  cloud.domains.push(
    { id: 'dom-1', hostname: 'torq.example.com' },
    { id: 'dom-2', hostname: 'console.torq.example.com' },
  )

  const world: World = {
    d1,
    moving: false,
    target: 'cloudflare',
    dropFromDump: [],
    dumpOverride: null,
    exportError: null,
    events: [],
    resolveFailures: 0,
    unfinishedChecks: 0,
    cloud,
    hostKey: null,
    hostSeqShift: 0,
  }
  /** The configs the in-process server was started with. */
  const started: MoveServerConfig[] = []
  const calls: string[] = []
  const prompts: string[] = []
  const lines: string[] = []
  const secrets: string[] = []
  const bucket = new Map<string, Uint8Array>([[bundleSha, bundle]])
  const r2Opened: Fixture['r2Opened'] = []
  const answer = cloudFetch(cloud, {
    health: () => {
      // With both Custom Domains detached and no Docker host answering, nothing serves the name.
      if (cloud.domains.length === 0 && cloud.host === null) throw new TypeError('connection refused')
      return Response.json({
        ok: true,
        version: options.version ?? 'test',
        schema,
        target: world.target,
        ...(world.moving ? { moving: true } : {}),
      })
    },
  })
  const store: ObjectStore = {
    list: async (prefix) => [...bucket.keys()].filter((key) => key.startsWith(prefix)),
    get: async (key) => {
      const found = bucket.get(key)
      return found ? { bytes: found, contentType: null } : null
    },
  }
  const deps: MoveDeps = {
    run: fakeWrangler(world, calls),
    server: {
      workerFile: join(ASSETS, 'index.html'),
      consoleFile: join(ASSETS, 'index.html'),
      assetsDir: ASSETS,
      migrationsDir: MIGRATIONS,
      bunFile: join(root, 'unused-bun.js'),
    } satisfies DeployDeps['server'],
    r2: (credentials) => {
      r2Opened.push({
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey,
        bucket: credentials.bucket,
      })
      return store
    },
    startServer: async (_file, serverConfig) => {
      started.push(serverConfig)
      return startFromSource(serverConfig)
    },
    now: () => NOW,
    sleep: async () => undefined,
    resolve: async () => {
      if (world.resolveFailures > 0) {
        world.resolveFailures -= 1
        return []
      }
      // The host started Caddy: from here the address answers as Docker, from the database `export` built.
      world.target = 'docker'
      const k2Line = readFileSync(movePaths(root).k2Pub, 'utf8').trim()
      const copy = new Database(movePaths(root).db)
      const rows = copy
        .query('SELECT app_id, seq, key_id, statement, signature, uploaded_at FROM server_statements')
        .all() as {
        app_id: string
        seq: number
        key_id: string
        statement: string
        signature: string
        uploaded_at: string
      }[]
      copy.close()
      cloud.host = {
        serverKey: world.hostKey ?? k2Line,
        statements: rows.map((row) => ({
          appId: row.app_id,
          seq: row.seq + world.hostSeqShift,
          keyId: row.key_id,
          statement: row.statement,
          signature: row.signature,
          uploadedAt: row.uploaded_at,
        })),
      }
      return ['203.0.113.7', '2001:db8::7']
    },
    version: 'test',
  }
  const fixture: Fixture = {
    root,
    cloud,
    world,
    calls,
    prompts,
    lines,
    secrets,
    bucket,
    started,
    r2Opened,
    deps,
    k1,
    appId,
    bundle,
    run: async (argv, secret = [R2_KEY, R2_SECRET], confirmation, env = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT }) => {
      const made = makeContext(root, env, undefined, secret, confirmation, [], prompts)
      const ctx = { ...made.ctx, fetch: answer, registerSecret: (value: string) => void secrets.push(value) }
      const parsed = parseCommand(argv) as ParsedCommand
      try {
        await runMove(ctx, parsed, deps)
      } finally {
        lines.push(...made.lines)
      }
      return made.lines
    },
  }
  return fixture
}

function insertRamp(d1: Database, appId: string): void {
  d1.query(
    `INSERT INTO ramps (release_id, app_id, platform, channel, framework_id, steps, step, dwell_minutes, threshold, min_sample,
       reference_devices, state, step_started_at, step_from, base_applied, base_failed, op, created_by, created_at)
     VALUES ('rel-1', ?, 'ios', 'production', ?, '[10,100]', 0, 60, 0.05, 20, 100, 'active', ?, 0, 0, 0, 'op', 'test', ?)`,
  ).run(appId, FRAMEWORK, '2026-12-19T09:00:00.000Z', '2026-12-19T09:00:00.000Z')
}

const failure = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
  } catch (error) {
    if (error instanceof CliError) return error.message
    throw error
  }
  throw new Error('expected a CliError')
}

/** Every file under `.torq/` as text, to look for a secret that must never be written. */
function torqFiles(root: string): string {
  const out: string[] = []
  for (const name of readdirSync(join(root, '.torq'), { recursive: true }) as string[]) {
    const path = join(root, '.torq', name)
    if (!statSync(path).isFile() || name.endsWith('.db') || name.includes('objects/')) continue
    out.push(readFileSync(path, 'utf8'))
  }
  return out.join('\n')
}

// ---- prepare ---------------------------------------------------------------------------------------------------------

test('prepare makes K2 and the statements, stages the bundle, and changes nothing on Cloudflare', async () => {
  const f = await setup()
  const out = (await f.run(['move', 'prepare'])).join('\n')
  const paths = movePaths(f.root)

  const k2 = readFileSync(paths.k2Pub, 'utf8').trim()
  expect(k2.split(':')[0]).not.toBe(f.k1.keyId)
  expect(out).toContain(`new server key K2 (${k2.split(':')[0]})`)
  expect(out).toContain(`K1 is ${f.k1.keyId}`)
  const env = readFileSync(paths.dockerEnv, 'utf8')
  expect(env).toContain('TORQ_CHECKS=0')
  expect(env).toContain('TORQ_SERVER_KEY_CURRENT=A')
  expect(env).toContain('TORQ_CONSOLE_DOMAIN=console.torq.example.com')

  const statements = JSON.parse(readFileSync(paths.statements(f.appId), 'utf8')) as {
    k2: { seq: number }
    abort: { seq: number }
  }
  expect(statements.abort.seq).toBe(statements.k2.seq + 1)
  expect(statements.k2.seq).toBeGreaterThan(1_700_000_000)

  // The objects, staged beside the database.
  expect(readdirSync(paths.objects)).toContain(sha(f.bundle))
  // Nothing was deployed, deleted or uploaded.
  expect(f.world.events).toEqual([])
  expect(f.cloud.uploads).toEqual([])
  expect(f.cloud.cf).toEqual([])
  expect((await readState(f.root))?.cutoverAt).toBeNull()
  expect(statSync(paths.state).mode & 0o777).toBe(0o600)
})

test('prepare prompts for the R2 key id then its secret, and writes neither', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  expect(f.prompts).toEqual(['R2 access key id (read-only token): ', 'R2 secret access key: '])
  expect(f.r2Opened).toEqual([
    { accessKeyId: R2_KEY, secretAccessKey: R2_SECRET, bucket: `${(await readTorqConfig(f.root)).workerName}-bundles` },
  ])
  expect(f.secrets).toEqual([R2_KEY, R2_SECRET])
  expect(torqFiles(f.root)).not.toContain(R2_SECRET)
  expect(torqFiles(f.root)).not.toContain(R2_KEY)
  expect(f.lines.join('\n')).not.toContain(R2_SECRET)
})

test('a move without a terminal does not send the person to torq login', async () => {
  const f = await setup()
  await expect(f.run(['move', 'prepare'], [])).rejects.toThrow('Run this command in a terminal')
})

test('a move without a terminal says how to give the account id', async () => {
  const f = await setup()
  await expect(f.run(['move', 'prepare'], [], undefined, {})).rejects.toThrow(
    'Pass --account-id or set CLOUDFLARE_ACCOUNT_ID instead',
  )
})

test("a second prepare keeps K2 and the Docker folder's other secrets", async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  const first = readFileSync(movePaths(f.root).dockerEnv, 'utf8')
  const k2 = readFileSync(movePaths(f.root).k2Pub, 'utf8')
  const out = (await f.run(['move', 'prepare'])).join('\n')
  expect(out).toContain('Kept the new server key K2')
  expect(readFileSync(movePaths(f.root).k2Pub, 'utf8')).toBe(k2)
  expect(readFileSync(movePaths(f.root).dockerEnv, 'utf8')).toBe(first)
})

test('prepare refuses a workers.dev server and a Docker target, and writes nothing', async () => {
  const dev = await setup({ server: 'https://torq.someone.workers.dev' })
  expect(await failure(dev.run(['move', 'prepare']))).toContain('workers.dev address')
  expect(existsSync(join(dev.root, '.torq/move'))).toBe(false)

  const docker = await setup()
  const config = await readTorqConfig(docker.root)
  await writeTorqConfig(docker.root, { ...config, target: 'docker' })
  expect(await failure(docker.run(['move', 'prepare']))).toContain('"target": "docker"')
  expect(existsSync(join(docker.root, '.torq/move'))).toBe(false)

  const running = await setup()
  running.world.target = 'docker'
  expect(await failure(running.run(['move', 'prepare']))).toContain('already runs on Docker')
})

test('prepare refuses an active ramp, a version mismatch and a missing wrangler.jsonc', async () => {
  const ramp = await setup({ rampActive: true })
  expect(await failure(ramp.run(['move', 'prepare']))).toContain('a ramp is running')

  const old = await setup({ version: '0.0.1' })
  expect(await failure(old.run(['move', 'prepare']))).toContain('must be one version')

  const bare = await setup()
  await Bun.write(join(bare.root, '.torq/server/wrangler.jsonc'), '')
  await Bun.$`rm ${join(bare.root, '.torq/server/wrangler.jsonc')}`
  expect(await failure(bare.run(['move', 'prepare']))).toContain('.torq/server/wrangler.jsonc is missing')
  expect(existsSync(join(bare.root, '.torq/move'))).toBe(false)
})

test("prepare refuses when .torq/server-key.pub is not the server's current key", async () => {
  const f = await setup()
  await writeServerKeyPub(f.root, await makeServerKey())
  expect(await failure(f.run(['move', 'prepare']))).toContain('is not the current server key')
})

test('prepare refuses while moving mode is on, from this checkout or another', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  const state = await readState(f.root)
  await writeState(f.root, { ...(state as NonNullable<typeof state>), movingSince: NOW.toISOString() })
  expect(await failure(f.run(['move', 'prepare']))).toContain('moving mode')
  const other = await setup()
  other.world.moving = true
  expect(await failure(other.run(['move', 'prepare']))).toContain('in moving mode already')
})

test('prepare leaves out an app that has no signed-answer build, and lists the others', async () => {
  const none = await setup({ signedBuild: false })
  const out = (await none.run(['move', 'prepare'])).join('\n')
  expect(out).toContain('has no signed-answer build, so it needs no statement')
  expect(existsSync(movePaths(none.root).statements(none.appId))).toBe(false)

  const two = await setup({ otherApp: true })
  const printed = (await two.run(['move', 'prepare'])).join('\n')
  expect(printed).toContain('torq move sign')
  expect(printed).toContain('other-app  ->  .torq/move/statements/other-app.json')
})

// ---- sign ------------------------------------------------------------------------------------------------------------

test('sign writes both statements for another checkout, and prints the K2 key id', async () => {
  const f = await setup({ otherApp: true })
  await f.run(['move', 'prepare'])
  const input = JSON.parse(readFileSync(movePaths(f.root).signInput, 'utf8')) as { apps: { appId: string }[] }
  expect(input.apps.map((app) => app.appId).sort()).toEqual([f.appId, 'other-app'].sort())

  // The other app's own checkout: the same release key, so the stored statement's signer matches.
  const config = await readTorqConfig(f.root)
  await writeTorqConfig(f.root, { ...config, appId: 'other-app' })
  const out = (await f.run(['move', 'sign', '.torq/move/sign-input.json', '--out', 'other.json'])).join('\n')
  const k2 = readFileSync(movePaths(f.root).k2Pub, 'utf8').trim().split(':')[0]
  expect(out).toContain(`new server key ${k2}`)
  const signed = JSON.parse(readFileSync(join(f.root, 'other.json'), 'utf8')) as {
    appId: string
    k2: { seq: number }
    abort: { seq: number }
  }
  expect(signed.appId).toBe('other-app')
  expect(signed.abort.seq).toBe(signed.k2.seq + 1)
  expect(out).toContain(`"minStatementSeq": ${signed.k2.seq}`)
  // `sign` does not change torq.json.
  expect((await readTorqConfig(f.root)).minStatementSeq).toBe(config.minStatementSeq)
})

test('sign refuses an app that is not in the input, a wrong server and an unknown version', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  const path = movePaths(f.root).signInput
  const input = JSON.parse(readFileSync(path, 'utf8')) as { apps: { appId: string }[]; server: string }
  await writeFile(path, JSON.stringify({ ...input, apps: [] }))
  expect(await failure(f.run(['move', 'sign', '.torq/move/sign-input.json']))).toContain('is not in the input file')
  await writeFile(path, JSON.stringify({ ...input, server: 'https://elsewhere.example.com' }))
  expect(await failure(f.run(['move', 'sign', '.torq/move/sign-input.json']))).toContain(
    "this checkout's torq.json says",
  )
  await writeFile(path, JSON.stringify({ ...input, version: 2 }))
  expect(await failure(f.run(['move', 'sign', '.torq/move/sign-input.json']))).toContain('version 2')
})

test('sign refuses a rotated release key unless --new-statement-key', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  const path = movePaths(f.root).signInput
  const input = JSON.parse(readFileSync(path, 'utf8')) as { apps: { appId: string; signerKeyId: string | null }[] }
  await writeFile(
    path,
    JSON.stringify({ ...input, apps: input.apps.map((app) => ({ ...app, signerKeyId: 'deadbeef' })) }),
  )
  expect(await failure(f.run(['move', 'sign', '.torq/move/sign-input.json']))).toContain('--new-statement-key')
  await f.run(['move', 'sign', '.torq/move/sign-input.json', '--new-statement-key', '--out', 'signed.json'])
  expect(existsSync(join(f.root, 'signed.json'))).toBe(true)
})

// ---- export ----------------------------------------------------------------------------------------------------------

async function exported(options: SetupOptions = {}): Promise<Fixture> {
  const f = await setup(options)
  await f.run(['move', 'prepare'])
  await f.run(['move', 'export'])
  return f
}

test('export starts moving mode, builds a checked torq.db and prints the copy commands', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  const out = (await f.run(['move', 'export'])).join('\n')
  const paths = movePaths(f.root)

  expect(f.world.events).toEqual(['deploy server moving=true', 'deploy console moving=true'])
  expect(out).toContain('Checked the schema, integrity, 1 stored files and 1 signed launches')
  expect(out).toContain('rsync -a --files-from=.torq/move/new-objects.txt')
  expect(out).toContain('--host-checked')
  expect((await readState(f.root))?.movingSince).toBe(NOW.toISOString())
  expect((await readState(f.root))?.exportedAt).toBe(NOW.toISOString())

  // The folder that goes to the host holds torq.db and objects, and no files a started server leaves.
  expect(readdirSync(paths.data).sort()).toEqual(['objects', 'torq.db'])
  // Not read-only: torq.db is in WAL mode, and a reader makes its shared-memory file.
  const db = new Database(paths.db)
  const statement = db.query('SELECT key_id, seq FROM server_statements WHERE app_id = ?').get(f.appId) as {
    key_id: string
    seq: number
  }
  const k2 = readFileSync(paths.k2Pub, 'utf8').trim().split(':')[0] as string
  expect(statement.key_id).toBe(k2)
  expect(statement.seq).toBeGreaterThan(1_700_000_000)
  // D1 is the truth for the counters, so a later insert goes above the exported ids.
  const counters = new Map(
    (db.query('SELECT name, seq FROM sqlite_sequence').all() as { name: string; seq: number }[]).map((c) => [
      c.name,
      c.seq,
    ]),
  )
  const d1Counters = f.world.d1.query('SELECT name, seq FROM sqlite_sequence').all() as { name: string; seq: number }[]
  expect(d1Counters.length).toBeGreaterThan(0)
  // The import itself writes an audit row, so a counter can be higher than D1's, never lower.
  for (const { name, seq } of d1Counters) expect(counters.get(name)).toBeGreaterThanOrEqual(seq)
  expect(counters.get('d1_migrations')).toBe(d1Counters.find((c) => c.name === 'd1_migrations')?.seq)
  db.close()
  expect(existsSync(join(paths.dir, 'scratch'))).toBe(false)
})

test('export waits for both Workers, the settle time and the end of a check pass', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  const slept: number[] = []
  f.deps.sleep = async (ms) => void slept.push(ms)
  f.world.unfinishedChecks = 1
  expect(await failure(f.run(['move', 'export']))).toContain(
    'check pass that began before moving mode has not finished',
  )
  expect(slept).toContain(30_000)
  expect(existsSync(movePaths(f.root).db)).toBe(false)
})

test('export asks the R2 prompts again, and a rerun cleans up and succeeds', async () => {
  const f = await exported()
  const first = readFileSync(movePaths(f.root).db)
  expect(f.prompts.slice(-2)).toEqual(['R2 access key id (read-only token): ', 'R2 secret access key: '])
  await f.run(['move', 'export'])
  expect(existsSync(movePaths(f.root).db)).toBe(true)
  expect(first.length).toBeGreaterThan(0)
  expect(readdirSync(movePaths(f.root).data).sort()).toEqual(['objects', 'torq.db'])
})

test('export refuses before anything changes when another app has no statements file', async () => {
  const f = await setup({ otherApp: true })
  await f.run(['move', 'prepare'])
  expect(await failure(f.run(['move', 'export']))).toContain('no statements file for other-app')
  expect(f.world.events).toEqual([])
})

test('export refuses a ramp that is stepping now', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  insertRamp(f.world.d1, f.appId)
  expect(await failure(f.run(['move', 'export']))).toContain('a ramp is running')
  expect(f.world.events).toEqual([])
})

test('export stops and keeps no torq.db when the dump does not load', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  f.world.dumpOverride = 'CREATE TABLE x (a); INSERT INTO nothing VALUES (1);'
  expect(await failure(f.run(['move', 'export']))).toContain('loading the D1 dump failed, and no torq.db was kept')
  expect(existsSync(movePaths(f.root).db)).toBe(false)
})

test('export never shows the presigned link wrangler prints, on success or on a failed export', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  f.world.exportError = `d1 export failed: could not reach ${PRESIGNED} (timed out)`
  const message = await failure(f.run(['move', 'export']))
  expect(message).toContain('d1 export failed')
  expect(message).toContain('timed out')
  expect(message).not.toContain('X-Amz-Signature')
  expect(message).not.toContain('dumps.r2.example')
  expect(existsSync(movePaths(f.root).db)).toBe(false)
  f.world.exportError = null
  await f.run(['move', 'export'])
  const shown = f.lines.join('\n')
  expect(shown).not.toContain('X-Amz-Signature')
  expect(shown).not.toContain('dumps.r2.example')
  expect(f.secrets.join('\n')).not.toContain('X-Amz-Signature')
})

test('export says how long the D1 export takes, from the database size', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  const lines = await f.run(['move', 'export'])
  const line = lines.find((l) => l.startsWith('Exporting D1')) as string
  expect(line).toMatch(/The database is \d+ MB, so it takes about \d+ seconds\./)
  expect(line).toContain('not shown')
})

test('export stops when a sqlite_sequence counter in torq.db is behind D1', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  const wrangler = f.deps.run
  f.deps.run = async (args, options) => {
    const result = await wrangler(args, options)
    if (args[1] === 'export') {
      const path = args[args.indexOf('--output') + 1] as string
      // A dump that lost the counters: a later insert would give an old id out again.
      await writeFile(path, (await readFile(path, 'utf8')).replace(/^INSERT INTO "sqlite_sequence".*$/gm, ''))
    }
    return result
  }
  expect(await failure(f.run(['move', 'export']))).toContain('sqlite_sequence')
  expect(existsSync(movePaths(f.root).db)).toBe(false)
})

test('export refuses an empty dump and a dump that makes a _cf_ table', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  f.world.dumpOverride = ''
  expect(await failure(f.run(['move', 'export']))).toContain('wrote no dump')
  f.world.dumpOverride = 'CREATE TABLE _cf_KV (key TEXT);'
  expect(await failure(f.run(['move', 'export']))).toContain('_cf_')
  expect(existsSync(movePaths(f.root).db)).toBe(false)
})

test("export ignores D1's own _cf_ tables when it compares row counts", async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  // D1 has a table of its own that no dump carries.
  f.world.d1.exec('CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB)')
  f.world.d1.exec("INSERT INTO _cf_KV VALUES ('a', X'00')")
  const rows = f.world.d1.query("SELECT name FROM sqlite_schema WHERE name LIKE '_cf_%'").all()
  expect(rows.length).toBeGreaterThan(0)
  // The dump leaves it out, as D1's export does, and the comparison does not list it.
  const wrangler = f.deps.run
  f.deps.run = async (args, options) => {
    if (args[1] === 'export') {
      const result = await wrangler(args, options)
      const path = args[args.indexOf('--output') + 1] as string
      const text = (await readFile(path, 'utf8'))
        .replace(/CREATE TABLE _cf_KV[^;]*;\n?/g, '')
        .replace(/INSERT INTO "_cf_KV"[^;]*;\n?/g, '')
      await writeFile(path, text)
      return result
    }
    return wrangler(args, options)
  }
  await f.run(['move', 'export'])
  expect(existsSync(movePaths(f.root).db)).toBe(true)
})

test('export stops when a table loses rows in the dump', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  f.world.dropFromDump = ['binaries']
  const message = await failure(f.run(['move', 'export']))
  expect(message).toContain('the row counts of D1 and torq.db differ')
  expect(message).toContain('binaries: D1 has 2, torq.db has 0')
})

test("export stops when a live release's bundle is missing from R2, or its hash differs", async () => {
  const missing = await setup()
  await missing.run(['move', 'prepare'])
  missing.bucket.delete(sha(missing.bundle))
  await rm(join(movePaths(missing.root).objects, sha(missing.bundle)))
  expect(await failure(missing.run(['move', 'export']))).toContain('is missing from the objects or its hash differs')

  const wrong = await setup()
  await wrong.run(['move', 'prepare'])
  await writeFile(join(movePaths(wrong.root).objects, sha(wrong.bundle)), 'tampered')
  expect(await failure(wrong.run(['move', 'export']))).toContain('is missing from the objects or its hash differs')
})

test('export refuses a signed build gained after prepare that has no statements file', async () => {
  const f = await setup({ signedBuild: false })
  await f.run(['move', 'prepare'])
  f.world.d1.exec(`UPDATE binaries SET signed_answers = 1`)
  const message = await failure(f.run(['move', 'export']))
  expect(message).toContain(`${f.appId} has a signed-answer build that gained after`)
  expect(existsSync(movePaths(f.root).db)).toBe(false)
})

test('export refuses a statement the server will not take, and one signed with a different key', async () => {
  const stale = await setup()
  await stale.run(['move', 'prepare'])
  // A statement above the frozen row's seq is needed: put a higher one in D1 after `prepare`.
  stale.world.d1.exec(`UPDATE server_statements SET seq = ${4_000_000_000}`)
  expect(await failure(stale.run(['move', 'export']))).toContain('the server refused the statement')

  const changed = await setup()
  await changed.run(['move', 'prepare'])
  changed.world.d1.exec(
    `UPDATE server_statements SET signature = 'deadbeef.' || substr(signature, instr(signature, '.') + 1)`,
  )
  expect(await failure(changed.run(['move', 'export']))).toContain('Builds that trust only the first would reject K2')
  await changed.run(['move', 'export', '--new-statement-key'])
  expect(existsSync(movePaths(changed.root).db)).toBe(true)
})

test('export refuses a statement that names another key than K2, and one with a bad release signature', async () => {
  const wrongKey = await setup()
  await wrongKey.run(['move', 'prepare'])
  const path = movePaths(wrongKey.root).statements(wrongKey.appId)
  const file = JSON.parse(readFileSync(path, 'utf8')) as { k2: unknown; abort: { seq: number } }
  // The abort statement names K1: put in K2's place it names the wrong key.
  await writeFile(path, JSON.stringify({ ...file, k2: file.abort, abort: { ...file.abort, seq: file.abort.seq + 1 } }))
  expect(await failure(wrongKey.run(['move', 'export']))).toContain('names a key other than K2')

  const forged = await setup()
  await forged.run(['move', 'prepare'])
  const forgedPath = movePaths(forged.root).statements(forged.appId)
  const parsed = JSON.parse(readFileSync(forgedPath, 'utf8')) as { k2: { statement: { signature: string } } }
  const signature = parsed.k2.statement.signature
  parsed.k2.statement.signature = `${signature.slice(0, signature.indexOf('.') + 1)}${'A'.repeat(86)}`
  await writeFile(forgedPath, JSON.stringify(parsed))
  expect(await failure(forged.run(['move', 'export']))).toContain('release signature')
  expect(existsSync(join(movePaths(forged.root).dir, 'scratch'))).toBe(false)
})

// ---- cutover ---------------------------------------------------------------------------------------------------------

const cutover = (f: Fixture, extra: string[] = []) =>
  f.run(['move', 'cutover', '--ip', '203.0.113.7', '--ipv6', '2001:db8::7', '--host-checked', ...extra], [CF_TOKEN])

test('cutover refuses without an export, without --host-checked and with a bad address', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  expect(await failure(cutover(f))).toContain('run `torq move export` first')
  const e = await exported()
  expect(await failure(e.run(['move', 'cutover', '--ip', '203.0.113.7'], [CF_TOKEN]))).toContain('--host-checked')
  expect(await failure(e.run(['move', 'cutover', '--ip', 'nope', '--host-checked'], [CF_TOKEN]))).toContain(
    '--ip must be an IPv4',
  )
  expect(await failure(e.run(['move', 'cutover', '--host-checked'], [CF_TOKEN]))).toContain("give the host's address")
  expect(e.cloud.cf).toEqual([])
  expect(e.world.events.filter((event) => event.startsWith('delete'))).toEqual([])
})

test('cutover detaches the domains, makes the records, deletes the Workers and switches this checkout', async () => {
  const f = await exported()
  const config = await readTorqConfig(f.root)
  const out = (await cutover(f)).join('\n')

  expect(f.cloud.domains).toEqual([])
  expect(f.cloud.dns.map((r) => `${r.type} ${r.name} ${r.content}`).sort()).toEqual([
    'A console.torq.example.com 203.0.113.7',
    'A torq.example.com 203.0.113.7',
    'AAAA console.torq.example.com 2001:db8::7',
    'AAAA torq.example.com 2001:db8::7',
  ])
  // The console Worker goes first: it holds a service binding to the device Worker.
  expect(f.world.events.filter((event) => event.startsWith('delete'))).toEqual(['delete console', 'delete server'])
  expect(f.cloud.cfTokens.every((token) => token === CF_TOKEN)).toBe(true)

  const state = await readState(f.root)
  expect(state?.cutoverAt).toBe(NOW.toISOString())
  expect(
    Object.values(state?.dns ?? {})
      .flatMap((pair) => [pair.a, pair.aaaa])
      .every((id) => typeof id === 'string'),
  ).toBe(true)

  // torq.json, the key file and the Docker folder, as a later `torq deploy` expects them.
  const after = await readTorqConfig(f.root)
  expect(after.target).toBe('docker')
  const statements = JSON.parse(readFileSync(movePaths(f.root).statements(f.appId), 'utf8')) as { k2: { seq: number } }
  expect(after.minStatementSeq).toBe(statements.k2.seq)
  expect(after.minStatementSeq).not.toBe(config.minStatementSeq)
  const k2 = readFileSync(movePaths(f.root).k2Pub, 'utf8').trim()
  expect((await readServerKeyPub(f.root))?.line).toBe(k2)
  expect(readFileSync(movePaths(f.root).k1Pub, 'utf8').trim()).toBe(f.k1.line)
  const env = readFileSync(join(f.root, '.torq/docker/.env'), 'utf8')
  expect(env).not.toContain('TORQ_CHECKS')
  expect(statSync(join(f.root, '.torq/docker/.env')).mode & 0o777).toBe(0o600)
  expect(readFileSync(join(f.root, '.torq/docker/Caddyfile'), 'utf8')).toContain('{$TORQ_CONSOLE_DOMAIN}')
  expect(out).toContain('The Workers are deleted')
  expect(out).toContain('docker compose up -d caddy')
  expect(torqFiles(f.root)).not.toContain(CF_TOKEN)
  expect(f.lines.join('\n')).not.toContain(CF_TOKEN)

  // `torq deploy` on Docker accepts the key pair and keeps the console host.
  const made = makeContext(f.root, {}, undefined, undefined)
  await runDockerDeploy(made.ctx, {})
  expect(readFileSync(join(f.root, '.torq/docker/.env'), 'utf8')).toContain(
    'TORQ_CONSOLE_DOMAIN=console.torq.example.com',
  )
  expect((await readTorqConfig(f.root)).console).toBe(CONSOLE)
})

test('cutover waits for DNS to resolve, and stops after a failed wait so a rerun goes on', async () => {
  const f = await exported()
  f.world.resolveFailures = 1000
  expect(await failure(cutover(f))).toContain('does not resolve to the host yet')
  const mid = await readState(f.root)
  expect(mid?.detachedAt).not.toBeNull()
  expect(mid?.cutoverAt).toBeNull()
  const detachCalls = f.cloud.cf.filter((call) => call.startsWith('DELETE /accounts')).length
  expect(detachCalls).toBe(2)
  expect(f.world.events.filter((event) => event.startsWith('delete'))).toEqual([])

  // Resolution works now: the rerun makes no second detach and no second record.
  f.world.resolveFailures = 0
  await cutover(f)
  expect(f.cloud.cf.filter((call) => call.startsWith('DELETE /accounts')).length).toBe(detachCalls)
  expect(f.cloud.dns).toHaveLength(4)
  expect((await readState(f.root))?.cutoverAt).toBe(NOW.toISOString())
})

test('cutover refuses a zone that does not hold both names, and a Cloudflare record left after the detach', async () => {
  const f = await exported()
  f.cloud.zones.length = 0
  f.cloud.zones.push({ id: 'zone-2', name: 'other.com' })
  expect(await failure(cutover(f))).toContain('no Cloudflare zone for torq.example.com')
  expect(f.cloud.domains).toHaveLength(2)

  const left = await exported()
  left.cloud.dns.push({ id: 'old', zone: 'zone-1', type: 'AAAA', name: 'torq.example.com', content: '100::1' })
  expect(await failure(cutover(left))).toContain('still holds a DNS record for torq.example.com')
})

test('cutover waits for the Custom Domain record that goes a few seconds after the detach', async () => {
  const f = await exported()
  f.cloud.dns.push({ id: 'old', zone: 'zone-1', type: 'AAAA', name: 'torq.example.com', content: '100::1' })
  const slept: number[] = []
  f.deps.sleep = async (ms) => {
    slept.push(ms)
    const at = f.cloud.dns.findIndex((record) => record.id === 'old')
    if (at >= 0) f.cloud.dns.splice(at, 1)
  }
  await cutover(f)
  expect(slept).toContain(5000)
  expect(f.cloud.dns.some((record) => record.id === 'old')).toBe(false)
  expect((await readState(f.root))?.cutoverAt).toBe(NOW.toISOString())
})

test('a second cutover after a finished one only finishes the local writes', async () => {
  const f = await exported()
  await cutover(f)
  const records = f.cloud.dns.length
  await cutover(f)
  expect(f.cloud.dns).toHaveLength(records)
  expect((await readTorqConfig(f.root)).target).toBe('docker')
})

// ---- abort -----------------------------------------------------------------------------------------------------------

test('abort before the detach only redeploys without moving mode', async () => {
  const f = await exported()
  f.world.events.length = 0
  const out = (await f.run(['move', 'abort'], [CF_TOKEN])).join('\n')
  expect(f.world.events).toEqual(['deploy server moving=false', 'deploy console moving=false'])
  expect(f.cloud.cf).toEqual([])
  expect(f.cloud.uploads).toEqual([])
  expect(out).toContain('The move is aborted')
  const state = await readState(f.root)
  expect(state?.movingSince).toBeNull()
  expect(state?.exportedAt).toBeNull()
  expect((await readTorqConfig(f.root)).target).toBeUndefined()
})

test('abort with nothing to undo says so and changes nothing', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  const out = (await f.run(['move', 'abort'])).join('\n')
  expect(out).toContain('there is nothing to undo')
  expect(f.world.events).toEqual([])
})

test("abort after the detach removes the records, redeploys, and certifies K1 with a seq above K2's", async () => {
  const f = await exported()
  f.world.resolveFailures = 1000
  await failure(cutover(f))
  // The detach happened and the records exist, but the Workers still stand.
  expect(f.cloud.dns.length).toBe(4)
  f.world.events.length = 0
  f.cloud.cf.length = 0
  const out = (await f.run(['move', 'abort'], [CF_TOKEN])).join('\n')

  expect(f.cloud.dns).toEqual([])
  expect(f.cloud.cf.filter((call) => call.startsWith('DELETE /zones'))).toHaveLength(4)
  expect(f.world.events).toEqual(['deploy server moving=false', 'deploy console moving=false'])
  const statements = JSON.parse(readFileSync(movePaths(f.root).statements(f.appId), 'utf8')) as {
    k2: { seq: number }
    abort: { seq: number; statement: { statement: string } }
  }
  const uploaded = f.cloud.uploads.at(-1)
  expect(uploaded?.statement).toBe(statements.abort.statement.statement)
  expect(f.cloud.statements.get(f.appId)?.seq).toBe(statements.k2.seq + 1)
  expect(out).toContain(`Certified ${f.appId} for K1 again (seq ${statements.k2.seq + 1})`)
  const state = await readState(f.root)
  expect(state?.detachedAt).toBeNull()
  expect(state?.movingSince).toBeNull()
  expect((await readTorqConfig(f.root)).target).toBeUndefined()
})

test('abort that fails at the certify step is finished by a second run', async () => {
  const f = await exported()
  f.world.resolveFailures = 1000
  await failure(cutover(f))
  // The first run stops when the server will not take the statement.
  f.cloud.device.set('TORQ_SERVER_KEY_CURRENT', 'B')
  expect(await failure(f.run(['move', 'abort'], [CF_TOKEN]))).toContain('names a key other than the current one')
  // The records and the Workers were handled before that step, and the state still says the detach happened.
  expect(f.cloud.dns).toEqual([])
  expect((await readState(f.root))?.detachedAt).not.toBeNull()
  f.cloud.device.set('TORQ_SERVER_KEY_CURRENT', 'A')
  await f.run(['move', 'abort'], [CF_TOKEN])
  expect((await readState(f.root))?.detachedAt).toBeNull()
  expect(f.cloud.dns).toEqual([])
})

test('abort refuses after cut-over: the Workers are gone', async () => {
  const f = await exported()
  await cutover(f)
  expect(await failure(f.run(['move', 'abort'], [CF_TOKEN]))).toContain('nothing to abort')
})

// ---- finish ----------------------------------------------------------------------------------------------------------

test('finish prints the commands that delete D1 and R2, after the 7-day window or with --now', async () => {
  const f = await exported()
  await cutover(f)
  expect(await failure(f.run(['move', 'finish'], [], false))).toContain(
    'rollback window runs until 2026-12-26T10:00:00.000Z',
  )
  const name = (await readTorqConfig(f.root)).workerName
  const out = (await f.run(['move', 'finish', '--now'], [], false)).join('\n')
  expect(out).toContain(`wrangler d1 delete ${name}`)
  expect(out).toContain(`wrangler r2 bucket delete ${name}-bundles`)
  expect(out).toContain('.torq/move/ stays')
  expect(existsSync(movePaths(f.root).dir)).toBe(true)
  // Asked again, and told yes, it deletes the folder that holds the database and K2.
  await f.run(['move', 'finish', '--now'], [], true)
  expect(existsSync(movePaths(f.root).dir)).toBe(false)
})

test('finish refuses a server that was not cut over', async () => {
  const f = await exported()
  expect(await failure(f.run(['move', 'finish', '--now'], [], false))).toContain('was not cut over')
})

// ---- the other commands' plumbing -------------------------------------------------------------------------------------

test('every command needs a state file but prepare and sign', async () => {
  const f = await setup()
  for (const sub of ['export', 'cutover', 'abort', 'finish']) {
    expect(await failure(f.run(['move', sub, '--ip', '203.0.113.7'].slice(0, sub === 'cutover' ? 4 : 2)))).toContain(
      'torq move prepare',
    )
  }
})

test("an AdminApi call to a server in moving mode shows the server's sentence", async () => {
  const api = new AdminApi('https://torq.example.com', 'token', (async () =>
    Response.json(
      { error: 'moving', message: 'This server is moving to Docker; try again after cut-over' },
      { status: 503 },
    )) as unknown as typeof fetch)
  expect(await failure(api.serverStatements())).toContain('This server is moving to Docker')
})

test('the state file is versioned and no run leaves a typed secret behind', async () => {
  const f = await exported()
  await cutover(f)
  const text = readFileSync(movePaths(f.root).state, 'utf8')
  expect((JSON.parse(text) as { version: number }).version).toBe(1)
  for (const secret of [R2_KEY, R2_SECRET, CF_TOKEN]) {
    expect(torqFiles(f.root)).not.toContain(secret)
    expect(f.lines.join('\n')).not.toContain(secret)
  }
})

// ---- review fixes ----------------------------------------------------------------------------------------------------

test('abort after the detach redeploys although the name answers nothing, and although a resolver still says Docker', async () => {
  const f = await exported()
  f.world.resolveFailures = 1000
  await failure(cutover(f))
  // The detach happened and the records exist: nothing serves the name, so its health cannot be read.
  expect(f.cloud.domains).toEqual([])
  await expect(readHealth(makeContext(f.root).ctx, SERVER)).rejects.toThrow()
  await f.run(['move', 'abort'], [CF_TOKEN])
  expect(f.world.events.slice(-2)).toEqual(['deploy server moving=false', 'deploy console moving=false'])
  expect(f.cloud.domains).toHaveLength(2)

  // A cached A record makes health answer as Docker: that is not a reason to refuse either.
  const stale = await exported()
  stale.world.resolveFailures = 1000
  await failure(cutover(stale))
  stale.world.target = 'docker'
  stale.cloud.host = { serverKey: 'abcd1234:AAAA', statements: [] }
  await stale.run(['move', 'abort'], [CF_TOKEN])
  expect(stale.world.target as string).toBe('cloudflare')
  expect((await readState(stale.root))?.detachedAt).toBeNull()
})

test('abort before the detach still refuses an address that answers as Docker', async () => {
  const f = await exported()
  f.world.target = 'docker'
  expect(await failure(f.run(['move', 'abort'], [CF_TOKEN]))).toContain('runs on Docker')
})

test('cutover keeps the Workers when the host reports another key than K2, or an older statement', async () => {
  const wrong = await exported()
  wrong.world.hostKey = 'abcd1234:AAAA'
  expect(await failure(cutover(wrong))).toContain('instead of K2')
  expect(wrong.world.events.filter((event) => event.startsWith('delete'))).toEqual([])
  expect((await readState(wrong.root))?.cutoverAt).toBeNull()
  expect((await readTorqConfig(wrong.root)).target).toBeUndefined()
  // The owner fixes the host and runs it again: the detach is not repeated and the move finishes.
  wrong.world.hostKey = null
  await cutover(wrong)
  expect((await readState(wrong.root))?.cutoverAt).toBe(NOW.toISOString())

  const old = await exported()
  old.world.hostSeqShift = -1
  const message = await failure(cutover(old))
  expect(message).toContain(`statement for ${old.appId}`)
  expect(message).toContain('not the one `export` imported')
  expect(old.world.events.filter((event) => event.startsWith('delete'))).toEqual([])
  expect((await readState(old.root))?.cutoverAt).toBeNull()
})

test('cutover detaches with the path the spike confirmed', async () => {
  const f = await exported()
  await cutover(f)
  expect(f.cloud.cf).toContain(`DELETE /accounts/${ACCOUNT}/workers/domains/dom-1`)
  expect(f.cloud.cf).toContain(`DELETE /accounts/${ACCOUNT}/workers/domains/dom-2`)
})

test('a failed export leaves no torq.db and no exportedAt, so cutover refuses it', async () => {
  const f = await exported()
  expect((await readState(f.root))?.exportedAt).not.toBeNull()
  // Row counts differ on the second run, after the dump loaded.
  f.world.dropFromDump = ['binaries']
  await failure(f.run(['move', 'export']))
  expect((await readState(f.root))?.exportedAt).toBeNull()
  expect(existsSync(movePaths(f.root).db)).toBe(false)
  expect(await failure(cutover(f))).toContain('run `torq move export` first')

  // A statement the server refuses, after the load and the counts passed.
  const stale = await setup()
  await stale.run(['move', 'prepare'])
  stale.world.d1.exec(`UPDATE server_statements SET seq = ${4_000_000_000}`)
  await failure(stale.run(['move', 'export']))
  expect(existsSync(movePaths(stale.root).db)).toBe(false)

  // A verification failure: a bundle whose bytes changed on disk.
  const wrong = await setup()
  await wrong.run(['move', 'prepare'])
  await writeFile(join(movePaths(wrong.root).objects, sha(wrong.bundle)), 'tampered')
  await failure(wrong.run(['move', 'export']))
  expect(existsSync(movePaths(wrong.root).db)).toBe(false)
  expect(existsSync(`${movePaths(wrong.root).db}-wal`)).toBe(false)
})

test('export refuses once the Custom Domains were detached', async () => {
  const f = await exported()
  f.world.resolveFailures = 1000
  await failure(cutover(f))
  expect(await failure(f.run(['move', 'export']))).toContain('Custom Domains were detached')
})

test('export starts its in-process server on 127.0.0.1 only', async () => {
  const f = await exported()
  expect(f.started.length).toBeGreaterThan(1)
  expect(f.started.every((config) => config.hostname === '127.0.0.1')).toBe(true)
})

test('a normal deploy refuses a server in moving mode, with or without --force', async () => {
  const f = await setup()
  f.world.moving = true
  const root = f.root
  const made = makeContext(root)
  const ctx = {
    ...made.ctx,
    fetch: cloudFetch(f.cloud, { health: () => Response.json({ ok: true, version: 'test', schema, moving: true }) }),
  }
  const server = f.deps.server
  for (const options of [{ domain: 'torq.example.com' }, { domain: 'torq.example.com', force: true }]) {
    const message = await failure(runDeploy(ctx, { run: f.deps.run, server }, options))
    expect(message).toContain('is in moving mode')
    expect(message).toContain('torq move abort')
  }
  expect(f.world.events).toEqual([])
})

test('export copies only torq.db and the objects that are new since prepare', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  const staged = readFileSync(movePaths(f.root).stagedAtPrepare, 'utf8').trim().split('\n')
  expect(staged).toEqual([sha(f.bundle)])
  // A map arrives in R2 while the move is being prepared.
  const map = new TextEncoder().encode('gzip bytes')
  f.bucket.set(`maps/rel-1/${sha(map)}`, map)
  const out = (await f.run(['move', 'export'])).join('\n')
  expect(readFileSync(movePaths(f.root).newObjects, 'utf8')).toBe(
    `maps/rel-1/${sha(map)}\nmaps/rel-1/${sha(map)}.meta.json\n`,
  )
  expect(out).toContain('2 stored files are new since `prepare`')
  expect(out).toContain('--files-from=.torq/move/new-objects.txt')
  // Not the whole folder again.
  expect(out).not.toContain('docker compose cp data/.')
  expect(out).toContain('docker compose cp - torq:/data/')
})

test('an object deleted from R2 since prepare leaves the staged folder', async () => {
  const f = await setup()
  const extra = new TextEncoder().encode('later removed')
  f.bucket.set(sha(extra), extra)
  await f.run(['move', 'prepare'])
  expect(readdirSync(movePaths(f.root).objects)).toContain(sha(extra))
  f.bucket.delete(sha(extra))
  const out = (await f.run(['move', 'prepare'])).join('\n')
  expect(readdirSync(movePaths(f.root).objects)).not.toContain(sha(extra))
  expect(out).toContain('1 removed from the folder')
})

test('cutover changes only TORQ_CHECKS on the host: it does not copy .env over it', async () => {
  const f = await exported()
  const out = (await cutover(f)).join('\n')
  expect(out).toContain("sed -i '/^TORQ_CHECKS=/d' .env")
  expect(out).not.toContain('scp')
  expect(out).not.toContain('compose.yaml')
})

test('sign takes an absolute --out and an absolute input path', async () => {
  const f = await setup()
  await f.run(['move', 'prepare'])
  const out = join(await mkdtemp(join(tmpdir(), 'torq-sign-')), 'signed.json')
  await f.run(['move', 'sign', movePaths(f.root).signInput, '--out', out])
  expect(existsSync(out)).toBe(true)
  expect(existsSync(join(f.root, out))).toBe(false)
})

test('a signed build gained after prepare says to abort before preparing again', async () => {
  const f = await setup({ signedBuild: false })
  await f.run(['move', 'prepare'])
  f.world.d1.exec(`UPDATE binaries SET signed_answers = 1`)
  expect(await failure(f.run(['move', 'export']))).toContain('Run `torq move abort`, then `torq move prepare`')
})
