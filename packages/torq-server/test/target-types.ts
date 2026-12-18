// Types both targets share. This file imports nothing from `cloudflare:*` or `bun:*`.
import type { ConsoleEnv, DeviceEnv } from '../src/env'

/** Bindings a call replaces for itself only, such as `{ TORQ_MOVING: '1' }`. */
export type CallOverrides = Partial<TestEnv>

export interface TestMigration {
  name: string
  queries: string[]
}

/** The bindings the tests read: every binding of both handlers, and the test-only ones. */
export interface TestEnv extends ConsoleEnv, DeviceEnv {
  /** The device handlers, as a service binding. */
  DEVICE: Fetcher
  /** The migrations, to upgrade `DB_UPGRADE` step by step. */
  TEST_MIGRATIONS: TestMigration[]
  /** A second database that only `migrations.test.ts` touches. */
  DB_UPGRADE: D1Database
  /** Answers `/v1/health` as a v4.1 device handler does, with no `schema`. */
  DEVICE_OLD: Fetcher
  /** Records every outbound `fetch` of the handlers. `GET http://sink/requests` returns and clears the record. */
  SINK: Fetcher
}
