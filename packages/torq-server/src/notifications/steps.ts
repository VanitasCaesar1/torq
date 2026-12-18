// Steps (notifications.md, sections 3 and 5): the workflow a run follows, as a list of operations with the templates
// parsed, and the rules the engine applies to them: conditions, delays in a recipient's time zone, versions. Nothing
// here reads the database, so `torq notify workflows check` bundles it into the CLI.
//
// A workflow is flattened into one list. A `branch` becomes a jump table and each branch's steps follow it, ending in a
// jump past the last branch, so a run's `step` column is a plain position in that list and a run can wait in the middle
// of a branch and come back to the same place.
import {
  MAX_BATCH_ITEMS,
  WORKFLOW_DAYS,
  parseDuration,
  type Workflow,
  type WorkflowCondition,
  type WorkflowError,
  type WorkflowOperator,
  type WorkflowStep,
} from 'torq-protocol/workflow'
import { parseTemplate, TemplateError, type ParsedTemplate } from './templates'

/** A template field of a step. `source` is kept for the log and for `check`. */
export interface Field {
  parsed: ParsedTemplate
}

export interface Condition {
  /** `data.order.id` is `['data', 'order', 'id']`. */
  path: string[]
  operator: WorkflowOperator
  argument?: string | number | boolean
}

export interface PushOp {
  kind: 'push'
  title?: Field
  body?: Field
  url?: Field
  data: Record<string, Field>
  sound?: string
  badge?: number | 'inbox_unread'
  silent: boolean
  collapseId?: string
  /** Seconds. */
  ttl?: number
  urgent?: boolean
  channelId?: string
}

export interface InboxOp {
  kind: 'inbox'
  title?: Field
  body?: Field
  url?: Field
  data: Record<string, Field>
}

export interface DelayOp {
  kind: 'delay'
  /** Seconds. */
  seconds?: number
  until?: Field
  window?: { days: number[]; from: number; to: number }
}

export interface ThrottleOp {
  kind: 'throttle'
  /** Seconds. */
  seconds: number
  key?: Field
  limit: number
}

export interface BatchOp {
  kind: 'batch'
  /** Seconds the batch stays open. */
  seconds: number
  key?: Field
  maxItems: number
  sendFirst: boolean
  render: 'first' | 'last'
}

export interface BranchOp {
  kind: 'branch'
  cases: { conditions: Condition[]; to: number }[]
  /** Where the default's steps start, or `end` when there is no default. */
  otherwise: number
  /** The first operation after the whole branch, where a branch whose own conditions fail goes on. */
  end: number
}

export interface JumpOp {
  kind: 'jump'
  to: number
}

export type Op = (PushOp | InboxOp | DelayOp | ThrottleOp | BatchOp | BranchOp | JumpOp) & {
  ref?: string
  conditions: Condition[]
}

/** What a batch step adds to the scope of the steps after it. */
export const BATCH_ROOTS = ['activities', 'total_activities', 'actors', 'total_actors'] as const

/** The variables a template may read. Anything else is a mistake that `check` reports. */
export const TEMPLATE_ROOTS: ReadonlySet<string> = new Set(['data', 'recipient', 'install', 'refs', ...BATCH_ROOTS])

const minutesOf = (time: string): number => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))

function conditionsOf(list: WorkflowCondition[] | undefined): Condition[] {
  return (list ?? []).map((condition) => ({
    path: condition.variable.split('.'),
    operator: condition.operator,
    ...(condition.argument === undefined ? {} : { argument: condition.argument }),
  }))
}

/**
 * Flattens a valid workflow and parses its templates. A template that does not parse, or that reads a variable no run
 * has, is reported with the path of its field, so one push shows every problem.
 */
