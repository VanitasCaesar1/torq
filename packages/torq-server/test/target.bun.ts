// The Bun target (see `target.ts`). `bun-preload.ts` puts this module in place of `target.ts`.
//
// It starts the Docker entry in this process, on a temporary folder: `start()` from `bun.ts` migrates a SQLite file,
// builds the same bindings the image runs with (D1 over SQLite, R2 over a folder, in-memory limits, the console's
// files) and returns them. The tests then call the handlers with those bindings, as they do on Cloudflare, so a test
// controls the client address and the origin. The HTTP server, routing and the client IP rule have their own tests in
// `test-bun/`.
//
// The test-only bindings are added here: `DEVICE` and `DEVICE_OLD` stand in for the service binding (the image has none),
// `SINK` records every outbound `fetch` (the global `fetch` is replaced by the recorder, as `outboundService` does on
// Cloudflare), and `DB_UPGRADE` is a second, empty database. `BUNDLES` is the image's own folder adapter: a stored
// object's body is the open file's stream, as it is in the image. A test that checks only a status leaves that stream
// unread, and Bun refuses a file closed by garbage collection, so `call` and `consoleCall` cancel what a test left
// unread when the test ends, as a client that hangs up would.
//
// Run it with `--isolate` (see `bun-preload.ts`): each test file then gets its own global, so it starts its own server
// on its own empty folder, as each Workers test file starts on a migrated, empty database.
import { afterEach } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { createD1 } from '../src/adapters/d1-sqlite'
import { readMigrations } from '../src/adapters/migrate'
import { start } from '../src/bun'
import consoleWorker from '../src/console'
import deviceWorker from '../src/index'
import type { CallOverrides, TestEnv, TestMigration } from './target-types'

export type { CallOverrides, TestEnv, TestMigration } from './target-types'

/** Where the suite runs, as `GET /v1/dash/me` reports it in `deployment.target`. */
export const TARGET: 'cloudflare' | 'docker' = 'docker'

const MIGRATIONS = new URL('../migrations', import.meta.url).pathname
// A fixed page, as the console Worker's tests use (`wrangler.console.test.jsonc`): no dashboard build is needed.
const ASSETS = new URL('./assets', import.meta.url).pathname

/** The base the device handlers see in every request. */
const DEVICE_ORIGIN = 'https://torq.test'

const dataDir = mkdtempSync(join(tmpdir(), 'torq-target-'))
process.on('exit', () => rmSync(dataDir, { recursive: true, force: true }))

const server = await start({
  publicUrl: DEVICE_ORIGIN,
  // The values of `wrangler.test.jsonc` and `vitest.config.ts`.
  adminToken: 'test-token',
  authSecret: 'test-auth-secret',
  // Not a real key. The email tests look for it in every answer, row and log line.
  resendKey: 're_test_0123456789abcdefghijklmnopqrstuv',
  dataDir,
  port: 0,
  trustProxy: false,
  dev: false,
  migrationsDir: MIGRATIONS,
  consoleDir: ASSETS,
  timer: false,
  log: () => undefined,
})

// The recorder `sink-worker.ts` is on Cloudflare. A path `/status/<code>` is answered with that status.
interface Recorded {
  url: string
  method: string
  headers: Record<string, string>
  body: string
}
const recorded: Recorded[] = []

/** The request a `fetch(input, init)` call describes. */
function toRequest(input: RequestInfo | URL, init?: RequestInit): Request {
  if (typeof input === 'string') return new Request(input, init)
  return input instanceof URL ? new Request(input.href, init) : new Request(input, init)
}

async function sinkFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = toRequest(input, init)
  const url = new URL(request.url)
  if (url.hostname === 'sink' && url.pathname === '/requests') return Response.json(recorded.splice(0, recorded.length))
  recorded.push({
    url: request.url,
    method: request.method,
    headers: Object.fromEntries(request.headers),
    body: await request.text(),
  })
  const status = /^\/status\/(\d{3})$/.exec(url.pathname)
  return status
    ? new Response('refused', { status: Number(status[1]), headers: { location: 'https://elsewhere.example/' } })
    : new Response('ok')
}
globalThis.fetch = Object.assign(sinkFetch, { preconnect: () => undefined }) as typeof fetch

