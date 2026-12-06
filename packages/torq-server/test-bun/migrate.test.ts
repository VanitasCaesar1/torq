import { Database } from 'bun:sqlite'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { BACKUPS_KEPT, MigrationError, migrate, readMigrations } from '../src/adapters/migrate'
import { MIGRATIONS, cleanup, tempDir } from './helpers'

function open(folder: string): Database {
  const db = new Database(join(folder, 'torq.db'), { create: true })
  cleanup(() => db.close())
  return db
}

/** A migrations folder with the given files, `0001_a.sql` and so on. */
function folderWith(files: Record<string, string>): string {
  const folder = tempDir()
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(folder, name), sql)
  return folder
}

describe('migrate', () => {
  test('applies every shipped migration to a new database, with no backup', () => {
    const data = tempDir()
    const db = open(data)
    const known = readMigrations(MIGRATIONS)
    const result = migrate(db, { migrations: MIGRATIONS, backups: join(data, 'backups') })
    expect(result.applied).toEqual(known.map((migration) => migration.name))
    expect(result.backup).toBeNull()
    expect(result.schema).toBe(known.at(-1)?.number as number)
    expect(readdirSync(data)).not.toContain('backups')
  })

  test('a second run changes nothing', () => {
    const data = tempDir()
    const db = open(data)
    migrate(db, { migrations: MIGRATIONS, backups: join(data, 'backups') })
    const again = migrate(db, { migrations: MIGRATIONS, backups: join(data, 'backups') })
    expect(again.applied).toEqual([])
    expect(again.backup).toBeNull()
  })

  test('records its work in D1’s own d1_migrations table', () => {
    const data = tempDir()
    const db = open(data)
    migrate(db, { migrations: MIGRATIONS, backups: join(data, 'backups') })
    const names = (db.query('SELECT name FROM d1_migrations ORDER BY id').all() as { name: string }[]).map(
      (row) => row.name,
    )
    expect(names[0]).toBe('0001_init.sql')
    expect(names).toHaveLength(readMigrations(MIGRATIONS).length)
  })

  test('backs up an existing database before it applies a new migration', () => {
    const data = tempDir()
    const db = open(data)
    const first = folderWith({ '0001_a.sql': 'CREATE TABLE a (x INTEGER); INSERT INTO a VALUES (7);' })
    migrate(db, { migrations: first, backups: join(data, 'backups') })
    const second = folderWith({
      '0001_a.sql': 'CREATE TABLE a (x INTEGER); INSERT INTO a VALUES (7);',
      '0002_b.sql': 'CREATE TABLE b (y INTEGER);',
    })
    const logs: string[] = []
    const result = migrate(db, { migrations: second, backups: join(data, 'backups'), log: (line) => logs.push(line) })
    expect(result.applied).toEqual(['0002_b.sql'])
    expect(result.backup).toMatch(/torq-1-\d{8}T\d{9}Z\.db$/)
    // The copy is the database as it was: it has table a with its row and no table b.
    const copy = new Database(result.backup as string, { readonly: true })
    expect(copy.query('SELECT x FROM a').all()).toEqual([{ x: 7 }])
    expect(copy.query("SELECT name FROM sqlite_master WHERE name = 'b'").all()).toEqual([])
    copy.close()
    expect(logs.some((line) => line.startsWith('backed up the database to '))).toBe(true)
  })

  test('a migration that fails leaves none of the pending ones applied', () => {
    const data = tempDir()
    const db = open(data)
    migrate(db, {
      migrations: folderWith({ '0001_a.sql': 'CREATE TABLE a (x INTEGER);' }),
      backups: join(data, 'backups'),
    })
    const broken = folderWith({
      '0001_a.sql': 'CREATE TABLE a (x INTEGER);',
      '0002_b.sql': 'CREATE TABLE b (y INTEGER);',
      '0003_c.sql': 'THIS IS NOT SQL;',
    })
    expect(() => migrate(db, { migrations: broken, backups: join(data, 'backups') })).toThrow()
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'b'").all()).toEqual([])
    expect(db.query('SELECT name FROM d1_migrations').all()).toEqual([{ name: '0001_a.sql' }])
  })

  test('refuses a database written by a newer Torq and touches nothing', () => {
    const data = tempDir()
    const db = open(data)
    migrate(db, {
      migrations: folderWith({
        '0001_a.sql': 'CREATE TABLE a (x INTEGER);',
        '0002_future.sql': 'CREATE TABLE f (y INTEGER);',
      }),
      backups: join(data, 'backups'),
    })
    const older = folderWith({
      '0001_a.sql': 'CREATE TABLE a (x INTEGER);',
      '0003_new.sql': 'CREATE TABLE n (z INTEGER);',
    })
    expect(() => migrate(db, { migrations: older, backups: join(data, 'backups') })).toThrow(MigrationError)
    expect(() => migrate(db, { migrations: older, backups: join(data, 'backups') })).toThrow('0002_future.sql')
    expect(readdirSync(data)).not.toContain('backups')
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'n'").all()).toEqual([])
  })

  test(`keeps ${BACKUPS_KEPT} backups and leaves a file it did not write`, () => {
    const data = tempDir()
    const db = open(data)
    const backups = join(data, 'backups')
    mkdirSync(backups)
    writeFileSync(join(backups, 'manual.db'), 'mine')
    const files: Record<string, string> = { '0001_a.sql': 'CREATE TABLE a (x INTEGER);' }
    migrate(db, { migrations: folderWith(files), backups })
    for (let n = 2; n <= BACKUPS_KEPT + 4; n++) {
      files[`${String(n).padStart(4, '0')}_t${n}.sql`] = `CREATE TABLE t${n} (x INTEGER);`
      // A distinct clock per run, so the backup names differ and sort in order.
      migrate(db, { migrations: folderWith(files), backups, now: () => new Date(Date.UTC(2026, 11, 5, 9, n)) })
    }
    const names = readdirSync(backups).sort()
    expect(names.filter((name) => name.startsWith('torq-'))).toHaveLength(BACKUPS_KEPT)
    expect(names).toContain('manual.db')
    // The newest ones stayed: the last run backed up schema BACKUPS_KEPT + 3.
    expect(names.some((name) => name.startsWith(`torq-${BACKUPS_KEPT + 3}-`))).toBe(true)
  })

  test('an empty migrations folder is an error', () => {
    expect(() => readMigrations(tempDir())).toThrow('no migrations found')
  })
})
