// The seam between the server tests and what runs them. The tests import `env`, `call`, `consoleCall`, `runScheduled`
// and `applyMigrations` from here and never from `cloudflare:*`, so the same suite runs on both targets:
//
//   Cloudflare   vitest in the Workers runtime (this file). `env` is the Workers' bindings: D1, R2, rate limit bindings.
//   Bun          `bun test` with `test/bun-preload.ts`, which swaps this file for `target.bun.ts`. `env` is what `bun.ts`
//                builds over SQLite and a folder, as the Docker image runs it.
//
// Tests that only make sense on Cloudflare live in `test/cloudflare-only/`, which the Bun run skips.
import { applyD1Migrations, createScheduledController } from 'cloudflare:test'
import { env as workersEnv } from 'cloudflare:workers'
import consoleWorker from '../src/console'
import deviceWorker from '../src/index'
import type { CallOverrides, TestEnv, TestMigration } from './target-types'

export type { CallOverrides, TestEnv, TestMigration } from './target-types'

export const env: TestEnv = workersEnv

/** Where the suite runs, as `GET /v1/dash/me` reports it in `deployment.target`. */
export const TARGET: 'cloudflare' | 'docker' = 'cloudflare'

/** The base the device handlers see in every request. */
const DEVICE_ORIGIN = 'https://torq.test'

/** A request to the device handlers, as they receive it from Cloudflare. `overrides` replace bindings for this call only. */
export function call(path: string, init: RequestInit = {}, overrides: CallOverrides = {}): Promise<Response> {
  return deviceWorker.fetch(new Request(`${DEVICE_ORIGIN}${path}`, init), { ...env, ...overrides } as never)
}

/** A request to the console handlers. `overrides` replace bindings for this call only; `base` is the origin it names. */
export function consoleCall(
  path: string,
  init: RequestInit = {},
  overrides: CallOverrides = {},
  base = 'https://console.test',
): Promise<Response> {
  return consoleWorker.fetch(new Request(`${base}${path}`, init), { ...env, ...overrides } as never)
}

/** The 15-minute trigger at `at`: Cloudflare's cron here, the timer's pass on Bun. `overrides` replace bindings for this run only. */
export async function runScheduled(at: Date, overrides: CallOverrides = {}): Promise<void> {
  await consoleWorker.scheduled(createScheduledController({ scheduledTime: at, cron: '*/15 * * * *' }), {
    ...env,
    ...overrides,
  } as never)
}

/** Applies the migrations `db` has not seen yet, in order, and records them. */
export function applyMigrations(db: D1Database, migrations: TestMigration[]): Promise<void> {
  return applyD1Migrations(db, migrations)
}

/** The keys in `BUNDLES` that start with `prefix`. */
export async function listKeys(prefix: string): Promise<string[]> {
  const keys: string[] = []
  let cursor: string | undefined
  do {
    const page = await env.BUNDLES.list({ prefix, cursor })
    keys.push(...page.objects.map((object) => object.key))
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return keys
}

/** Runs SQL statements, such as DDL, that the adapter's `DB` doesn't take: D1's `exec` here, a second SQLite connection on Bun. */
export async function exec(sql: string): Promise<void> {
  await env.DB.exec(sql)
}
