// What `torq move` does with the D1 database (move-to-docker.md, PR M2, "Reads while moving" and "The dump"). Moving
// mode refuses the admin API, so reads go to D1 through `wrangler d1 execute`, with the SQL below, all read-only. The
// dump is `wrangler d1 export`, loaded into a `torq.db` with `bun:sqlite`.
import { Database } from 'bun:sqlite'
import { rm, stat } from 'node:fs/promises'
import { CliError } from '../errors'
import type { WranglerRunner } from './deploy'
import { movePaths } from './move-files'

/** Wrangler prints a presigned link to the whole dump (valid for an hour). No such link may reach a message of ours. */
export const redactUrls = (text: string): string => text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<link removed>')

/** Runs one read-only statement on the remote D1 database, from the device Worker's folder (binding `DB`). */
export async function d1Query<T = Record<string, unknown>>(
  run: WranglerRunner,
  serverDir: string,
  sql: string,
): Promise<T[]> {
  const result = await run(['d1', 'execute', 'DB', '--remote', '--json', '--command', sql], { cwd: serverDir })
  if (result.code !== 0) {
    throw new CliError(`d1 execute failed:\n${redactUrls((result.stderr || result.stdout).trim())}`)
  }
  // Wrangler may print a banner before the JSON array.
  const start = result.stdout.indexOf('[')
  try {
    const entries = JSON.parse(start < 0 ? result.stdout : result.stdout.slice(start)) as { results?: T[] }[]
    return entries.flatMap((entry) => entry.results ?? [])
  } catch {
    throw new CliError(`d1 execute --json did not return JSON:\n${redactUrls(result.stdout.trim()).slice(0, 300)}`)
  }
}

/** The database's size in bytes, from the `meta` of a read (`[0].meta.size_after`); null when D1 does not say. */
export async function d1Size(run: WranglerRunner, serverDir: string): Promise<number | null> {
  try {
    const result = await run(['d1', 'execute', 'DB', '--remote', '--json', '--command', 'SELECT 1'], { cwd: serverDir })
    if (result.code !== 0) return null
    const start = result.stdout.indexOf('[')
    const entries = JSON.parse(result.stdout.slice(start)) as { meta?: { size_after?: number } }[]
    const size = entries[0]?.meta?.size_after
    return typeof size === 'number' && size > 0 ? size : null
  } catch {
    return null
  }
}

/**
 * How long `wrangler d1 export` takes: about 8 seconds, plus 0.85 seconds per MB of database (spike, 2026-12-19: 288 MB
 * took 256 seconds; blobs come out as hex, so the dump is about twice the database).
 */
export function exportEstimate(bytes: number): string {
  const seconds = 8 + 0.85 * (bytes / (1024 * 1024))
  if (seconds < 90) return `about ${Math.max(10, Math.round(seconds / 10) * 10)} seconds`
  return `about ${Math.round(seconds / 60)} minutes`
}

/** (a) Active ramps: a `held` ramp and a paused release wait (`checks/ramp.ts:171`), so they are not listed. */
export const ACTIVE_RAMPS_SQL =
  "SELECT p.release_id, p.app_id, p.platform, p.channel FROM ramps p JOIN releases r ON r.id = p.release_id WHERE p.state = 'active' AND r.paused = 0"

/** The releases whose ramp is stepping now. `prepare` and `export` refuse on any. */
export async function activeRamps(run: WranglerRunner, serverDir: string): Promise<string[]> {
  const rows = await d1Query<{ release_id: string; app_id: string; platform: string; channel: string }>(
    run,
    serverDir,
    ACTIVE_RAMPS_SQL,
  )
  return rows.map((row) => `${row.app_id} ${row.platform} ${row.channel} (release ${row.release_id})`)
}

/** (b) Check passes that began in the last five minutes and have not finished. */
export function unfinishedChecksSql(now: Date): string {
  const since = new Date(now.getTime() - 5 * 60_000).toISOString()
  return `SELECT id FROM check_runs WHERE finished_at IS NULL AND started_at > '${since}'`
}

/** (c) The tables to compare: D1's own `_cf_*` tables and SQLite's are not part of the data. */
export const TABLES_SQL =
  "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'"

