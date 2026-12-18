// The engine (notifications.md, section 5): a loop on the server's own event loop that advances due runs, hands
// deliveries to the senders and writes what the providers answered. Every slice is one synchronous transaction on
// the raw `bun:sqlite` database, with no `await` inside, so no request runs in the middle of it, and it stops taking
// new work after a few milliseconds so launch answers go out between slices.
//
// What a slice does, in order: write the provider answers that arrived since the last one, write the launches
// `NOTIFY_LAUNCH` collected, advance due runs, then pick due deliveries and mark them `sending`. After the COMMIT the
// picked deliveries are handed to the senders. Their answers go to an in-memory queue for the next slice.
//
// The same slice writes the webhook events that waited (`webhooks.ts`) and picks the due ones, which go out after the
// COMMIT like deliveries, and once the UTC day changes it deletes expired rows, at most 500 per slice (`retention.ts`).
//
// A step's effects and the run's next step commit together. Sending is at least once: a crash after the `sending`
// commit sends the delivery again, with the same collapse id, so the repeat replaces the first notification.
import type { Database } from 'bun:sqlite'
import { AUDIENCE_CHUNK, resolveAudiences } from './audience'
import {
  activityOf,
  addActivity,
  batchRow,
  closeBatch,
  firstScope,
  openBatch,
  releaseOwned,
  scopeOf,
  takeBatch,
  type BatchRow,
  type JoinedState,
  type OwnerState,
} from './batch'
import { recordEvent } from './events'
import { binaryKey } from './installs'
import { unreadCount, writeInboxMessage } from './inbox'
import { ulid } from './ids'
import type { Frame } from './sockets'
import { silentSkipReason, ttlOf, type PushContent, type PushOptions } from './payload'
import { blocked, readPreferences, type Channel, type Preferences } from './preferences'
import { expandDueSchedules, nextScheduleAt } from './schedules'
import { HOLD_RECHECK_MS, refreshMessage, writeAnswer, type DeliveryJob } from './senders'
import type { NotifyState } from './routes'
import {
  conditionsHold,
  validZone,
  windowOpensAt,
  type Field,
  type InboxOp,
  type Op,
  type PushOp,
  type Scope,
} from './steps'
import { retentionStep } from './retention'
import { renderTemplate, TemplateError } from './templates'
import { pickEvents, writeEventAnswer, EVENT_BATCH, type EventJob } from './webhooks'
import { compiledVersion, type Compiled } from './workflows'

/** A slice takes no new run once this long has passed. Starting value (N9) until the spike measures launch p95. */
export const SLICE_BUDGET_MS = 6
/** The most due runs one slice reads. */
const MAX_DUE_RUNS = 200
/** The most deliveries one slice marks `sending`. Starting value until the spike measures the senders' rates. */
const MAX_DELIVERIES_PER_SLICE = 200
/** Deliveries marked `sending` and not answered yet are capped, so a crash resends a bounded few. Starting value. */
const MAX_SENDING = 1000
/** Launch updates one slice writes. */
const LAUNCH_BATCH = 200
/** With nothing due the engine sleeps until the earliest `wake_at`, at most this long. */
const MAX_SLEEP_MS = 30_000
/** After an error the engine tries again this long later. */
const RETRY_AFTER_ERROR_MS = 30_000
/** Runs keep their last 20 log entries. */
const LOG_ENTRIES = 20
/** The workflow key of a run made by `POST …/test`: its one push step is built from its trigger. */
export const TEST_WORKFLOW = '_test'
/** Most failed update ids kept per install. */
const MAX_FAILURES = 20

/** Test-only seams: a crash before or after the `sending` commit, and a clock for the slice budget. */
export interface EngineHooks {
  /** Throws to roll the slice back, as a crash before the commit does. */
  beforeCommit?: () => void
  /** Returns true to skip the sends, as a crash right after the commit does. */
  afterCommit?: () => boolean
  /** The monotonic clock the slice budget reads, in milliseconds. */
  monotonic?: () => number
  sliceBudgetMs?: number
  /** Installs one pass over an audience reads in a slice. A test lowers it to stop in the middle. */
  audienceChunk?: number
}

export interface EngineDeps {
  db: Database
  state: NotifyState
  hooks?: EngineHooks
  /** False in the tests, which call `slice()` themselves. */
  timer: boolean
  log: (line: string) => void
}

export interface Engine {
  /** One slice, then the sends it started. A second slice writes their answers. */
  slice(now?: Date): Promise<void>
  /** Starts the loop (when `timer`) after putting runs and deliveries a crash left back. */
  start(): void
  /** Tells the loop there is work. A route calls it after it writes a run. */
  wake(): void
  /** Stops the loop, lets the slice and the sends in flight end, writes their answers and closes the sessions. */
  stop(): Promise<void>
  /** Writes every launch still in memory. */
  flushLaunches(): void
}

interface RunRow {
  id: string
  trigger_id: string
  app_id: string
  workflow_key: string
  version: number
  recipient: string
  installs: string | null
  state: string
  step: number
  extra: string | null
  wake_at: string | null
  log: string | null
}

/** A push as the `push` function writes it: its text is already rendered. */
interface PushStep {
  title?: string
  body?: string
  url?: string
  data?: Record<string, string>
  options?: PushOptions
  /** The id of the message the step writes, when the caller needs it before the engine runs. */
  messageId?: string
}

interface InstallRow {
  install_id: string
  provider: 'apns' | 'fcm'
  device_token: string | null
  permission: string
  platform: string
  framework: string
  sdk_version: string
  channel: string | null
  binary_version: string | null
  locale: string | null
  timezone: string | null
}

