import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import { createD1 } from '../src/adapters/d1-sqlite'

let db: Database
let d1: D1Database

beforeEach(() => {
  db = new Database(':memory:')
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, data BLOB, flag INTEGER)')
  d1 = createD1(db)
})

describe('d1-sqlite', () => {
  test('first, all and run answer as D1 does', async () => {
    const run = await d1.prepare('INSERT INTO t (name) VALUES (?)').bind('a').run()
    expect(run.success).toBe(true)
    expect(run.meta.changes).toBe(1)
    expect(run.meta.last_row_id).toBe(1)
    expect(run.meta.changed_db).toBe(true)
    expect(await d1.prepare('SELECT name FROM t WHERE id = ?').bind(1).first<string>('name')).toBe('a')
    expect(await d1.prepare('SELECT name FROM t WHERE id = ?').bind(9).first()).toBeNull()
    const all = await d1.prepare('SELECT * FROM t').all<{ name: string }>()
    expect(all.results.map((row) => row.name)).toEqual(['a'])
  })

  test('a SELECT after a write reports no changes', async () => {
    await d1.prepare('INSERT INTO t (name) VALUES (?)').bind('a').run()
    const select = await d1.prepare('SELECT * FROM t').all()
    expect(select.meta.changes).toBe(0)
    expect(select.meta.changed_db).toBe(false)
    const noop = await d1.prepare('UPDATE t SET name = ? WHERE id = ?').bind('b', 99).run()
    expect(noop.meta.changes).toBe(0)
  })

  test('first(column) names a column that is not there as an error', async () => {
    await d1.prepare('INSERT INTO t (name) VALUES (?)').bind('a').run()
    await expect(d1.prepare('SELECT name FROM t').first('nope')).rejects.toThrow('No such column: nope')
  })

  test('binds booleans as 0 and 1, and refuses undefined', async () => {
    await d1.prepare('INSERT INTO t (name, flag) VALUES (?, ?)').bind('a', true).run()
    expect(await d1.prepare('SELECT flag FROM t').first<number>('flag')).toBe(1)
    expect(() => d1.prepare('SELECT ?').bind(undefined as never)).toThrow('D1_TYPE_ERROR')
  })

  test('a BLOB comes back as an array of byte values', async () => {
    await d1
      .prepare('INSERT INTO t (name, data) VALUES (?, ?)')
      .bind('a', new Uint8Array([1, 2, 255]).buffer)
      .run()
    expect(await d1.prepare('SELECT data FROM t').first<number[]>('data')).toEqual([1, 2, 255])
  })

  test('batch runs every statement, each with its own meta', async () => {
    const results = await d1.batch([
      d1.prepare('INSERT INTO t (name) VALUES (?)').bind('a'),
      d1.prepare('INSERT INTO t (name) VALUES (?)').bind('b'),
      d1.prepare('SELECT count(*) AS n FROM t'),
    ])
    expect(results.map((result) => result.meta.changes)).toEqual([1, 1, 0])
    expect(results[2]?.results).toEqual([{ n: 2 }])
  })

  test('a failing statement rolls the whole batch back', async () => {
    await d1.prepare('INSERT INTO t (name) VALUES (?)').bind('a').run()
    await expect(
      d1.batch([
        d1.prepare('INSERT INTO t (name) VALUES (?)').bind('b'),
        d1.prepare('INSERT INTO t (name) VALUES (?)').bind('a'),
      ]),
    ).rejects.toThrow()
    expect((await d1.prepare('SELECT count(*) AS n FROM t').first<{ n: number }>())?.n).toBe(1)
  })

  test('the parts of D1 the server never calls refuse', async () => {
    await expect(d1.exec('SELECT 1')).rejects.toThrow('not part of the adapter')
    expect(() => d1.withSession()).toThrow('not part of the adapter')
  })
})