const migrations: TestMigration[] = readMigrations(MIGRATIONS).map((m) => ({ name: m.name, queries: [m.sql] }))

const upgrade = new Database(':memory:')
const raw = new WeakMap<object, Database>()
const upgradeDb = createD1(upgrade)
raw.set(upgradeDb, upgrade)

/**
 * `server.env` is the object both handlers get, and the tests spread and read it, so it stays one object for the whole
 * run: the test-only bindings are added to it, and `reset()` swaps the limits in place.
 */
export const env = Object.assign(server.env, {
  DEVICE: {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => deviceWorker.fetch(toRequest(input, init), server.env),
  },
  DEVICE_OLD: { fetch: () => Promise.resolve(Response.json({ ok: true, version: '0.4.1' })) },
  SINK: { fetch: sinkFetch },
  TEST_MIGRATIONS: migrations,
  DB_UPGRADE: upgradeDb,
}) as unknown as TestEnv
// Alerts go through the global `fetch`, which is the recorder, so the webhook guard (tested in `test-bun/`) is out.
delete env.ALERT_FETCH

const answered: Response[] = []

async function track(response: Promise<Response>): Promise<Response> {
  const settled = await response
  answered.push(settled)
  return settled
}

afterEach(async () => {
  for (const response of answered.splice(0)) {
    if (response.body && !response.body.locked) await response.body.cancel().catch(() => undefined)
  }
})

export function call(path: string, init: RequestInit = {}, overrides: CallOverrides = {}): Promise<Response> {
  return track(deviceWorker.fetch(new Request(`${DEVICE_ORIGIN}${path}`, init), { ...env, ...overrides } as never))
}

export function consoleCall(
  path: string,
  init: RequestInit = {},
  overrides: CallOverrides = {},
  base = 'https://console.test',
): Promise<Response> {
  return track(consoleWorker.fetch(new Request(`${base}${path}`, init), { ...env, ...overrides } as never))
}

export function runScheduled(at: Date): Promise<void> {
  return server.tick(at)
}

export async function applyMigrations(db: D1Database, steps: TestMigration[]): Promise<void> {
  const handle = raw.get(db)
  if (!handle) throw new Error('applyMigrations takes DB_UPGRADE')
  handle.exec('CREATE TABLE IF NOT EXISTS d1_migrations (name TEXT PRIMARY KEY)')
  const done = new Set(
    handle
      .query<{ name: string }, []>('SELECT name FROM d1_migrations')
      .all()
      .map((row) => row.name),
  )
  for (const step of steps) {
    if (done.has(step.name)) continue
    handle.transaction(() => {
      for (const query of step.queries) handle.exec(query)
      handle.query('INSERT INTO d1_migrations (name) VALUES (?)').run(step.name)
    })()
  }
}

/** The keys in `BUNDLES` that start with `prefix`: the files under `objects/`, without the adapter's own. */
export async function listKeys(prefix: string): Promise<string[]> {
  const root = join(dataDir, 'objects')
  let names: string[]
  try {
    names = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(root, join(entry.parentPath, entry.name)))
  } catch {
    return []
  }
  return names.filter((name) => name.startsWith(prefix) && !name.endsWith('.meta.json') && !/(^|\/)\.tmp-/.test(name))
}

let second: Database | undefined

/** Runs SQL statements, such as DDL, that the adapter's `DB` doesn't take: D1's `exec` on Cloudflare, a second SQLite connection here. */
export async function exec(sql: string): Promise<void> {
  second ??= new Database(join(dataDir, 'torq.db'))
  second.exec('PRAGMA busy_timeout = 5000')
  second.exec(sql)
}
