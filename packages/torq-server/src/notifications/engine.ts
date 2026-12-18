// The engine (notifications.md, section 5): a loop on the server's own event loop that advances due runs, hands
// deliveries to the senders and writes what the providers answered. Every slice is one synchronous transaction on
// the raw `bun:sqlite` database, with no `await` inside, so no request runs in the middle of it, and it stops taking
// new work after a few milliseconds so launch answers go out between slices.
//
// What a slice does, in order: write the provider answers that arrived since the last one, write the launches
// `NOTIFY_LAUNCH` collected, advance due runs, then pick due deliveries and mark them `sending`. After the COMMIT the
// picked deliveries are handed to the senders. Their answers go to an in-memory queue for the next slice.
//
// A step's effects and the run's next step commit together. Sending is at least once: a crash after the `sending`
// commit sends the delivery again, with the same collapse id, so the repeat replaces the first notification.
import type { Database } from 'bun:sqlite'
import { binaryKey } from './installs'
import { ulid } from './ids'
import { silentSkipReason, ttlOf, type PushContent, type PushOptions } from './payload'
import { HOLD_RECHECK_MS, refreshMessage, writeAnswer, type DeliveryJob } from './senders'
import type { NotifyState } from './routes'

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
  recipient: string
  installs: string | null
  step: number
  extra: string | null
  log: string | null
}

interface PushStep {
  type: 'push'
  title?: string
  body?: string
  url?: string
  data?: Record<string, string>
  options?: PushOptions
  /** The id of the message the step writes, when the caller needs it before the engine runs. */
  messageId?: string
}

type Step = PushStep

interface InstallRow {
  install_id: string
  provider: 'apns' | 'fcm'
  device_token: string | null
  permission: string
  platform: string
  framework: string
  sdk_version: string
}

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

  // ---- Steps ---------------------------------------------------------------------------------------------------

  /** The steps of a run's workflow. Workflows from the database arrive with PR 5; today only the test push has any. */
  function stepsOf(run: RunRow): Step[] | null {
    if (run.workflow_key !== TEST_WORKFLOW) return null
    const trigger = db.query('SELECT data FROM notify_triggers WHERE id = ?').get(run.trigger_id) as {
      data: string | null
    } | null
    const data = JSON.parse(trigger?.data ?? '{}') as { title?: string; body?: string; options?: PushOptions }
    const extra = JSON.parse(run.extra ?? '{}') as { messageId?: string }
    return [{ type: 'push', title: data.title, body: data.body, options: data.options, messageId: extra.messageId }]
  }

  function appendLog(run: RunRow, entry: LogEntry): string {
    const entries = JSON.parse(run.log ?? '[]') as LogEntry[]
    entries.push(entry)
    return JSON.stringify(entries.slice(-LOG_ENTRIES))
  }

  function installsOf(run: RunRow): InstallRow[] {
    const columns = 'install_id, provider, device_token, permission, platform, framework, sdk_version'
    if (run.installs !== null) {
      return db
        .query(
          `SELECT ${columns} FROM notify_installs WHERE app_id = ? AND install_id IN (SELECT value FROM json_each(?))`,
        )
        .all(run.app_id, run.installs) as InstallRow[]
    }
    const [kind, id] = [run.recipient.slice(0, 1), run.recipient.slice(2)]
    return db
      .query(
        `SELECT ${columns} FROM notify_installs WHERE app_id = ? AND ${kind === 'u' ? 'user_id' : 'install_id'} = ?`,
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
  function push(run: RunRow, step: PushStep, now: Date): { outcome: string; reason?: string } {
    const at = now.toISOString()
    const options: PushOptions = { ...step.options }
    const silent = options.silent === true
    const installs = installsOf(run)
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
      const unread = db
        .query(
          `SELECT COUNT(*) AS n FROM notify_messages WHERE app_id = ? AND recipient = ? AND channel = 'inbox'
             AND read_at IS NULL AND archived_at IS NULL`,
        )
        .get(run.app_id, run.recipient) as { n: number }
      options.badge = unread.n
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
    return targets.length === 0 ? { outcome: 'skipped', reason: reason ?? undefined } : { outcome: 'queued' }
  }

  /** Runs a run's steps from its current one. Every step here is synchronous, so a run ends in one call. */
  function advance(run: RunRow, now: Date): void {
    const at = now.toISOString()
    const steps = stepsOf(run)
    if (steps === null) {
      db.query("UPDATE notify_runs SET state = 'failed', log = ?, updated_at = ? WHERE id = ?").run(
        appendLog(run, { step: run.step, outcome: 'failed', reason: 'no_workflow', at }),
        at,
        run.id,
      )
      return
    }
    let logText = run.log
    let step = run.step
    for (; step < steps.length; step++) {
      const result = push(run, steps[step] as PushStep, now)
      logText = appendLog({ ...run, log: logText }, { step, outcome: result.outcome, reason: result.reason, at })
    }
    db.query(
      "UPDATE notify_runs SET state = 'done', step = ?, log = ?, wake_at = NULL, updated_at = ? WHERE id = ?",
    ).run(step, logText, at, run.id)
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
    more: boolean
    answered: number
  }

  function runSlice(now: Date): Slice {
    const started = monotonic()
    const at = now.toISOString()
    let result: Slice = { jobs: [], more: false, answered: 0 }
    db.transaction(() => {
      // The answers are taken out of the queue only after the commit: a rollback keeps them for the next slice.
      const answers = state.answers.slice()
      for (const answer of answers) writeAnswer(db, answer, now)
      writeLaunches(now)
      const due = db
        .query("SELECT * FROM notify_runs WHERE state = 'waiting' AND wake_at <= ? ORDER BY wake_at LIMIT ?")
        .all(at, MAX_DUE_RUNS) as RunRow[]
      let more = due.length === MAX_DUE_RUNS
      for (const run of due) {
        if (monotonic() - started >= budgetMs) {
          more = true
          break
        }
        try {
          // A run that throws fails alone. Its writes roll back to this savepoint; the slice goes on.
          db.transaction(() => advance(run, now))()
        } catch (error) {
          log(`notifications: a run failed (${error instanceof Error ? error.name : 'error'})`)
          db.query("UPDATE notify_runs SET state = 'failed', attempts = attempts + 1, updated_at = ? WHERE id = ?").run(
            at,
            run.id,
          )
        }
      }
      const picked = pickDeliveries(now)
      hooks?.beforeCommit?.()
      result = { jobs: picked.jobs, more: more || picked.more, answered: answers.length }
    }).immediate()
    state.answers.splice(0, result.answered)
    return result
  }

  /** Milliseconds until something is due, at most `MAX_SLEEP_MS`; 0 when work is waiting now. */
  function sleepFor(now: Date, more: boolean): number {
    if (more || state.answers.length > 0) return 0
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
    return Math.max(0, earliest)
  }

  async function oneSlice(now: Date, wait: boolean): Promise<number> {
    state.clock.override = wait ? now.getTime() : null
    try {
      const slice = runSlice(now)
      if (hooks?.afterCommit?.() !== true) for (const job of slice.jobs) state.senders.dispatch(job)
      if (wait) await state.senders.idle()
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
      await Promise.race([state.senders.idle(), new Promise((resolve) => setTimeout(resolve, 5000).unref())])
      try {
        db.transaction(() => {
          const answers = state.answers.slice()
          for (const answer of answers) writeAnswer(db, answer, new Date())
          state.answers.splice(0, answers.length)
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
