// Notification workflow files (docs/designs/notifications.md, section 3): their types and a hand-written validator in the
// style of `guards.ts`. `workflow.schema.json` says the same for editors, and `test/workflow.test.ts` holds the two to
// the same answers on a set of fixtures. The server runs this validator on every push, and `torq notify workflows
// check` runs it before anything is sent.
//
// This file is not exported from the package index: the Workers' bundles must not carry it. Import it as
// `torq-protocol/workflow`.
import { SLUG, isRecord } from './guards'

export const WORKFLOW_OPERATORS = [
  'equal_to',
  'not_equal_to',
  'greater_than',
  'less_than',
  'contains',
  'not_contains',
  'exists',
  'not_exists',
  'version_at_least',
] as const
export type WorkflowOperator = (typeof WORKFLOW_OPERATORS)[number]

export const WORKFLOW_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
export type WorkflowDay = (typeof WORKFLOW_DAYS)[number]

export interface WorkflowCondition {
  variable: string
  operator: WorkflowOperator
  argument?: string | number | boolean
}

interface StepBase {
  /** A name the later steps' conditions use: `refs.<ref>.status`. */
  ref?: string
  /** All must hold, or the step is skipped. */
  conditions?: WorkflowCondition[]
}

export interface PushWorkflowStep extends StepBase {
  type: 'push'
  title?: string
  body?: string
  url?: string
  sound?: string
  /** A number, or `inbox_unread`. */
  badge?: number | 'inbox_unread'
  silent?: boolean
  collapseId?: string
  /** A duration such as `1d`, at most 28 days. */
  ttl?: string
  /** False sends at the low priority. */
  urgent?: boolean
  channelId?: string
  data?: Record<string, string>
}

export interface InboxWorkflowStep extends StepBase {
  type: 'inbox'
  title?: string
  body?: string
  url?: string
  data?: Record<string, string>
}

export interface DelayWorkflowStep extends StepBase {
  type: 'delay'
  for?: string
  until?: string
  window?: { days: WorkflowDay[]; from: string; to: string }
}

export interface ThrottleWorkflowStep extends StepBase {
  type: 'throttle'
  window: string
  key?: string
  limit?: number
}

export interface BatchWorkflowStep extends StepBase {
  type: 'batch'
  /** How long the batch stays open, at most 90 days. */
  window: string
  /** What groups activities: one batch per recipient and key. At most 64 characters once rendered. */
  key?: string
  /** The batch closes early once this many activities have joined (2 to 1,000, default 1,000). */
  maxItems?: number
  /** Send the following steps at once for the first activity, then a digest of the later ones. */
  sendFirst?: boolean
  /** Which 10 activities templates see: the first or the last. */
  render?: 'first' | 'last'
}

export interface BranchWorkflowStep extends StepBase {
  type: 'branch'
  branches: { conditions?: WorkflowCondition[]; steps: WorkflowStep[] }[]
  default?: { steps: WorkflowStep[] }
}

export type WorkflowStep =
  | PushWorkflowStep
  | InboxWorkflowStep
  | DelayWorkflowStep
  | ThrottleWorkflowStep
  | BatchWorkflowStep
  | BranchWorkflowStep

export interface Workflow {
  $schema?: string
  key: string
  app: string
  category?: string
  required?: boolean
  /** What `workflows check` renders the templates against. */
  sample?: { data?: Record<string, unknown>; recipient?: Record<string, unknown>; install?: Record<string, unknown> }
  steps: WorkflowStep[]
}

export interface WorkflowError {
  /** Where the problem is, such as `steps[2].title`. */
  path: string
  message: string
}

export const MAX_STEPS_PER_LIST = 50
export const MAX_STEPS_TOTAL = 100
export const MAX_CONDITIONS = 10
export const MAX_BRANCHES = 10
export const MAX_BRANCH_DEPTH = 3
export const MAX_TEMPLATE_CHARS = 4096
export const MAX_DATA_KEYS = 50
export const MAX_DELAY_SECONDS = 365 * 86_400
export const MAX_THROTTLE_SECONDS = 31 * 86_400
export const MAX_TTL_SECONDS = 28 * 86_400
export const MAX_BATCH_SECONDS = 90 * 86_400
export const MAX_BATCH_ITEMS = 1000

const REF = /^[a-z][a-z0-9_-]{0,31}$/
const DURATION = /^([1-9]\d{0,6})([smhdw])$/
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const VARIABLE = /^(data|recipient|install|refs)(\.[A-Za-z0-9_-]{1,64}){1,8}$/
const VERSION = /^\d{1,6}(\.\d{1,6}){0,3}$/
/** Keys FCM keeps for itself: a data message that uses one is refused. */
const RESERVED_DATA_KEY = /^(from|message_type|google\..*|gcm\..*)$/
const UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400, w: 604_800 }