/** Every AUTOINCREMENT table's last id. */
const SEQUENCE_SQL = 'SELECT name, seq FROM sqlite_sequence'

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`

/** (d) Signed-answer binaries, per app and platform. Run on the built `torq.db`, before the statements are imported. */
export const SIGNED_BINARIES_SQL = 'SELECT DISTINCT app_id, platform FROM binaries WHERE signed_answers = 1'

export function signedBinaryApps(dbFile: string): string[] {
  const db = new Database(dbFile, { readonly: true })
  try {
    const rows = db.query(SIGNED_BINARIES_SQL).all() as { app_id: string; platform: string }[]
    return [...new Set(rows.map((row) => row.app_id))].sort()
  } finally {
    db.close()
  }
}

/** The files a run of the dump starts by removing, so a rerun starts clean. The objects stay. */
async function removePrevious(root: string): Promise<void> {
  const paths = movePaths(root)
  for (const file of [paths.dump, paths.db, `${paths.db}-wal`, `${paths.db}-shm`]) await rm(file, { force: true })
  await rm(`${paths.data}/backups`, { recursive: true, force: true })
}

/** `torq.db` and the files SQLite leaves beside it. */
export async function removeDatabase(root: string): Promise<void> {
  const paths = movePaths(root)
  for (const file of [paths.db, `${paths.db}-wal`, `${paths.db}-shm`]) await rm(file, { force: true })
}

/** What a dump that names a `_cf_` table looks like: Cloudflare's own tables never reach a dump, so one is unknown. */
const CF_TABLE = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?_cf_/i

/** How much SQL one `db.exec` gets. The dump is read as a stream, so a large one never becomes a single string. */
export const DUMP_LOAD = { batchBytes: 8 * 1024 * 1024 }

class DumpRefused extends CliError {}

const refuseCfTable = (): never => {
  throw new DumpRefused(
    'the D1 dump creates a table named _cf_*. Torq does not know what it holds, so the move stops here. ' +
      'Run `torq move abort` if you want the Workers back',
  )
}

/** Lines of a file, read in chunks: a dump of a large database is bigger than a string may be. */
async function* linesOf(path: string): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let rest = ''
  for await (const chunk of Bun.file(path).stream()) {
    rest += decoder.decode(chunk, { stream: true })
    let at = rest.indexOf('\n')
    let from = 0
    while (at >= 0) {
      yield rest.slice(from, at).replace(/\r$/, '')
      from = at + 1
      at = rest.indexOf('\n', from)
    }
    rest = rest.slice(from)
  }
  rest += decoder.decode()
  if (rest !== '') yield rest
}

const TRIGGER_START = /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i
const TRIGGER_END = /^\s*END\s*;\s*$/i
/** D1 writes a whole trigger on one line, ending in `END;`. */
const TRIGGER_ONE_LINE_END = /\bEND\s*;\s*$/i

/**
 * The dump as batches of whole statements, each about `DUMP_LOAD.batchBytes`. A statement ends at a `;` that closes a
 * line outside any quote (a string may hold a newline and a `;`), and a trigger at its `END;` (on the same line, as D1 writes it, or on a line of its own). Whole-line
 * comments between statements are dropped. A `CREATE TABLE _cf_*` stops the load before it is executed.
 */
export async function* dumpBatches(path: string): AsyncGenerator<string> {
  let pending: string[] = []
  let quote: "'" | '"' | '`' | null = null
  let batch: string[] = []
  let size = 0
  for await (const line of linesOf(path)) {
    if (pending.length === 0 && (line.trim() === '' || line.trimStart().startsWith('--'))) continue
    pending.push(line)
    for (const char of line) {
      if (quote === null) {
        if (char === "'" || char === '"' || char === '`') quote = char
      } else if (char === quote) quote = null
    }
    const last = line.trimEnd()
    const closes = TRIGGER_START.test(pending[0] as string)
      ? (pending.length === 1 ? TRIGGER_ONE_LINE_END : TRIGGER_END).test(last)
      : last.endsWith(';')
    if (quote !== null || !closes) continue
    const statement = pending.join('\n')
    if (CF_TABLE.test(statement.slice(0, 300))) refuseCfTable()
    pending = []
    batch.push(statement)
    size += statement.length
    if (size >= DUMP_LOAD.batchBytes) {
      yield batch.join('\n')
      batch = []
      size = 0
    }
  }
  // A last statement with no closing `;` is left for SQLite to accept or refuse.
  if (pending.length > 0) {
    const statement = pending.join('\n')
    if (CF_TABLE.test(statement.slice(0, 300))) refuseCfTable()
    batch.push(statement)
  }
  if (batch.length > 0) yield batch.join('\n')
}

