import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DUMP_LOAD, dumpBatches, exportEstimate, redactUrls } from '../src/commands/move-d1'

async function dumpFile(text: string): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), 'torq-dump-')), 'dump.sql')
  await writeFile(path, text)
  return path
}

async function batchesOf(path: string): Promise<string[]> {
  const out: string[] = []
  for await (const batch of dumpBatches(path)) out.push(batch)
  return out
}

const DUMP = `PRAGMA defer_foreign_keys=TRUE;
-- it's a comment with an apostrophe
CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL);
CREATE TABLE log (note_id INTEGER, line TEXT);
INSERT INTO notes (body) VALUES ('first;
second line; it''s "quoted";
-- not a comment, still the string');
INSERT INTO notes (body) VALUES ('plain');
CREATE TRIGGER notes_log AFTER INSERT ON notes
BEGIN
  INSERT INTO log (note_id, line) VALUES (new.id, 'added');
  INSERT INTO log (note_id, line) VALUES (new.id, 'again');
END;
INSERT INTO notes (body) VALUES ('after the trigger');
CREATE INDEX notes_body ON notes (body);
`

test('the dump is split at statement ends only: strings with ; and newlines, comments and triggers stay whole', async () => {
  const path = await dumpFile(DUMP)
  const batches = await batchesOf(path)
  const db = new Database(':memory:')
  for (const batch of batches) db.exec(batch)
  const notes = db.query('SELECT body FROM notes ORDER BY id').all() as { body: string }[]
  expect(notes.map((note) => note.body)).toEqual([
    `first;\nsecond line; it's "quoted";\n-- not a comment, still the string`,
    'plain',
    'after the trigger',
  ])
  // The trigger ran for the two inserts made after it only.
  expect((db.query('SELECT count(*) AS n FROM log').get() as { n: number }).n).toBe(2)
  expect((db.query("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'notes_body'").get() as { n: number }).n).toBe(
    1,
  )
})

test('batches are cut at the size limit, between statements, and a file with CRLF lines loads the same', async () => {
  const before = DUMP_LOAD.batchBytes
  DUMP_LOAD.batchBytes = 60
  try {
    const rows = Array.from({ length: 30 }, (_, i) => `INSERT INTO t VALUES (${i}, '${'x'.repeat(40)}');`)
    const text = `CREATE TABLE t (a INTEGER, b TEXT);\n${rows.join('\n')}\n`
    const batches = await batchesOf(await dumpFile(text))
    expect(batches.length).toBeGreaterThan(10)
    // No batch is much more than the limit: the file is never one string.
    expect(Math.max(...batches.map((batch) => batch.length))).toBeLessThan(200)
    const db = new Database(':memory:')
    for (const batch of batches) db.exec(batch)
    expect((db.query('SELECT count(*) AS n FROM t').get() as { n: number }).n).toBe(30)

    const crlf = await batchesOf(await dumpFile(text.replaceAll('\n', '\r\n')))
    const other = new Database(':memory:')
    for (const batch of crlf) other.exec(batch)
    expect((other.query('SELECT count(*) AS n FROM t').get() as { n: number }).n).toBe(30)
  } finally {
    DUMP_LOAD.batchBytes = before
  }
})

test('a _cf_ table stops the load before anything after it is executed', async () => {
  const path = await dumpFile(
    'CREATE TABLE a (x);\nCREATE TABLE IF NOT EXISTS "_cf_KV" (k TEXT);\nINSERT INTO a VALUES (1);\n',
  )
  await expect(batchesOf(path)).rejects.toThrow(/_cf_/)
})

test('a last statement with no closing semicolon is passed on', async () => {
  const batches = await batchesOf(await dumpFile('CREATE TABLE a (x);\nINSERT INTO a VALUES (1)'))
  const db = new Database(':memory:')
  for (const batch of batches) db.exec(batch)
  expect((db.query('SELECT count(*) AS n FROM a').get() as { n: number }).n).toBe(1)
})

test("D1's own format loads: a PRAGMA first, sqlite_sequence set again, and triggers on one line", async () => {
  const text = [
    'PRAGMA defer_foreign_keys=TRUE;',
    'CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT);',
    'CREATE TABLE log (note_id INTEGER, line TEXT);',
    'INSERT INTO "notes" ("id","body") VALUES(1,\'a\');',
    'DELETE FROM sqlite_sequence;',
    'INSERT INTO "sqlite_sequence" ("name","seq") VALUES(\'notes\',7);',
    'CREATE INDEX notes_body ON notes (body);',
    "CREATE TRIGGER notes_log AFTER INSERT ON notes BEGIN INSERT INTO log (note_id, line) VALUES (new.id, 'END;'); END;",
    'CREATE TRIGGER notes_gone AFTER DELETE ON notes BEGIN DELETE FROM log WHERE note_id = old.id; END;',
    'CREATE TABLE after_triggers (x);',
    '',
  ].join('\n')
  // With a limit of one byte every statement is its own batch: a trigger that did not close would swallow the rest.
  const before = DUMP_LOAD.batchBytes
  DUMP_LOAD.batchBytes = 1
  const batches = await batchesOf(await dumpFile(text)).finally(() => {
    DUMP_LOAD.batchBytes = before
  })
  expect(batches).toHaveLength(10)
  const db = new Database(':memory:')
  db.exec('BEGIN')
  for (const batch of batches) db.exec(batch)
  db.exec('COMMIT')
  expect(db.query("SELECT seq FROM sqlite_sequence WHERE name = 'notes'").get()).toEqual({ seq: 7 })
  // Both triggers and the table after them exist: a one-line trigger does not swallow what follows.
  const names = (db.query('SELECT name FROM sqlite_schema ORDER BY name').all() as { name: string }[]).map(
    (r) => r.name,
  )
  expect(names).toEqual(expect.arrayContaining(['notes_log', 'notes_gone', 'after_triggers', 'notes_body']))
  // The next id continues from D1's counter.
  db.exec("INSERT INTO notes (body) VALUES ('b')")
  expect(db.query('SELECT max(id) AS id FROM notes').get()).toEqual({ id: 8 })
})

test('redactUrls removes every link, and the export estimate follows 8 seconds plus 0.85 seconds per MB', () => {
  expect(redactUrls('failed: https://dumps.r2.example/x.sql?X-Amz-Signature=abc (see more)')).toBe(
    'failed: <link removed> (see more)',
  )
  expect(redactUrls('no link here')).toBe('no link here')
  expect(exportEstimate(1024 * 1024)).toBe('about 10 seconds')
  expect(exportEstimate(288 * 1024 * 1024)).toBe('about 4 minutes')
  expect(exportEstimate(1024 * 1024 * 1024)).toBe('about 15 minutes')
})