/** A duration such as `90s`, `10m`, `2h`, `1d` or `2w` in seconds, or null when the text is not one. */
export function parseDuration(text: string): number | null {
  const match = DURATION.exec(text)
  return match ? Number(match[1]) * (UNITS[match[2] as string] as number) : null
}

const TOP_KEYS = ['$schema', 'key', 'app', 'category', 'required', 'sample', 'steps']
const PUSH_KEYS = [
  'type',
  'ref',
  'conditions',
  'title',
  'body',
  'url',
  'sound',
  'badge',
  'silent',
  'collapseId',
  'ttl',
  'urgent',
  'channelId',
  'data',
]
const INBOX_KEYS = ['type', 'ref', 'conditions', 'title', 'body', 'url', 'data']
const DELAY_KEYS = ['type', 'ref', 'conditions', 'for', 'until', 'window']
const THROTTLE_KEYS = ['type', 'ref', 'conditions', 'window', 'key', 'limit']
const BATCH_KEYS = ['type', 'ref', 'conditions', 'window', 'key', 'maxItems', 'sendFirst', 'render']
const BRANCH_KEYS = ['type', 'ref', 'conditions', 'branches', 'default']

export const STEP_TYPES = ['push', 'inbox', 'delay', 'throttle', 'batch', 'branch'] as const

