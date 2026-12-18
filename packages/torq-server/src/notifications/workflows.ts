// Workflow versions and heads (notifications.md, sections 1 and 3). A push of changed content adds a version; the same
// content adds none. A run keeps the version it started with, so a version's rows never change. The templates of a
// version are parsed once and kept, so a trigger does not parse them again.
import type { Database } from 'bun:sqlite'
import type {
  NotifyWorkflowResponse,
  NotifyWorkflowSummary,
  NotifyWorkflowsResponse,
  NotifyPutWorkflowResponse,
} from 'torq-protocol'
import { validateWorkflow, type Workflow, type WorkflowError } from 'torq-protocol/workflow'
import { NotifyHttpError } from './errors'
import { compileProgram, type Op } from './steps'

/** The largest workflow file the server takes. */
export const MAX_WORKFLOW_BYTES = 256 * 1024
/** Compiled versions kept in memory. The oldest goes first. */
const MAX_COMPILED = 200

/** The definition with its keys in order, so the same content always has the same text and hash. */
export function stableJson(value: unknown): string {
  const order = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(order)
    if (typeof input === 'object' && input !== null) {
      const sorted: Record<string, unknown> = {}
      for (const key of Object.keys(input).sort()) sorted[key] = order((input as Record<string, unknown>)[key])
      return sorted
    }
    return input
  }
  return JSON.stringify(order(value))
}

const hashOf = (text: string): string => new Bun.CryptoHasher('sha256').update(text).digest('hex')

/** Every problem of a definition for this app and key: the schema, the names, and the templates. */
export function problemsOf(
  definition: unknown,
  appId: string,
  key: string,
): { problems: WorkflowError[]; program: Op[] | null } {
  const errors = validateWorkflow(definition)
  if (errors.length > 0) return { problems: errors, program: null }
  const workflow = definition as Workflow
  const problems: WorkflowError[] = []
  if (workflow.key !== key) problems.push({ path: 'key', message: `key must be "${key}", as in the address` })
  if (workflow.app !== appId) problems.push({ path: 'app', message: `app must be "${appId}"` })
  const compiled = compileProgram(workflow)
  problems.push(...compiled.errors)
  return { problems, program: problems.length === 0 ? compiled.program : null }
}

interface HeadRow {
  version: number
  active: number
}

export function headOf(db: Database, appId: string, key: string): { version: number; active: boolean } | null {
  const row = db
    .query('SELECT version, active FROM notify_workflow_heads WHERE app_id = ? AND key = ?')
    .get(appId, key) as HeadRow | null
  return row ? { version: row.version, active: row.active === 1 } : null
}

/**
 * `PUT …/workflows/:key`: stores a version when the content changed, and makes it the head. A new workflow starts on;
 * a push never turns one back on, so a workflow someone switched off stays off until `activate`.
 */