/** What a run's step reads and a failed step reports. `reason` is a short code, never a value from the data. */
class RunFailure extends Error {
  constructor(readonly reason: string) {
    super(reason)
  }
}

/** How many rendered fields of triggers are kept, and how many triggers' data. */
const MAX_RENDERED = 500

interface LogEntry {
  step: number
  outcome: string
  reason?: string
  at: string
}

interface DueDelivery {
  message_id: string
  install_id: string
  provider: 'apns' | 'fcm'
  attempts: number
  app_id: string
  workflow_key: string | null
  title: string | null
  body: string | null
  url: string | null
  data: string | null
  options: string | null
  created_at: string
  device_token: string | null
  token_kind: 'token' | 'fid' | null
  apns_environment: 'production' | 'sandbox' | null
}

const iso = (ms: number) => new Date(ms).toISOString()

/** `POST …/test`: writes a trigger and a run for one install and returns the id of the message it will write. */
export function enqueueTestPush(
  db: Database,
  input: {
    appId: string
    installId: string
    title: string
    body: string
    actor: string
    now: Date
    /** How the push is sent. The route never sets it; a test reaches silent pushes through it until workflows exist. */
    options?: PushOptions
  },
): string | null {
  const at = input.now.toISOString()
  return db.transaction((): string | null => {
    const install = db
      .query('SELECT 1 AS found FROM notify_installs WHERE install_id = ? AND app_id = ?')
      .get(input.installId, input.appId)
    if (!install) return null
    const messageId = ulid(input.now.getTime())
    const triggerId = ulid(input.now.getTime())
    db.query(
      `INSERT INTO notify_triggers (id, app_id, workflow_key, version, data, status, actor, created_at)
       VALUES (?, ?, ?, 0, ?, 'ready', ?, ?)`,
    ).run(
      triggerId,
      input.appId,
      TEST_WORKFLOW,
      JSON.stringify({ title: input.title, body: input.body, options: input.options }),
      input.actor,
      at,
    )
    db.query(
      `INSERT INTO notify_runs (id, trigger_id, app_id, workflow_key, version, recipient, installs, state, step, extra,
         wake_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, 'waiting', 0, ?, ?, ?, ?)`,
    ).run(
      ulid(input.now.getTime()),
      triggerId,
      input.appId,
      TEST_WORKFLOW,
      `i:${input.installId}`,
      JSON.stringify([input.installId]),
      JSON.stringify({ messageId }),
      at,
      at,
      at,
    )
    db.query('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(
      at,
      input.actor,
      'notify.test',
      input.appId,
      JSON.stringify({ messageId }),
    )
    return messageId
  })()
}