/** Every problem in a workflow definition; an empty list means it is valid. */
export function validateWorkflow(value: unknown): WorkflowError[] {
  const errors: WorkflowError[] = []
  const add = (path: string, message: string) => errors.push({ path, message })
  if (!isRecord(value)) return [{ path: '', message: 'the workflow must be a JSON object' }]

  const only = (record: Record<string, unknown>, allowed: string[], path: string) => {
    for (const name of Object.keys(record)) {
      if (!allowed.includes(name)) add(path === '' ? name : `${path}.${name}`, `${name} is not a field of this object`)
    }
  }
  const text = (record: Record<string, unknown>, name: string, path: string, max = MAX_TEMPLATE_CHARS) => {
    const field = record[name]
    if (field === undefined) return
    if (typeof field !== 'string') add(`${path}.${name}`, `${name} must be text`)
    else if (field.length > max) add(`${path}.${name}`, `${name} must be at most ${max} characters`)
  }
  const flag = (record: Record<string, unknown>, name: string, path: string) => {
    if (record[name] !== undefined && typeof record[name] !== 'boolean')
      add(`${path}.${name}`, `${name} must be true or false`)
  }
  const duration = (field: unknown, path: string, name: string, maxSeconds: number) => {
    if (typeof field !== 'string' || parseDuration(field) === null) {
      add(path, `${name} must be a duration such as 90s, 10m, 2h or 1d`)
    } else if ((parseDuration(field) as number) > maxSeconds) {
      add(path, `${name} must be at most ${Math.floor(maxSeconds / 86_400)} days`)
    }
  }

  const conditions = (list: unknown, path: string) => {
    if (list === undefined) return
    if (!Array.isArray(list)) return add(path, 'conditions must be a list')
    if (list.length > MAX_CONDITIONS) add(path, `at most ${MAX_CONDITIONS} conditions`)
    list.forEach((item, index) => {
      const where = `${path}[${index}]`
      if (!isRecord(item)) return add(where, 'a condition must be an object')
      only(item, ['variable', 'operator', 'argument'], where)
      if (typeof item.variable !== 'string' || !VARIABLE.test(item.variable)) {
        add(`${where}.variable`, 'variable must be data.*, recipient.*, install.* or refs.<ref>.status')
      }
      const operator = item.operator
      if (typeof operator !== 'string' || !(WORKFLOW_OPERATORS as readonly string[]).includes(operator)) {
        add(`${where}.operator`, `operator must be one of ${WORKFLOW_OPERATORS.join(', ')}`)
        return
      }
      const argument = item.argument
      if (operator === 'exists' || operator === 'not_exists') {
        if (argument !== undefined) add(`${where}.argument`, `${operator} takes no argument`)
        return
      }
      if (argument === undefined) return add(`${where}.argument`, `${operator} needs an argument`)
      if (typeof argument !== 'string' && typeof argument !== 'number' && typeof argument !== 'boolean') {
        add(`${where}.argument`, 'argument must be text, a number or true or false')
      } else if (operator === 'version_at_least' && (typeof argument !== 'string' || !VERSION.test(argument))) {
        add(`${where}.argument`, 'version_at_least needs a version such as 1.4.0')
      }
    })
  }

  const dataMap = (record: Record<string, unknown>, path: string, reserved: boolean) => {
    const data = record.data
    if (data === undefined) return
    if (!isRecord(data)) return add(`${path}.data`, 'data must be an object of text values')
    const keys = Object.keys(data)
    if (keys.length > MAX_DATA_KEYS) add(`${path}.data`, `at most ${MAX_DATA_KEYS} data entries`)
    for (const key of keys) {
      const entry = data[key]
      if (typeof entry !== 'string') add(`${path}.data.${key}`, 'a data value must be text')
      else if (entry.length > MAX_TEMPLATE_CHARS) add(`${path}.data.${key}`, `at most ${MAX_TEMPLATE_CHARS} characters`)
      if (reserved && RESERVED_DATA_KEY.test(key)) add(`${path}.data.${key}`, `${key} is reserved by FCM`)
    }
  }

  const refs = new Set<string>()
  let total = 0
  let batches = 0

  const steps = (list: unknown, path: string, depth: number) => {
    if (!Array.isArray(list)) return add(path, 'steps must be a list')
    if (list.length === 0) add(path, 'steps must not be empty')
    if (list.length > MAX_STEPS_PER_LIST) add(path, `at most ${MAX_STEPS_PER_LIST} steps in a list`)
    list.forEach((item, index) => {
      total++
      const where = `${path}[${index}]`
      if (!isRecord(item)) return add(where, 'a step must be an object')
      const type = item.type
      if (typeof type !== 'string' || !(STEP_TYPES as readonly string[]).includes(type)) {
        return add(`${where}.type`, `type must be one of ${STEP_TYPES.join(', ')}`)
      }
      if (item.ref !== undefined) {
        if (typeof item.ref !== 'string' || !REF.test(item.ref)) {
          add(`${where}.ref`, 'ref must be lower-case letters, digits, - and _, starting with a letter (at most 32)')
        } else if (refs.has(item.ref)) add(`${where}.ref`, `ref "${item.ref}" is used twice`)
        else refs.add(item.ref)
      }
      conditions(item.conditions, `${where}.conditions`)
      if (type === 'push') {
        only(item, PUSH_KEYS, where)
        for (const name of ['title', 'body', 'url']) text(item, name, where)
        text(item, 'sound', where, 64)
        text(item, 'channelId', where, 64)
        text(item, 'collapseId', where, 64)
        flag(item, 'silent', where)
        flag(item, 'urgent', where)
        const badge = item.badge
        if (
          badge !== undefined &&
          badge !== 'inbox_unread' &&
          !(Number.isInteger(badge) && (badge as number) >= 0 && (badge as number) <= 99_999)
        ) {
          add(`${where}.badge`, 'badge must be a whole number from 0 to 99999, or "inbox_unread"')
        }
        if (item.ttl !== undefined) duration(item.ttl, `${where}.ttl`, 'ttl', MAX_TTL_SECONDS)
        if (item.silent === true) {
          for (const name of ['title', 'body', 'sound', 'badge']) {
            if (item[name] !== undefined) add(`${where}.${name}`, `a silent push shows nothing, so it takes no ${name}`)
          }
        }
        dataMap(item, where, true)
      } else if (type === 'inbox') {
        only(item, INBOX_KEYS, where)
        for (const name of ['title', 'body', 'url']) text(item, name, where)
        dataMap(item, where, false)
      } else if (type === 'delay') {
        only(item, DELAY_KEYS, where)
        const given = ['for', 'until', 'window'].filter((name) => item[name] !== undefined)
        if (given.length !== 1) add(where, 'a delay needs exactly one of for, until and window')
        if (item.for !== undefined) duration(item.for, `${where}.for`, 'for', MAX_DELAY_SECONDS)
        text(item, 'until', where)
        const window = item.window
        if (window !== undefined) {
          if (!isRecord(window)) add(`${where}.window`, 'window must be an object with days, from and to')
          else {
            only(window, ['days', 'from', 'to'], `${where}.window`)
            const days = window.days
            if (
              !Array.isArray(days) ||
              days.length === 0 ||
              days.length > 7 ||
              days.some((day) => typeof day !== 'string' || !(WORKFLOW_DAYS as readonly string[]).includes(day))
            ) {
              add(`${where}.window.days`, `days must be a list of ${WORKFLOW_DAYS.join(', ')}`)
            }
            for (const name of ['from', 'to']) {
              const time = window[name]
              if (typeof time !== 'string' || !TIME.test(time))
                add(`${where}.window.${name}`, `${name} must be a time such as 09:00`)
            }
            if (
              typeof window.from === 'string' &&
              typeof window.to === 'string' &&
              TIME.test(window.from) &&
              TIME.test(window.to) &&
              window.from >= window.to
            ) {
              add(`${where}.window`, 'from must be earlier than to')
            }
          }
        }
      } else if (type === 'throttle') {
        only(item, THROTTLE_KEYS, where)
        if (item.window === undefined) add(`${where}.window`, 'a throttle needs a window')
        else duration(item.window, `${where}.window`, 'window', MAX_THROTTLE_SECONDS)
        text(item, 'key', where)
        const limit = item.limit
        if (limit !== undefined && !(Number.isInteger(limit) && (limit as number) >= 1 && (limit as number) <= 1000)) {
          add(`${where}.limit`, 'limit must be a whole number from 1 to 1000')
        }
      } else if (type === 'batch') {
        only(item, BATCH_KEYS, where)
        if (item.window === undefined) add(`${where}.window`, 'a batch needs a window')
        else duration(item.window, `${where}.window`, 'window', MAX_BATCH_SECONDS)
        text(item, 'key', where)
        const maxItems = item.maxItems
        if (
          maxItems !== undefined &&
          !(Number.isInteger(maxItems) && (maxItems as number) >= 2 && (maxItems as number) <= MAX_BATCH_ITEMS)
        ) {
          add(`${where}.maxItems`, `maxItems must be a whole number from 2 to ${MAX_BATCH_ITEMS}`)
        }
        flag(item, 'sendFirst', where)
        if (item.render !== undefined && item.render !== 'first' && item.render !== 'last') {
          add(`${where}.render`, 'render must be "first" or "last"')
        }
        // The engine keeps one batch's state in a run, so a workflow has one batch step.
        if (++batches > 1) add(where, 'a workflow has at most one batch step')
      } else {
        only(item, BRANCH_KEYS, where)
        if (depth >= MAX_BRANCH_DEPTH) add(where, `branches nest at most ${MAX_BRANCH_DEPTH} deep`)
        const branches = item.branches
        if (!Array.isArray(branches) || branches.length === 0 || branches.length > MAX_BRANCHES) {
          add(`${where}.branches`, `branches must be a list of 1 to ${MAX_BRANCHES}`)
        } else {
          branches.forEach((branch, number) => {
            const at = `${where}.branches[${number}]`
            if (!isRecord(branch)) return add(at, 'a branch must be an object')
            only(branch, ['conditions', 'steps'], at)
            conditions(branch.conditions, `${at}.conditions`)
            if (depth < MAX_BRANCH_DEPTH) steps(branch.steps, `${at}.steps`, depth + 1)
          })
        }
        const fallback = item.default
        if (fallback !== undefined) {
          if (!isRecord(fallback)) add(`${where}.default`, 'default must be an object with steps')
          else {
            only(fallback, ['steps'], `${where}.default`)
            if (depth < MAX_BRANCH_DEPTH) steps(fallback.steps, `${where}.default.steps`, depth + 1)
          }
        }
      }
    })
  }

  only(value, TOP_KEYS, '')
  if (value.$schema !== undefined && typeof value.$schema !== 'string') add('$schema', '$schema must be text')
  if (typeof value.key !== 'string' || !SLUG.test(value.key)) {
    add('key', 'key must be 1 to 64 lower-case letters, digits or -')
  }
  if (typeof value.app !== 'string' || !SLUG.test(value.app)) add('app', 'app must be the app id')
  if (value.category !== undefined && (typeof value.category !== 'string' || !SLUG.test(value.category))) {
    add('category', 'category must be 1 to 64 lower-case letters, digits or -')
  }
  flag(value, 'required', '')
  const sample = value.sample
  if (sample !== undefined) {
    if (!isRecord(sample)) add('sample', 'sample must be an object')
    else {
      only(sample, ['data', 'recipient', 'install'], 'sample')
      for (const name of ['data', 'recipient', 'install']) {
        if (sample[name] !== undefined && !isRecord(sample[name])) add(`sample.${name}`, `${name} must be an object`)
      }
    }
  }
  if (value.steps === undefined) add('steps', 'steps are required')
  else steps(value.steps, 'steps', 0)
  if (total > MAX_STEPS_TOTAL) add('steps', `at most ${MAX_STEPS_TOTAL} steps in all, branches included`)
  return errors
}
