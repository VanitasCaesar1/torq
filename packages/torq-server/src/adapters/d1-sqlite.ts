// The part of Cloudflare's `D1Database` the server uses, over `bun:sqlite` (dashboard.md, "Docker"). The handlers and
// the migrations run on it unchanged: `prepare(sql).bind(...)`, then `.first()`, `.all()` or `.run()`, and `batch()`.
//
// bun:sqlite is synchronous, so every statement runs to the end before anything else can touch the connection. That
// is what makes `batch()` one atomic step here, as it is on D1.
import type { Database, SQLQueryBindings, Statement } from 'bun:sqlite'

/** The `meta` D1 returns with every result. `rows_read` is always 0: tests that count reads run on Cloudflare only. */
export interface D1Meta {
  duration: number
  size_after: number
  rows_read: number
  rows_written: number
  /** Rows the statement itself inserted, updated or deleted. Rows changed by triggers or foreign key actions don't count. */
  changes: number
  last_row_id: number
  changed_db: boolean
}

export interface D1Result<T> {
  success: true
  results: T[]
  meta: D1Meta
}

type Value = string | number | null | ArrayBuffer | ArrayBufferView | boolean

/** What D1 does with a bound value: only these types, and `undefined` is an error, not NULL. */
function toBinding(value: unknown, index: number): SQLQueryBindings {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  throw new Error(
    `D1_TYPE_ERROR: Type '${value === undefined ? 'undefined' : typeof value}' not supported for value at index ${index}`,
  )
}

/** D1 hands a BLOB column back as an array of byte values. */
function fromRow(row: Record<string, unknown>): Record<string, unknown> {
  for (const key of Object.keys(row)) {
    const value = row[key]
    if (value instanceof Uint8Array) row[key] = Array.from(value)
  }
  return row
}

class Engine {
  private readonly probe: Statement<{ t: number; c: number; r: number }>

  constructor(readonly db: Database) {
    this.probe = db.query('SELECT total_changes() AS t, changes() AS c, last_insert_rowid() AS r')
  }

  /**
   * Runs one statement. `changes()` keeps the count of the last statement that wrote, so a SELECT after an UPDATE would
   * report the UPDATE's rows. `total_changes()` moves only when something was written: when it did not move, nothing
   * changed.
   */
  execute(statement: Statement, params: SQLQueryBindings[]): { rows: Record<string, unknown>[]; meta: D1Meta } {
    const before = this.probe.get()?.t ?? 0
    const rows = statement.all(...params) as Record<string, unknown>[]
    const after = this.probe.get() ?? { t: 0, c: 0, r: 0 }
    const changes = after.t === before ? 0 : after.c
    const meta: D1Meta = {
      duration: 0,
      size_after: 0,
      rows_read: 0,
      rows_written: changes,
      changes,
      last_row_id: after.r,
      changed_db: changes > 0,
    }
    return { rows: rows.map(fromRow), meta }
  }
}

class Prepared {
  constructor(
    private readonly engine: Engine,
    readonly sql: string,
    private readonly params: SQLQueryBindings[] = [],
  ) {}

  bind(...values: Value[]): Prepared {
    return new Prepared(this.engine, this.sql, values.map(toBinding))
  }

  /** Runs the statement now. Used by `batch()` inside its transaction. */
  private go() {
    return this.engine.execute(this.engine.db.query(this.sql), this.params)
  }

  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const { rows } = this.go()
    const row = rows[0]
    if (!row) return null
    if (column === undefined) return row as T
    if (!(column in row)) throw new Error(`D1_ERROR: No such column: ${column}`)
    return row[column] as T
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const { rows, meta } = this.go()
    return { success: true, results: rows as T[], meta }
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const { meta } = this.go()
    return { success: true, results: [], meta }
  }

  /** @internal Called by `batch()`. */
  runForBatch(): D1Result<Record<string, unknown>> {
    const { rows, meta } = this.go()
    return { success: true, results: rows, meta }
  }
}

export class SqliteD1 {
  private readonly engine: Engine

  constructor(readonly db: Database) {
    this.engine = new Engine(db)
  }

  prepare(sql: string): Prepared {
    return new Prepared(this.engine, sql)
  }

  /**
   * Runs the statements in order as one transaction. If one throws, none of them has any effect and the call rejects with
   * that error, as D1 does. Each result carries its own `meta`, so `results[i].meta.changes` is the i-th statement's.
   */
  async batch<T = Record<string, unknown>>(statements: Prepared[]): Promise<D1Result<T>[]> {
    for (const statement of statements) {
      if (!(statement instanceof Prepared))
        throw new Error('D1_ERROR: batch takes statements prepared on this database')
    }
    const transaction = this.db.transaction(() => statements.map((statement) => statement.runForBatch()))
    return transaction.immediate() as D1Result<T>[]
  }

  async exec(): Promise<never> {
    throw new Error('D1_ERROR: exec() is not part of the adapter; the server never calls it')
  }

  async dump(): Promise<never> {
    throw new Error('D1_ERROR: dump() is not part of the adapter')
  }

  withSession(): never {
    throw new Error('D1_ERROR: withSession() is not part of the adapter')
  }
}

/** The database as the handlers see it. */
export function createD1(db: Database): D1Database {
  return new SqliteD1(db) as unknown as D1Database
}
