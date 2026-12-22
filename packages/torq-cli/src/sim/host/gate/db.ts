// The gate's database, `gate.db` (docs/designs/sim-host.md, "The database"). The gate and `torq-sim token` open it at
// the same time, so it is in WAL mode and a writer waits for the other. `user_version` counts the migrations.
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const MIGRATIONS: string[][] = [
  [
    `CREATE TABLE tokens (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK (kind IN ('person','agent','session')),
      hash BLOB NOT NULL UNIQUE, session TEXT, parent INTEGER REFERENCES tokens(id), created_at INTEGER NOT NULL,
      expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER
    ) STRICT`,
    `CREATE TABLE sessions (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL, slot TEXT, boot TEXT UNIQUE, token INTEGER NOT NULL,
      start_order TEXT NOT NULL, created_at INTEGER NOT NULL, claimed_at INTEGER, ended_at INTEGER,
      ended_by TEXT, message TEXT, result TEXT, bytes INTEGER NOT NULL
    ) STRICT`,
  ],
  [
    `CREATE TABLE links (
      hash BLOB PRIMARY KEY, session TEXT NOT NULL, opens INTEGER NOT NULL, created_by INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, used_at INTEGER
    ) STRICT`,
    `CREATE TABLE views (
      id TEXT PRIMARY KEY, hash BLOB NOT NULL UNIQUE, session TEXT NOT NULL, link BLOB NOT NULL, token INTEGER NOT NULL,
      opens INTEGER NOT NULL, expires_at INTEGER NOT NULL
    ) STRICT`,
  ],
]

export function openDatabase(dataDir: string): Database {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const db = new Database(join(dataDir, 'gate.db'), { create: true })
  db.run('PRAGMA busy_timeout = 5000')
  db.run('PRAGMA journal_mode = WAL')
  // Immediate, so two programs that start together don't both run a migration.
  db.transaction(() => {
    const { user_version: done } = db.query('PRAGMA user_version').get() as { user_version: number }
    for (const statements of MIGRATIONS.slice(done)) for (const statement of statements) db.run(statement)
    if (done < MIGRATIONS.length) db.run(`PRAGMA user_version = ${MIGRATIONS.length}`)
  }).immediate()
  return db
}