export function compileProgram(workflow: Workflow): { program: Op[]; errors: WorkflowError[] } {
  const program: Op[] = []
  const errors: WorkflowError[] = []

  const field = (source: string | undefined, path: string): Field | undefined => {
    if (source === undefined) return undefined
    try {
      const parsed = parseTemplate(source)
      for (const root of parsed.roots) {
        if (!TEMPLATE_ROOTS.has(root)) {
          errors.push({ path, message: `the template reads "${root}", which is not data, recipient, install or refs` })
        } else if ((BATCH_ROOTS as readonly string[]).includes(root) && !program.some((op) => op.kind === 'batch')) {
          errors.push({ path, message: `the template reads "${root}", which only the steps after a batch step have` })
        }
      }
      return { parsed }
    } catch (error) {
      errors.push({ path, message: error instanceof TemplateError ? error.message : 'the template does not parse' })
      return undefined
    }
  }
  const fields = (data: Record<string, string> | undefined, path: string): Record<string, Field> => {
    const made: Record<string, Field> = {}
    for (const [name, source] of Object.entries(data ?? {})) {
      const parsed = field(source, `${path}.data.${name}`)
      if (parsed) made[name] = parsed
    }
    return made
  }

  const emit = (steps: WorkflowStep[], path: string): void => {
    steps.forEach((step, index) => {
      const where = `${path}[${index}]`
      const base = {
        ...(step.ref === undefined ? {} : { ref: step.ref }),
        conditions: conditionsOf(step.conditions),
      }
      switch (step.type) {
        case 'push':
          program.push({
            ...base,
            kind: 'push',
            title: field(step.title, `${where}.title`),
            body: field(step.body, `${where}.body`),
            url: field(step.url, `${where}.url`),
            data: fields(step.data, where),
            ...(step.sound === undefined ? {} : { sound: step.sound }),
            ...(step.badge === undefined ? {} : { badge: step.badge }),
            silent: step.silent === true,
            ...(step.collapseId === undefined ? {} : { collapseId: step.collapseId }),
            ...(step.ttl === undefined ? {} : { ttl: parseDuration(step.ttl) ?? undefined }),
            ...(step.urgent === undefined ? {} : { urgent: step.urgent }),
            ...(step.channelId === undefined ? {} : { channelId: step.channelId }),
          })
          break
        case 'inbox':
          program.push({
            ...base,
            kind: 'inbox',
            title: field(step.title, `${where}.title`),
            body: field(step.body, `${where}.body`),
            url: field(step.url, `${where}.url`),
            data: fields(step.data, where),
          })
          break
        case 'delay':
          program.push({
            ...base,
            kind: 'delay',
            ...(step.for === undefined ? {} : { seconds: parseDuration(step.for) ?? undefined }),
            until: field(step.until, `${where}.until`),
            ...(step.window === undefined
              ? {}
              : {
                  window: {
                    days: step.window.days.map((day) => WORKFLOW_DAYS.indexOf(day)),
                    from: minutesOf(step.window.from),
                    to: minutesOf(step.window.to),
                  },
                }),
          })
          break
        case 'throttle':
          program.push({
            ...base,
            kind: 'throttle',
            seconds: parseDuration(step.window) ?? 0,
            key: field(step.key, `${where}.key`),
            limit: step.limit ?? 1,
          })
          break
        case 'batch':
          program.push({
            ...base,
            kind: 'batch',
            seconds: parseDuration(step.window) ?? 0,
            key: field(step.key, `${where}.key`),
            maxItems: step.maxItems ?? MAX_BATCH_ITEMS,
            sendFirst: step.sendFirst === true,
            render: step.render ?? 'first',
          })
          break
        case 'branch': {
          const branch: BranchOp = { kind: 'branch', cases: [], otherwise: 0, end: 0 }
          program.push({ ...base, ...branch })
          const decision = program[program.length - 1] as Op & BranchOp
          const jumps: JumpOp[] = []
          step.branches.forEach((entry, number) => {
            decision.cases.push({ conditions: conditionsOf(entry.conditions), to: program.length })
            emit(entry.steps, `${where}.branches[${number}].steps`)
            const jump: Op & JumpOp = { kind: 'jump', to: 0, conditions: [] }
            program.push(jump)
            jumps.push(jump)
          })
          decision.otherwise = program.length
          if (step.default) {
            emit(step.default.steps, `${where}.default.steps`)
          }
          decision.end = program.length
          for (const jump of jumps) jump.to = program.length
          break
        }
      }
    })
  }
  emit(workflow.steps, 'steps')
  return { program, errors }
}

// ---- Conditions --------------------------------------------------------------------------------------------------

/** What conditions and templates read: `install` is absent unless the run's install set has exactly one install. */
export interface Scope {
  data: Record<string, unknown>
  recipient: Record<string, unknown>
  install?: Record<string, unknown>
  refs: Record<string, { status: string }>
  /** Set for the steps after a batch step. */
  activities?: Record<string, unknown>[]
  total_activities?: number
  actors?: string[]
  total_actors?: number
}

function lookup(scope: Scope, path: string[]): unknown {
  let value: unknown = scope as unknown as Record<string, unknown>
  for (const part of path) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, part)) return undefined
    value = (value as Record<string, unknown>)[part]
  }
  return value
}

const numeric = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value)
    return Number.isFinite(number) ? number : null
  }
  return null
}

const same = (a: unknown, b: unknown): boolean => {
  const x = numeric(a)
  const y = numeric(b)
  if (x !== null && y !== null) return x === y
  return String(a) === String(b)
}