export function putWorkflow(
  db: Database,
  appId: string,
  key: string,
  definition: unknown,
  actor: string,
  now: Date,
): NotifyPutWorkflowResponse {
  const { problems, program } = problemsOf(definition, appId, key)
  if (problems.length > 0 || program === null) {
    throw new NotifyHttpError('invalid_workflow', `the workflow has ${problems.length} problem(s)`, {
      errors: problems,
    })
  }
  const workflow = definition as Workflow
  const text = stableJson(workflow)
  const hash = hashOf(text)
  const at = now.toISOString()
  const result = db.transaction((): NotifyPutWorkflowResponse => {
    const head = headOf(db, appId, key)
    if (head) {
      const current = db
        .query('SELECT hash FROM notify_workflows WHERE app_id = ? AND key = ? AND version = ?')
        .get(appId, key, head.version) as { hash: string } | null
      if (current?.hash === hash) return { version: head.version, created: false }
    }
    const last = db
      .query('SELECT MAX(version) AS version FROM notify_workflows WHERE app_id = ? AND key = ?')
      .get(appId, key) as { version: number | null }
    const version = (last.version ?? 0) + 1
    db.query(
      `INSERT INTO notify_workflows (app_id, key, version, definition, hash, category, required, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(appId, key, version, text, hash, workflow.category ?? null, workflow.required === true ? 1 : 0, actor, at)
    db.query(
      `INSERT INTO notify_workflow_heads (app_id, key, version, active) VALUES (?, ?, ?, 1)
       ON CONFLICT (app_id, key) DO UPDATE SET version = excluded.version`,
    ).run(appId, key, version)
    audit(db, actor, 'notify.workflow.push', appId, { key, version }, at)
    return { version, created: true }
  })()
  // The templates were parsed for the check above: a trigger of this version finds them ready.
  if (result.created) keep(db, appId, key, result.version, { program, meta: metaOf(workflow) })
  return result
}

const metaOf = (workflow: Workflow): WorkflowMeta => ({
  category: workflow.category ?? null,
  required: workflow.required === true,
})

function audit(db: Database, actor: string, action: string, appId: string, detail: unknown, at: string): void {
  db.query('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(
    at,
    actor,
    action,
    appId,
    JSON.stringify(detail),
  )
}

/** `POST …/workflows/:key/activate` and `…/deactivate`. */
export function setActive(db: Database, appId: string, key: string, active: boolean, actor: string, now: Date): void {
  db.transaction(() => {
    const changed = db
      .query('UPDATE notify_workflow_heads SET active = ? WHERE app_id = ? AND key = ?')
      .run(active ? 1 : 0, appId, key)
    if (changed.changes === 0) throw new NotifyHttpError('workflow', 'no such workflow')
    audit(
      db,
      actor,
      active ? 'notify.workflow.activate' : 'notify.workflow.deactivate',
      appId,
      { key },
      now.toISOString(),
    )
  })()
}

export function listWorkflows(db: Database, appId: string): NotifyWorkflowsResponse {
  const rows = db
    .query(
      `SELECT h.key, h.version, h.active, w.category FROM notify_workflow_heads h
       JOIN notify_workflows w ON w.app_id = h.app_id AND w.key = h.key AND w.version = h.version
       WHERE h.app_id = ? ORDER BY h.key`,
    )
    .all(appId) as { key: string; version: number; active: number; category: string | null }[]
  const items: NotifyWorkflowSummary[] = rows.map((row) => ({
    key: row.key,
    version: row.version,
    active: row.active === 1,
    category: row.category,
  }))
  return { items }
}

/** `GET …/workflows/:key`: the head and every version, newest first. */
export function readWorkflow(db: Database, appId: string, key: string): NotifyWorkflowResponse | null {
  const head = headOf(db, appId, key)
  if (!head) return null
  const rows = db
    .query(
      'SELECT version, hash, definition, created_at FROM notify_workflows WHERE app_id = ? AND key = ? ORDER BY version DESC',
    )
    .all(appId, key) as { version: number; hash: string; definition: string; created_at: string }[]
  return {
    head,
    versions: rows.map((row) => ({
      version: row.version,
      hash: row.hash,
      definition: JSON.parse(row.definition) as unknown,
      createdAt: row.created_at,
    })),
  }
}

/** A version's category and whether preferences are ignored for it. */
export interface WorkflowMeta {
  category: string | null
  required: boolean
}

export interface Compiled {
  program: Op[]
  meta: WorkflowMeta
}

// One cache per database, so two servers in one process (the tests) never share versions.
const caches = new WeakMap<Database, Map<string, Compiled>>()

function keep(db: Database, appId: string, key: string, version: number, made: Compiled): void {
  let compiled = caches.get(db)
  if (!compiled) caches.set(db, (compiled = new Map()))
  if (compiled.size >= MAX_COMPILED) compiled.delete(compiled.keys().next().value as string)
  compiled.set(`${appId}\u0000${key}\u0000${version}`, made)
}

/** A version's compiled steps, parsed on first use and kept. Null for a version that does not exist. */
export function compiledVersion(db: Database, appId: string, key: string, version: number): Compiled | null {
  const kept = caches.get(db)?.get(`${appId}\u0000${key}\u0000${version}`)
  if (kept) return kept
  const row = db
    .query('SELECT definition, category, required FROM notify_workflows WHERE app_id = ? AND key = ? AND version = ?')
    .get(appId, key, version) as { definition: string; category: string | null; required: number } | null
  if (!row) return null
  const made: Compiled = {
    program: compileProgram(JSON.parse(row.definition) as Workflow).program,
    meta: { category: row.category, required: row.required === 1 },
  }
  keep(db, appId, key, version, made)
  return made
}