export function createEngine(deps: EngineDeps): Engine {
  const { db, state, hooks, log } = deps
  const budgetMs = hooks?.sliceBudgetMs ?? SLICE_BUDGET_MS
  const monotonic = hooks?.monotonic ?? (() => performance.now())

  let timer: ReturnType<typeof setTimeout> | null = null
  let looping = false
  let stopped = false
  let chain: Promise<unknown> = Promise.resolve()
  let busy = false
  let wakeAsked = false
  /** The UTC day whose retention pass has finished. A new day, or a restart, starts a pass. */
  let retentionDay: string | null = null
  /** Runs a batch changed during the slice, which the slice reads again before it advances them. */
  const touched = new Set<string>()
  /** Frames for open sockets, held until the slice that wrote their messages commits. */
  const frames: { appId: string; recipient: string; frame: Frame }[] = []

  // ---- Steps ---------------------------------------------------------------------------------------------------

  function appendLog(run: RunRow, entry: LogEntry): string {
    const entries = JSON.parse(run.log ?? '[]') as LogEntry[]
    entries.push(entry)
    return JSON.stringify(entries.slice(-LOG_ENTRIES))
  }

  const INSTALL_COLUMNS =
    'install_id, provider, device_token, permission, platform, framework, sdk_version, channel, binary_version, locale, timezone'

  function installsOf(run: RunRow): InstallRow[] {
    if (run.installs !== null) {
      return db
        .query(
          `SELECT ${INSTALL_COLUMNS} FROM notify_installs WHERE app_id = ? AND install_id IN (SELECT value FROM json_each(?))`,
        )
        .all(run.app_id, run.installs) as InstallRow[]
    }
    const [kind, id] = [run.recipient.slice(0, 1), run.recipient.slice(2)]
    return db
      .query(
        `SELECT ${INSTALL_COLUMNS} FROM notify_installs WHERE app_id = ? AND ${kind === 'u' ? 'user_id' : 'install_id'} = ?
         ORDER BY updated_at DESC, install_id`,
      )
      .all(run.app_id, id) as InstallRow[]
  }

  function recentSilent(installId: string, since: string): number {
    const row = db
      .query(
        `SELECT COUNT(*) AS n FROM notify_deliveries d JOIN notify_messages m ON m.id = d.message_id
         WHERE d.install_id = ? AND m.created_at > ? AND json_extract(m.options, '$.silent') = 1`,
      )
      .get(installId, since) as { n: number }
    return row.n
  }

  /** The push step: one message, and one delivery for each install that can show it. Returns the outcome for the log. */
  function push(
    run: RunRow,
    step: PushStep,
    now: Date,
    installs: InstallRow[],
  ): { outcome: string; reason?: string; messageId: string } {
    const at = now.toISOString()
    const options: PushOptions = { ...step.options }
    const silent = options.silent === true
    const hourAgo = iso(now.getTime() - 3_600_000)
    const skipped: string[] = []
    const targets: InstallRow[] = []
    for (const install of installs) {
      let reason: string | null = null
      if (install.device_token === null) reason = 'no_token'
      else if (!silent && install.permission === 'denied') reason = 'permission_denied'
      else if (silent)
        reason = silentSkipReason(
          { ...install, sdkVersion: install.sdk_version },
          recentSilent(install.install_id, hourAgo),
        )
      if (reason === null) targets.push(install)
      else skipped.push(reason)
    }
    if (installs.length === 0) skipped.push('no_install')
    // `inbox_unread` is the recipient's unread inbox count now, which includes an inbox message an earlier step wrote.
    if (options.badge === 'inbox_unread') {
      options.badge = unreadCount(db, run.app_id, run.recipient)
    }
    const id = step.messageId ?? ulid(now.getTime())
    const reason = targets.length === 0 ? (skipped[0] ?? 'no_install') : null
    db.query(
      `INSERT INTO notify_messages (id, run_id, app_id, workflow_key, channel, recipient, status, reason, title, body, url,
         data, options, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, 'push', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)`,
    ).run(
      id,
      run.id,
      run.app_id,
      run.workflow_key === TEST_WORKFLOW ? null : run.workflow_key,
      run.recipient,
      targets.length === 0 ? 'skipped' : 'queued',
      reason,
      step.title ?? null,
      step.body ?? null,
      step.url ?? null,
      step.data === undefined ? null : JSON.stringify(step.data),
      JSON.stringify(options),
      at,
    )
    for (const install of targets) {
      db.query(
        `INSERT INTO notify_deliveries (message_id, install_id, provider, status, attempts) VALUES (?, ?, ?, 'queued', 0)`,
      ).run(id, install.install_id, install.provider)
    }
    if (targets.length === 0) {
      recordEvent(
        db,
        'message.skipped',
        run.app_id,
        () => ({
          kind: 'message',
          id,
          runId: run.id,
          workflow: run.workflow_key === TEST_WORKFLOW ? null : run.workflow_key,
          channel: 'push',
          recipient: run.recipient,
          status: 'skipped',
          reason,
        }),
        at,
      )
      return { outcome: 'skipped', reason: reason ?? undefined, messageId: id }
    }
    return { outcome: 'queued', messageId: id }
  }

  /** A message a preference turned off: written so the log shows it, with no content and no delivery. */
  function skipForPreference(run: RunRow, channel: Channel, now: Date): string {
    const at = now.toISOString()
    const id = ulid(now.getTime())
    db.query(
      `INSERT INTO notify_messages (id, run_id, app_id, workflow_key, channel, recipient, status, reason, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'skipped', 'preference', ?7, ?7)`,
    ).run(id, run.id, run.app_id, run.workflow_key, channel, run.recipient, at)
    recordEvent(
      db,
      'message.skipped',
      run.app_id,
      () => ({
        kind: 'message',
        id,
        runId: run.id,
        workflow: run.workflow_key,
        channel,
        recipient: run.recipient,
        status: 'skipped',
        reason: 'preference',
      }),
      at,
    )
    return id
  }

  // Rendered fields that read only `data` are the same for every run of a trigger, so they are rendered once.
  const rendered = new Map<string, string>()
  const triggerData = new Map<string, Record<string, unknown>>()

  function dataOf(triggerId: string): Record<string, unknown> {
    let data = triggerData.get(triggerId)
    if (data === undefined) {
      const row = db.query('SELECT data FROM notify_triggers WHERE id = ?').get(triggerId) as {
        data: string | null
      } | null
      data = JSON.parse(row?.data ?? '{}') as Record<string, unknown>
      if (triggerData.size >= MAX_RENDERED) triggerData.delete(triggerData.keys().next().value as string)
      triggerData.set(triggerId, data)
    }
    return data
  }

  /** Everything one advance of a run reads about its recipient, read once and only when a step asks. */
  function context(run: RunRow, refs: Record<string, RefState>, batchOf: () => OwnerState | undefined) {
    let installs: InstallRow[] | null = null
    let user: { timezone: string | null; locale: string | null; properties: string | null } | null | undefined
    const installsNow = () => (installs ??= installsOf(run))
    const userNow = () => {
      if (user === undefined && run.recipient.startsWith('u:')) {
        user = db
          .query('SELECT timezone, locale, properties FROM notify_users WHERE app_id = ? AND user_id = ?')
          .get(run.app_id, run.recipient.slice(2)) as typeof user
      }
      return user ?? null
    }
    /** The user's own zone, then the zone of their most recently registered install, then UTC. */
    const zone = (): string => {
      for (const candidate of [userNow()?.timezone, installsNow()[0]?.timezone]) {
        if (candidate && validZone(candidate)) return candidate
      }
      return 'UTC'
    }
    const scope = (): Scope => {
      const recipient: Record<string, unknown> = {}
      const properties = userNow()?.properties
      if (properties) Object.assign(recipient, JSON.parse(properties) as Record<string, unknown>)
      const first = installsNow()[0]
      Object.assign(recipient, {
        kind: run.recipient.startsWith('u:') ? 'user' : 'install',
        id: run.recipient.slice(2),
        locale: userNow()?.locale ?? first?.locale ?? null,
        timezone: zone(),
      })
      const only = installsNow().length === 1 ? installsNow()[0] : undefined
      const statuses: Scope['refs'] = {}
      for (const [name, ref] of Object.entries(refs)) {
        const message =
          ref.messageId === undefined
            ? null
            : (db.query('SELECT status FROM notify_messages WHERE id = ?').get(ref.messageId) as {
                status: string
              } | null)
        statuses[name] = { status: message?.status ?? ref.status ?? 'unknown' }
      }
      // After a batch step the templates also read its activities, actors and totals.
      const batch = batchOf()
      const digest = batch !== undefined && batch.phase !== 'final' ? batch.scope : undefined
      return {
        ...digest,
        data: dataOf(run.trigger_id),
        recipient,
        ...(only === undefined
          ? {}
          : {
              install: {
                platform: only.platform,
                channel: only.channel,
                binaryVersion: only.binary_version,
                framework: only.framework,
              },
            }),
        refs: statuses,
      }
    }
    return { installs: installsNow, zone, scope }
  }

  interface RefState {
    messageId?: string
    status?: string
  }

  /** Renders one field of a step, or null when the step has none. A bad template fails the run. */
  function render(run: RunRow, pc: number, name: string, field: Field | undefined, scope: () => Scope): string | null {
    if (field === undefined) return null
    const { parsed } = field
    const shared = [...parsed.roots].every((root) => root === 'data')
    const cacheKey = `${run.trigger_id}\u0000${pc}\u0000${name}`
    if (shared) {
      const kept = rendered.get(cacheKey)
      if (kept !== undefined) return kept
    }
    let text: string
    try {
      text = renderTemplate(parsed, { ...scope() })
    } catch (error) {
      if (error instanceof TemplateError) throw new RunFailure('render_error')
      throw error
    }
    if (shared) {
      if (rendered.size >= MAX_RENDERED) rendered.delete(rendered.keys().next().value as string)
      rendered.set(cacheKey, text)
    }
    return text
  }

  function renderStep(
    run: RunRow,
    pc: number,
    op: PushOp | InboxOp,
    scope: () => Scope,
  ): { title?: string; body?: string; url?: string; data?: Record<string, string> } {
    const made: { title?: string; body?: string; url?: string; data?: Record<string, string> } = {}
    for (const name of ['title', 'body', 'url'] as const) {
      const text = render(run, pc, name, op[name], scope)
      if (text !== null) made[name] = text
    }
    const names = Object.keys(op.data)
    if (names.length > 0) {
      made.data = {}
      for (const name of names) made.data[name] = render(run, pc, `data.${name}`, op.data[name], scope) as string
    }
    return made
  }

  /** The most a rendered throttle key may be. */
  const MAX_KEY_CHARS = 64

  /** Counts a run in a throttle window. True when it may go on, false when the window is full. */
  function throttle(run: RunRow, key: string, seconds: number, limit: number, now: Date): boolean {
    const at = now.toISOString()
    const current = db
      .query(
        `SELECT window_start, count, run_ids FROM notify_throttles
         WHERE app_id = ? AND workflow_key = ? AND recipient = ? AND throttle_key = ? AND window_start > ? AND window_start <= ?
         ORDER BY window_start DESC LIMIT 1`,
      )
      .get(run.app_id, run.workflow_key, run.recipient, key, iso(now.getTime() - seconds * 1000), at) as {
      window_start: string
      count: number
      run_ids: string | null
    } | null
    if (!current) {
      db.query(
        `INSERT INTO notify_throttles (app_id, workflow_key, recipient, throttle_key, window_start, count, run_ids)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      ).run(run.app_id, run.workflow_key, run.recipient, key, at, JSON.stringify([run.id]))
      return true
    }
    const ids = JSON.parse(current.run_ids ?? '[]') as string[]
    // A step run again after a crash is already counted.
    if (ids.includes(run.id)) return true
    if (current.count >= limit) return false
    ids.push(run.id)
    db.query(
      `UPDATE notify_throttles SET count = ?, run_ids = ?
       WHERE app_id = ? AND workflow_key = ? AND recipient = ? AND throttle_key = ? AND window_start = ?`,
    ).run(ids.length, JSON.stringify(ids), run.app_id, run.workflow_key, run.recipient, key, current.window_start)
    return true
  }

  /** The longest a `delay` may wait. */
  const MAX_DELAY_MS = 365 * 86_400_000

  /** Runs a run's steps from its current one, until it waits, ends or fails. */
  function advance(run: RunRow, now: Date): void {
    const at = now.toISOString()
    let logText = run.log
    let pc = run.step
    const log = (entry: Omit<LogEntry, 'at' | 'step'>, step = pc) => {
      logText = appendLog({ ...run, log: logText }, { step, ...entry, at })
    }
    const save = (state: string, wakeAt: string | null, extra: string | null, reason: string | null = null) => {
      db.query(
        'UPDATE notify_runs SET state = ?, step = ?, wake_at = ?, extra = ?, log = ?, updated_at = ? WHERE id = ?',
      ).run(state, pc, wakeAt, extra, logText, at, run.id)
      if ((state === 'done' || state === 'failed') && run.workflow_key !== TEST_WORKFLOW) {
        recordEvent(
          db,
          state === 'done' ? 'run.completed' : 'run.failed',
          run.app_id,
          () => ({
            kind: 'run',
            id: run.id,
            workflow: run.workflow_key,
            recipient: run.recipient,
            state,
            reason,
          }),
          at,
        )
      }
    }

    if (run.workflow_key === TEST_WORKFLOW) {
      // A test push has one step, built from its trigger, and no templates or preferences.
      const data = dataOf(run.trigger_id) as { title?: string; body?: string; options?: PushOptions }
      const extra = JSON.parse(run.extra ?? '{}') as { messageId?: string }
      const result = push(
        run,
        { title: data.title, body: data.body, options: data.options, messageId: extra.messageId },
        now,
        installsOf(run),
      )
      log({ outcome: result.outcome, reason: result.reason })
      pc = 1
      save('done', null, run.extra)
      return
    }

    const compiled: Compiled | null = compiledVersion(db, run.app_id, run.workflow_key, run.version)
    if (compiled === null) {
      log({ outcome: 'failed', reason: 'no_workflow' })
      save('failed', null, run.extra, 'no_workflow')
      return
    }
    const { program, meta } = compiled
    const extra = JSON.parse(run.extra ?? '{}') as {
      refs?: Record<string, RefState>
      batch?: OwnerState
      joined?: JoinedState
    }
    const refs = extra.refs ?? {}
    const here = context(run, refs, () => extra.batch)
    // A run that owns a batch and ends in its first pass hands the batch to a joined run.
    const abandon = () => {
      if (extra.batch?.phase === 'first') releaseOwned(db, run.id, false, now.getTime(), touched)
    }
    // After the first pass of a `sendFirst` owner, it goes back to its batch step to wait for the window.
    const reopen = (): boolean => {
      const state = extra.batch
      if (state?.phase !== 'first') return false
      state.phase = 'final'
      pc = state.step
      return true
    }
    let preferences: Preferences | null = null
    try {
      while (pc < program.length || reopen()) {
        const op: Op = program[pc] as Op
        if (op.kind === 'jump') {
          pc = op.to
          continue
        }
        if (!conditionsHold(op.conditions, here.scope())) {
          log({ outcome: 'skipped', reason: 'conditions' })
          if (op.ref !== undefined) refs[op.ref] = { status: 'skipped' }
          pc = op.kind === 'branch' ? op.end : pc + 1
          continue
        }
        const step = pc
        switch (op.kind) {
          case 'branch': {
            const chosen = op.cases.findIndex((entry) => conditionsHold(entry.conditions, here.scope()))
            log({ outcome: 'branch', reason: chosen === -1 ? 'default' : `branch ${chosen + 1}` })
            if (op.ref !== undefined) refs[op.ref] = { status: 'done' }
            pc = chosen === -1 ? op.otherwise : (op.cases[chosen] as { to: number }).to
            break
          }
          case 'throttle': {
            const key = render(run, step, 'key', op.key, here.scope) ?? ''
            if (key.length > MAX_KEY_CHARS) throw new RunFailure('key_too_long')
            if (!throttle(run, key, op.seconds, op.limit, now)) {
              if (op.ref !== undefined) refs[op.ref] = { status: 'throttled' }
              log({ outcome: 'exited', reason: 'throttled' })
              pc = step
              abandon()
              save('exited', null, JSON.stringify({ ...extra, refs }))
              return
            }
            log({ outcome: 'passed' })
            if (op.ref !== undefined) refs[op.ref] = { status: 'done' }
            pc++
            break
          }
          case 'batch': {
            const nowMs = now.getTime()
            const state = extra.batch
            if (state !== undefined && state.step === step && state.phase === 'final') {
              // The owner is back at its batch step: wait for the window, or take what the batch holds.
              let handed = state.handed
              if (handed === undefined) {
                const row = batchRow(db, run.app_id, run.workflow_key, run.recipient, state.key)
                if (row !== null && row.run_id === run.id) {
                  if (Date.parse(row.closes_at) > nowMs) {
                    log({ outcome: 'waiting', reason: row.closes_at }, step)
                    pc = step
                    save('waiting', row.closes_at, JSON.stringify({ ...extra, refs }))
                    return
                  }
                  handed = takeBatch(db, row)
                } else handed = { activities: [], total: 0, actors: [] }
              }
              if (handed.total === 0) {
                if (op.ref !== undefined) refs[op.ref] = { status: 'empty' }
                log({ outcome: 'exited', reason: 'empty_batch' })
                pc = step
                save('exited', null, JSON.stringify({ ...extra, refs }))
                return
              }
              state.scope = scopeOf(handed, op.render)
              delete state.handed
              state.phase = 'digest'
              if (op.ref !== undefined) refs[op.ref] = { status: 'done' }
              log({ outcome: 'passed', reason: 'digest' })
              pc++
              break
            }
            const key = render(run, step, 'key', op.key, here.scope) ?? ''
            if (key.length > MAX_KEY_CHARS) throw new RunFailure('key_too_long')
            let row: BatchRow | null = batchRow(db, run.app_id, run.workflow_key, run.recipient, key)
            // A window that has ended but whose owner has not run yet is closed here, and this run opens the next one.
            if (row !== null && Date.parse(row.closes_at) <= nowMs) {
              closeBatch(db, row, nowMs, touched)
              row = null
            }
            const activity = activityOf(db, run.id, run.trigger_id, dataOf(run.trigger_id))
            if (row === null) {
              openBatch(db, run, key, nowMs + op.seconds * 1000, nowMs, op.sendFirst ? null : activity)
              extra.batch = op.sendFirst
                ? { step, key, phase: 'first', own: false, scope: firstScope(activity) }
                : { step, key, phase: 'final', own: true }
              log({ outcome: 'batch', reason: 'opened' })
              if (op.sendFirst) pc++
              break
            }
            const total = addActivity(db, row, activity)
            extra.joined = { key, opened: row.opened_at }
            if (op.ref !== undefined) refs[op.ref] = { status: 'batched' }
            log({ outcome: 'exited', reason: 'batched' })
            pc = step
            save('exited', null, JSON.stringify({ ...extra, refs }))
            if (total >= op.maxItems) {
              closeBatch(db, batchRow(db, run.app_id, run.workflow_key, run.recipient, key) as BatchRow, nowMs, touched)
            }
            return
          }
          case 'delay': {
            let wakeMs = now.getTime()
            if (op.seconds !== undefined) wakeMs += op.seconds * 1000
            else if (op.until !== undefined) {
              const text = render(run, step, 'until', op.until, here.scope) as string
              wakeMs = Date.parse(text)
              if (Number.isNaN(wakeMs)) throw new RunFailure('bad_until')
              if (wakeMs - now.getTime() > MAX_DELAY_MS) throw new RunFailure('delay_too_long')
            } else if (op.window !== undefined) wakeMs = windowOpensAt(now.getTime(), here.zone(), op.window)
            if (op.ref !== undefined) refs[op.ref] = { status: 'done' }
            pc++
            if (wakeMs > now.getTime()) {
              log({ outcome: 'waiting', reason: iso(wakeMs) }, step)
              save('waiting', iso(wakeMs), JSON.stringify({ ...extra, refs }))
              return
            }
            log({ outcome: 'passed' }, step)
            break
          }
          case 'push':
          case 'inbox': {
            const channel: Channel = op.kind
            preferences ??= readPreferences(db, run.app_id, run.recipient)
            let result: { outcome: string; reason?: string; messageId: string }
            if (
              blocked(preferences, {
                workflow: run.workflow_key,
                category: meta.category,
                required: meta.required,
                channel,
              })
            ) {
              result = { outcome: 'skipped', reason: 'preference', messageId: skipForPreference(run, channel, now) }
            } else {
              const text = renderStep(run, step, op, here.scope)
              if (op.kind === 'inbox') {
                const item = writeInboxMessage(db, run, text, now)
                // Sent to the recipient's open sockets once the slice commits.
                frames.push({ appId: run.app_id, recipient: run.recipient, frame: { type: 'message', item } })
                result = { outcome: 'sent', messageId: item.id }
              } else {
                const options: PushOptions = {}
                if (op.silent) options.silent = true
                if (op.sound !== undefined) options.sound = op.sound
                if (op.badge !== undefined) options.badge = op.badge
                if (op.collapseId !== undefined) options.collapseId = op.collapseId
                if (op.ttl !== undefined) options.ttl = op.ttl
                if (op.urgent !== undefined) options.urgent = op.urgent
                if (op.channelId !== undefined) options.channelId = op.channelId
                result = push(run, { ...text, options }, now, here.installs())
              }
            }
            log({ outcome: result.outcome, reason: result.reason })
            if (op.ref !== undefined) refs[op.ref] = { messageId: result.messageId }
            pc++
            break
          }
        }
      }
      log({ outcome: 'done' }, Math.max(0, program.length - 1))
      save('done', null, JSON.stringify({ ...extra, refs }))
    } catch (error) {
      if (!(error instanceof RunFailure)) throw error
      log({ outcome: 'failed', reason: error.reason })
      abandon()
      save('failed', null, JSON.stringify({ ...extra, refs }), error.reason)
    }
  }

  // ---- A slice ---------------------------------------------------------------------------------------------------

  function writeLaunches(now: Date): void {
    const day = now.toISOString().slice(0, 10)
    const update = db.query(
      `UPDATE notify_installs SET channel = ?3, binary_version = ?4, binary_key = ?5, update_id = ?6
       WHERE install_id = ?1 AND app_id = ?2
         AND (channel IS NOT ?3 OR binary_version IS NOT ?4 OR update_id IS NOT ?6)`,
    )
    const touch = db.query(
      'UPDATE notify_installs SET last_launch_day = ?3 WHERE install_id = ?1 AND app_id = ?2 AND last_launch_day IS NOT ?3',
    )
    for (const [installId, launch] of state.launches.drain(LAUNCH_BATCH)) {
      update.run(
        installId,
        launch.appId,
        launch.channel,
        launch.binaryVersion,
        binaryKey(launch.binaryVersion),
        launch.updateId,
      )
      touch.run(installId, launch.appId, day)
      const registered = db
        .query('SELECT 1 AS found FROM notify_installs WHERE install_id = ? AND app_id = ?')
        .get(installId, launch.appId)
      if (!registered) continue
      for (const updateId of launch.failedUpdateIds) {
        db.query(
          'INSERT OR IGNORE INTO notify_install_failures (install_id, update_id, reported_at) VALUES (?, ?, ?)',
        ).run(installId, updateId, now.toISOString())
      }
      if (launch.failedUpdateIds.length > 0) {
        db.query(
          `DELETE FROM notify_install_failures WHERE install_id = ?1 AND update_id NOT IN
             (SELECT update_id FROM notify_install_failures WHERE install_id = ?1 ORDER BY reported_at DESC, update_id LIMIT ${MAX_FAILURES})`,
        ).run(installId)
      }
    }
  }

  function jobOf(row: DueDelivery): DeliveryJob {
    const data = row.data === null ? {} : (JSON.parse(row.data) as Record<string, unknown>)
    const strings: Record<string, string> = {}
    for (const [key, value] of Object.entries(data))
      strings[key] = typeof value === 'string' ? value : JSON.stringify(value)
    return {
      appId: row.app_id,
      messageId: row.message_id,
      installId: row.install_id,
      provider: row.provider,
      token: row.device_token as string,
      tokenKind: row.token_kind ?? 'token',
      apnsEnvironment: row.apns_environment,
      tries: row.attempts,
      content: {
        messageId: row.message_id,
        workflowKey: row.workflow_key,
        title: row.title,
        body: row.body,
        url: row.url,
        data: strings,
        options: row.options === null ? {} : (JSON.parse(row.options) as PushOptions),
      } satisfies PushContent,
    }
  }

  /** Picks due deliveries: ends the expired, holds the ones behind a breaker or a pause, marks the rest `sending`. */
  function pickDeliveries(now: Date): { jobs: DeliveryJob[]; more: boolean } {
    const at = now.toISOString()
    const room = Math.min(MAX_DELIVERIES_PER_SLICE, MAX_SENDING - state.senders.pending)
    if (room <= 0) return { jobs: [], more: false }
    const rows = db
      .query(
        `SELECT d.message_id, d.install_id, d.provider, d.attempts, m.app_id, m.workflow_key, m.title, m.body, m.url, m.data,
           m.options, m.created_at, i.device_token, i.token_kind, i.apns_environment
         FROM notify_deliveries d
         JOIN notify_messages m ON m.id = d.message_id
         LEFT JOIN notify_installs i ON i.install_id = d.install_id
         WHERE d.status IN ('queued', 'delivery_attempted') AND (d.next_at IS NULL OR d.next_at <= ?1)
         ORDER BY d.next_at LIMIT ?2`,
      )
      .all(at, room) as DueDelivery[]
    const jobs: DeliveryJob[] = []
    const touched = new Set<string>()
    const end = (row: DueDelivery, reason: string) => {
      db.query(
        "UPDATE notify_deliveries SET status = 'undelivered', reason = ?3, next_at = NULL WHERE message_id = ?1 AND install_id = ?2",
      ).run(row.message_id, row.install_id, reason)
      touched.add(row.message_id)
    }
    const hold = (row: DueDelivery, untilMs: number) =>
      db
        .query('UPDATE notify_deliveries SET next_at = ?3 WHERE message_id = ?1 AND install_id = ?2')
        .run(row.message_id, row.install_id, iso(untilMs))
    for (const row of rows) {
      const options = row.options === null ? {} : (JSON.parse(row.options) as PushOptions)
      const expired = Date.parse(row.created_at) + ttlOf(options) * 1000 < now.getTime()
      if (row.device_token === null) {
        end(row, 'no_token')
        continue
      }
      const job = jobOf(row)
      const gate = state.senders.gate(job)
      if (gate.state === 'none') {
        end(row, 'no_credential')
      } else if (gate.state === 'broken') {
        // Behind an open breaker a delivery waits until its own ttl runs out.
        if (expired) end(row, 'credential_broken')
        else hold(row, now.getTime() + HOLD_RECHECK_MS)
      } else if (expired) {
        end(row, 'expired')
      } else if (gate.state === 'paused') {
        hold(row, gate.untilMs)
      } else {
        db.query(
          "UPDATE notify_deliveries SET status = 'sending', attempts = attempts + 1, next_at = NULL WHERE message_id = ?1 AND install_id = ?2",
        ).run(row.message_id, row.install_id)
        touched.add(row.message_id)
        jobs.push(job)
      }
    }
    for (const id of touched) refreshMessage(db, id, at)
    return { jobs, more: rows.length === room }
  }

  interface Slice {
    jobs: DeliveryJob[]
    events: EventJob[]
    more: boolean
    answered: number
    eventsAnswered: number
    /** The UTC day whose retention pass finished in this slice. */
    retained: string | null
  }

  function runSlice(now: Date): Slice {
    const started = monotonic()
    const at = now.toISOString()
    touched.clear()
    frames.length = 0
    let result: Slice = { jobs: [], events: [], more: false, answered: 0, eventsAnswered: 0, retained: null }
    db.transaction(() => {
      // The answers are taken out of the queue only after the commit: a rollback keeps them for the next slice.
      const answers = state.answers.slice()
      for (const answer of answers) writeAnswer(db, answer, now)
      const eventAnswers = state.eventAnswers.slice()
      for (const answer of eventAnswers) writeEventAnswer(db, answer, now)
      writeLaunches(now)
      // Audiences resolve before the runs, so a recipient written here can start in this same slice.
      const resolving = resolveAudiences(
        db,
        now,
        hooks?.audienceChunk ?? AUDIENCE_CHUNK,
        () => monotonic() - started >= budgetMs,
      )
      // Schedules expand before the runs too: a recipient whose local time has come starts in this slice.
      const scheduling = expandDueSchedules(db, now, () => monotonic() - started >= budgetMs)
      const due = db
        .query("SELECT * FROM notify_runs WHERE state = 'waiting' AND wake_at <= ? ORDER BY wake_at LIMIT ?")
        .all(at, MAX_DUE_RUNS) as RunRow[]
      let more = resolving || scheduling || due.length === MAX_DUE_RUNS
      for (const listed of due) {
        if (monotonic() - started >= budgetMs) {
          more = true
          break
        }
        let run = listed
        if (touched.has(run.id)) {
          // A batch handed this run something after it was listed.
          const fresh = db.query('SELECT * FROM notify_runs WHERE id = ?').get(run.id) as RunRow | null
          if (fresh === null || fresh.state !== 'waiting' || (fresh.wake_at ?? at) > at) continue
          run = fresh
        }
        const framesBefore = frames.length
        try {
          // A run that throws fails alone. Its writes roll back to this savepoint; the slice goes on.
          db.transaction(() => advance(run, now))()
        } catch (error) {
          frames.length = framesBefore
          log(`notifications: a run failed (${error instanceof Error ? error.name : 'error'})`)
          db.query("UPDATE notify_runs SET state = 'failed', attempts = attempts + 1, updated_at = ? WHERE id = ?").run(
            at,
            run.id,
          )
          try {
            releaseOwned(db, run.id, null, now.getTime(), touched)
          } catch {
            // The batch stays for the next owner check; the run is already failed.
          }
        }
      }
      const picked = pickDeliveries(now)
      const room = EVENT_BATCH - state.webhooks.pending
      const events = pickEvents(db, now, room, (id) => state.webhooks.has(id), state.webhooks.pending)
      // Once the UTC day changes, expired rows are deleted, 500 at a time, one step in each slice that has time left.
      let retained: string | null = null
      const day = at.slice(0, 10)
      if (retentionDay !== day) {
        if (monotonic() - started >= budgetMs) more = true
        else if (retentionStep(db, now).more) more = true
        else retained = day
      }
      hooks?.beforeCommit?.()
      result = {
        jobs: picked.jobs,
        events,
        more: more || picked.more || (room > 0 && events.length === room),
        answered: answers.length,
        eventsAnswered: eventAnswers.length,
        retained,
      }
    }).immediate()
    state.answers.splice(0, result.answered)
    state.eventAnswers.splice(0, result.eventsAnswered)
    if (result.retained !== null) retentionDay = result.retained
    // The messages are committed, so a socket never shows one that a rollback took back.
    for (const { appId, recipient, frame } of frames.splice(0)) state.sockets.publish(appId, recipient, frame)
    return result
  }

  /** Milliseconds until something is due, at most `MAX_SLEEP_MS`; 0 when work is waiting now. */
  function sleepFor(now: Date, more: boolean): number {
    if (more || state.answers.length > 0 || state.eventAnswers.length > 0) return 0
    const run = db.query("SELECT MIN(wake_at) AS at FROM notify_runs WHERE state = 'waiting'").get() as {
      at: string | null
    }
    const delivery = db
      .query("SELECT MIN(next_at) AS at FROM notify_deliveries WHERE status IN ('queued', 'delivery_attempted')")
      .get() as { at: string | null }
    // A delivery with no `next_at` is due now; a slice has just taken those it could.
    let earliest = MAX_SLEEP_MS
    for (const at of [run.at, delivery.at])
      if (at !== null) earliest = Math.min(earliest, Date.parse(at) - now.getTime())
    const event = db.query('SELECT MIN(next_at) AS at FROM notify_events WHERE sent_at IS NULL').get() as {
      at: string | null
    }
    if (event.at !== null) earliest = Math.min(earliest, Date.parse(event.at) - now.getTime())
    const schedule = nextScheduleAt(db)
    if (schedule !== null) earliest = Math.min(earliest, schedule - now.getTime())
    return Math.max(0, earliest)
  }

  async function oneSlice(now: Date, wait: boolean): Promise<number> {
    state.clock.override = wait ? now.getTime() : null
    try {
      const slice = runSlice(now)
      if (hooks?.afterCommit?.() !== true) {
        for (const job of slice.jobs) state.senders.dispatch(job)
        for (const job of slice.events) state.webhooks.dispatch(job)
      }
      if (wait) {
        await state.senders.idle()
        await state.webhooks.idle()
      }
      return sleepFor(now, slice.more)
    } finally {
      if (wait) state.clock.override = null
    }
  }

  /** Runs `work` after the slice before it, so two slices never overlap. */
  function exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = chain.then(work, work)
    chain = next.catch(() => undefined)
    return next
  }

  function schedule(delay: number) {
    if (stopped || !looping) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => void tick(), delay)
  }

  async function tick() {
    if (stopped) return
    busy = true
    wakeAsked = false
    let next: number
    try {
      next = await exclusive(() => oneSlice(new Date(), false))
    } catch (error) {
      log(
        `notifications: the engine failed (${error instanceof Error ? error.name : 'error'}); trying again in 30 seconds`,
      )
      next = RETRY_AFTER_ERROR_MS
    }
    busy = false
    // A wake that came while the slice ran is not lost.
    schedule(wakeAsked ? 0 : next)
  }

  function recover(): void {
    db.transaction(() => {
      db.query("UPDATE notify_runs SET state = 'waiting' WHERE state = 'running'").run()
      const sending = db.query("SELECT DISTINCT message_id FROM notify_deliveries WHERE status = 'sending'").all() as {
        message_id: string
      }[]
      db.query("UPDATE notify_deliveries SET status = 'queued', next_at = NULL WHERE status = 'sending'").run()
      const at = new Date().toISOString()
      for (const { message_id } of sending) refreshMessage(db, message_id, at)
    })()
  }

  const engine: Engine = {
    async slice(now = new Date()) {
      try {
        await exclusive(() => oneSlice(now, true))
      } catch (error) {
        log(`notifications: the engine failed (${error instanceof Error ? error.name : 'error'})`)
      }
    },
    start() {
      recover()
      state.wake = () => engine.wake()
      if (!deps.timer) return
      looping = true
      schedule(0)
    },
    wake() {
      if (!looping || stopped) return
      if (busy) wakeAsked = true
      else schedule(0)
    },
    async stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      await chain
      // Sends in flight get a few seconds; what is still out then is sent again after the next start.
      await Promise.race([
        Promise.all([state.senders.idle(), state.webhooks.idle()]),
        new Promise((resolve) => setTimeout(resolve, 5000).unref()),
      ])
      try {
        db.transaction(() => {
          const answers = state.answers.slice()
          for (const answer of answers) writeAnswer(db, answer, new Date())
          state.answers.splice(0, answers.length)
          const eventAnswers = state.eventAnswers.slice()
          for (const answer of eventAnswers) writeEventAnswer(db, answer, new Date())
          state.eventAnswers.splice(0, eventAnswers.length)
        })()
      } catch (error) {
        log(`notifications: the last answers were not written (${error instanceof Error ? error.name : 'error'})`)
      }
      await state.senders.close()
    },
    flushLaunches() {
      while (state.launches.size > 0) db.transaction(() => writeLaunches(new Date()))()
    },
  }
  return engine
}