/** `[major, minor, patch, build]` of a version such as `1.10.0` or `2.4.0/45`; missing parts are 0. */
export function versionParts(version: string): number[] {
  const [name = '', build = '0'] = version.split('/')
  const parts = name.split('.').map((part) => Number.parseInt(part, 10) || 0)
  while (parts.length < 3) parts.push(0)
  return [...parts, Number.parseInt(build, 10) || 0]
}

/** True when `version` is `minimum` or newer: numbers, not text, so `1.10.0` is at least `1.4.0`. */
export function versionAtLeast(version: string, minimum: string): boolean {
  const a = versionParts(version)
  const b = versionParts(minimum)
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x !== y) return x > y
  }
  return true
}

function holds(condition: Condition, scope: Scope): boolean {
  // A variable of an `install` that is not defined makes the condition false, whatever the operator.
  if (condition.path[0] === 'install' && scope.install === undefined) return false
  const value = lookup(scope, condition.path)
  const { argument } = condition
  switch (condition.operator) {
    case 'exists':
      return value !== undefined && value !== null
    case 'not_exists':
      return value === undefined || value === null
    case 'equal_to':
      return value !== undefined && same(value, argument)
    case 'not_equal_to':
      return value === undefined || !same(value, argument)
    case 'greater_than':
    case 'less_than': {
      const x = numeric(value)
      const y = numeric(argument)
      if (x === null || y === null) return false
      return condition.operator === 'greater_than' ? x > y : x < y
    }
    case 'contains':
    case 'not_contains': {
      const found = Array.isArray(value)
        ? value.some((item) => same(item, argument))
        : typeof value === 'string' && value.includes(String(argument))
      return condition.operator === 'contains' ? found : !found
    }
    case 'version_at_least':
      return typeof value === 'string' && typeof argument === 'string' && versionAtLeast(value, argument)
  }
}

/** True when every condition holds. An empty list holds. */
export function conditionsHold(conditions: Condition[], scope: Scope): boolean {
  return conditions.every((condition) => holds(condition, scope))
}

// ---- Time zones and delays ---------------------------------------------------------------------------------------

const formats = new Map<string, Intl.DateTimeFormat | null>()

function formatFor(zone: string): Intl.DateTimeFormat | null {
  let format = formats.get(zone)
  if (format === undefined) {
    try {
      format = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      })
    } catch {
      format = null
    }
    formats.set(zone, format)
  }
  return format
}

/** True for a time zone name the runtime knows. */
export function validZone(zone: string): boolean {
  return formatFor(zone) !== null
}

/** The wall clock in `zone` at `ms`, as if it were UTC. An unknown zone is UTC. */
function localMs(ms: number, zone: string): number {
  const format = formatFor(zone)
  if (format === null) return Math.floor(ms / 60_000) * 60_000
  const parts: Record<string, number> = {}
  for (const part of format.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value)
  }
  return Date.UTC(
    parts.year as number,
    (parts.month as number) - 1,
    parts.day as number,
    parts.hour as number,
    parts.minute as number,
    0,
  )
}

/**
 * The UTC time at which the wall clock in `zone` reads `local` (a wall time written as a UTC instant). A time that does
 * not exist that day, because the clocks skipped it, becomes the first minute that does. A time the clocks repeat takes
 * the later of its two instants.
 */
export function zonedToUtc(local: number, zone: string): number {
  const offset = (at: number) => localMs(at, zone) - Math.floor(at / 60_000) * 60_000
  let guess = local - offset(local)
  guess = local - offset(guess)
  if (localMs(guess, zone) === local) return guess
  // The wall time was skipped: walk forward from before the jump to the first minute at or after it.
  let at = local - offset(local - 86_400_000) - 3 * 3_600_000
  while (localMs(at, zone) < local) at += 60_000
  return at
}

/**
 * When a `window` delay lets a run go on: now, when `nowMs` falls inside the weekly window in `zone`, or the start of the
 * next one. `days` are 0 for Monday to 6 for Sunday; `from` and `to` are minutes of the day.
 */
export function windowOpensAt(
  nowMs: number,
  zone: string,
  window: { days: number[]; from: number; to: number },
): number {
  const local = localMs(nowMs, zone)
  const start = new Date(local)
  const minutes = start.getUTCHours() * 60 + start.getUTCMinutes()
  const dayOf = (date: Date) => (date.getUTCDay() + 6) % 7
  if (window.days.includes(dayOf(start)) && minutes >= window.from && minutes < window.to) return nowMs
  for (let ahead = 0; ahead <= 7; ahead++) {
    const day = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + ahead))
    if (!window.days.includes(dayOf(day))) continue
    if (ahead === 0 && minutes >= window.from) continue
    return zonedToUtc(day.getTime() + window.from * 60_000, zone)
  }
  return nowMs
}
