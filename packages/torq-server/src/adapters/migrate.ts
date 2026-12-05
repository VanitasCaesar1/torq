// Migrations at start (dashboard.md, "Docker"): read what is applied, back up, apply what is pending in one transaction,
// and refuse a database that is ahead of this image.
import type { Database } from 'bun:sqlite'
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

/** How many backups `backups/` keeps. */
export const BACKUPS_KEPT = 5

/** D1's own table, so a database moves between D1 and this adapter with its history intact. */
const TABLE = `CREATE TABLE IF NOT EXISTS d1_migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE,
  applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
)`

const FILE = /^(\d+)_.+\.sql$/
const BACKUP = /^torq-(\d+)-(\d{8}T\d{9}Z)\.db$/

export interface Migration {
  name: string
  number: number
  sql: string
}

export interface MigrateOptions {
  /** The folder with `0001_init.sql` and the rest. */
  migrations: string
  /** Where `torq-<schema>-<timestamp>.db` goes. Created if missing. */
  backups: string
  now?: () => Date
  log?: (line: string) => void
}

export interface MigrateResult {
  applied: string[]
  backup: string | null
  /** The highest migration number now applied. */
  schema: number
}

export class MigrationError extends Error {}

export function readMigrations(folder: string): Migration[] {
  const found = readdirSync(folder)
    .map((name) => ({ name, number: Number(FILE.exec(name)?.[1] ?? Number.NaN) }))
    .filter((file) => !Number.isNaN(file.number))
    .sort((a, b) => a.number - b.number)
  if (found.length === 0) throw new MigrationError(`no migrations found in ${folder}`)
  return found.map((file) => ({ ...file, sql: readFileSync(join(folder, file.name), 'utf8') }))
}

const numberOf = (name: string) => Number(FILE.exec(name)?.[1] ?? 0)

/** `20261205T093000123Z`: an ISO time with no punctuation, so it sorts as text and is safe in a file name. */
const stamp = (date: Date) => date.toISOString().replace(/[-:.]/g, '')

function backup(db: Database, options: MigrateOptions, schema: number): string {
  mkdirSync(options.backups, { recursive: true })
  const file = join(options.backups, `torq-${schema}-${stamp((options.now ?? (() => new Date()))())}.db`)
  // `VACUUM INTO` writes a consistent copy, even with the database open and in WAL mode. It takes a name that is a
  // value, so a bound parameter does the quoting, and it refuses a file that already exists.
  db.query('VACUUM INTO ?').run(file)
  // Only files this function names are ever removed: a `manual.db` an operator put here stays.
  const mine = readdirSync(options.backups)
    .filter((name) => BACKUP.test(name))
    .sort((a, b) => (BACKUP.exec(b)?.[2] ?? '').localeCompare(BACKUP.exec(a)?.[2] ?? ''))
  for (const old of mine.slice(BACKUPS_KEPT)) rmSync(join(options.backups, old), { force: true })
  return file
}

export function migrate(db: Database, options: MigrateOptions): MigrateResult {
  const log = options.log ?? (() => undefined)
  const known = readMigrations(options.migrations)
  db.exec(TABLE)
  const applied = db.query('SELECT name FROM d1_migrations ORDER BY id').all() as { name: string }[]
  const appliedNames = new Set(applied.map((row) => row.name))

  // 4. A database with a migration this image does not have was written by a newer Torq. Running older code on it
  // could damage it, so nothing is touched, not even a backup.
  const knownNames = new Set(known.map((migration) => migration.name))
  const unknown = [...appliedNames].filter((name) => !knownNames.has(name))
  if (unknown.length > 0) {
    throw new MigrationError(
      `the database has ${unknown.length === 1 ? 'a migration' : 'migrations'} this version of Torq does not know ` +
        `(${unknown.join(', ')}). It was written by a newer version. Run that version, or restore a backup from ` +
        `the backups folder.`,
    )
  }

  const pending = known.filter((migration) => !appliedNames.has(migration.name))
  const current = Math.max(0, ...applied.map((row) => numberOf(row.name)))
  if (pending.length === 0) return { applied: [], backup: null, schema: current }

  // 2. A copy of the database as it is. A new database has nothing to lose, so it gets none.
  const saved = applied.length > 0 ? backup(db, options, current) : null
  if (saved) log(`backed up the database to ${saved}`)

  // 3. Every pending migration and its record, or none of them.
  const insert = db.query('INSERT INTO d1_migrations (name) VALUES (?)')
  db.transaction(() => {
    for (const migration of pending) {
      db.exec(migration.sql)
      insert.run(migration.name)
    }
  }).immediate()
  for (const migration of pending) log(`applied migration ${migration.name}`)
  return {
    applied: pending.map((migration) => migration.name),
    backup: saved,
    schema: Math.max(current, pending.at(-1)?.number ?? 0),
  }
}