/**
 * Exports D1 and loads the dump into `.torq/move/data/torq.db`. A failure leaves no `torq.db`. The dump is D1's default
 * format (spike, 2026-12-19): it starts with `PRAGMA defer_foreign_keys=TRUE;` and has no BEGIN or COMMIT, so the load is
 * one transaction of ours; it creates each table and its rows, then sets `sqlite_sequence`, then the indexes, then the
 * triggers (`BEGIN ...; END;` on one line). `_cf_KV` and `sqlite_stat*` are not in it. Wrangler prints a presigned link to
 * the dump, so its output is captured and never shown.
 */
export async function buildDatabase(run: WranglerRunner, root: string, serverDir: string): Promise<void> {
  const paths = movePaths(root)
  await removePrevious(root)

  const exported = await run(['d1', 'export', 'DB', '--remote', '--output', paths.dump], { cwd: serverDir })
  if (exported.code !== 0) {
    throw new CliError(`d1 export failed:\n${redactUrls((exported.stderr || exported.stdout).trim())}`)
  }
  const size = await stat(paths.dump).then(
    (info) => info.size,
    () => 0,
  )
  if (size === 0) throw new CliError('d1 export wrote no dump (.torq/move/dump.sql is missing or empty)')
  const db = new Database(paths.db, { create: true })
  try {
    db.exec('PRAGMA foreign_keys = OFF')
    // The dump has no transaction of its own, so the load is one. `defer_foreign_keys` is reset when it ends.
    db.exec('BEGIN')
    try {
      for await (const batch of dumpBatches(paths.dump)) db.exec(batch)
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // No transaction is open when the dump ended it itself.
      }
      throw error
    }
    db.exec('PRAGMA foreign_keys = ON')
    const integrity = db.query('PRAGMA integrity_check').all() as { integrity_check: string }[]
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
      throw new Error(`integrity_check found problems: ${JSON.stringify(integrity.slice(0, 3))}`)
    }
    const foreign = db.query('PRAGMA foreign_key_check').all()
    if (foreign.length > 0) throw new Error(`foreign_key_check found ${foreign.length} broken reference(s)`)
  } catch (error) {
    db.close()
    await removeDatabase(root)
    if (error instanceof DumpRefused) throw error
    const reason = error instanceof Error ? error.message : String(error)
    throw new CliError(`loading the D1 dump failed, and no torq.db was kept: ${reason}`)
  }

  // The dump carries `sqlite_sequence` with each counter's value; `compareRowCounts` checks it against D1.
  db.close()
}

/** Each table's row count and each `sqlite_sequence` counter in D1, and in the built database; a difference stops the move. */
export async function compareRowCounts(run: WranglerRunner, root: string, serverDir: string): Promise<void> {
  const tables = (await d1Query<{ name: string }>(run, serverDir, TABLES_SQL)).map((row) => row.name).sort()
  const db = new Database(movePaths(root).db, { readonly: true })
  try {
    const local = (db.query(TABLES_SQL).all() as { name: string }[]).map((row) => row.name).sort()
    const differences: string[] = []
    for (const name of new Set([...tables, ...local])) {
      if (!tables.includes(name)) {
        differences.push(`${name}: not in D1`)
        continue
      }
      if (!local.includes(name)) {
        differences.push(`${name}: missing from the dump`)
        continue
      }
      const remote = (await d1Query<{ n: number }>(run, serverDir, `SELECT count(*) AS n FROM ${quote(name)}`))[0]?.n
      const here = (db.query(`SELECT count(*) AS n FROM ${quote(name)}`).get() as { n: number }).n
      if (Number(remote) !== here) differences.push(`${name}: D1 has ${remote}, torq.db has ${here}`)
    }
    // An AUTOINCREMENT counter that fell behind D1's would give an id out twice.
    const counters = (rows: { name: string; seq: number }[]) => new Map(rows.map((row) => [row.name, Number(row.seq)]))
    const remoteSeq = counters(await d1Query<{ name: string; seq: number }>(run, serverDir, SEQUENCE_SQL))
    const localSeq = counters(db.query(SEQUENCE_SQL).all() as { name: string; seq: number }[])
    for (const name of new Set([...remoteSeq.keys(), ...localSeq.keys()])) {
      if (remoteSeq.get(name) !== localSeq.get(name)) {
        differences.push(
          `sqlite_sequence ${name}: D1 has ${remoteSeq.get(name) ?? 'none'}, torq.db has ${localSeq.get(name) ?? 'none'}`,
        )
      }
    }
    if (differences.length > 0) {
      throw new CliError(
        `the row counts of D1 and torq.db differ, so nothing is copied:\n  ${differences.join('\n  ')}`,
      )
    }
  } finally {
    db.close()
  }
}
