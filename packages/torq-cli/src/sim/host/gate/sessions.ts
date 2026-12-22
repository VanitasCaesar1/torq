// The sessions (docs/designs/sim-host.md, "A session"): who gets a slot, what a slot's messages do to the session that
// has it, the limits, and every way it ends. A session ends in one place, once. The result and the state that says so
// appear only when the check's files are written.
import type { Database } from 'bun:sqlite'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { maskAll } from '../../../ship/redact'
import { SHOT_NAMES, shotTitle } from '../../report/data'
import { writeSessionReport } from '../../report/write'
import { HEADLINES } from '../../text'
import type { SimResult } from '../../types'
import {
  filesOf,
  FIRST_SETTINGS,
  LIMITS,
  sentAssets,
  type EndedBy,
  type HostInfo,
  type Mark,
  type PageMessage,
  type RefusedInput,
  type Session,
  type Settings,
  type SlotMessage,
  type StartOrder,
  type Started,
} from '../protocol'
import { notFound, Refusal, tokenById, type Caller, type Token } from './auth'
import { openControl, type Control } from './control'
import { openDoings, type Doings } from './doings'
import { readVideos, type Evidence } from './evidence'
import { DISK_BYTES, type Files } from './files'
import type { Hello, Live } from './live'
import { finishLeftover, openRecorder, type Recorder, type VideoRecord } from './recorder'
import { givenResult, missingResult, writeCheck } from './results'
import type { Slot, SlotEvents } from './slots'
import { openTape, readTape, type Tape } from './tape'

export interface SessionsOptions {
  db: Database
  files: Files
  evidence: Evidence
  live: () => Live
  slots: () => Slot[]
  name: string
  idleMs: number
  maxMs: number
  keepMs: number
  keepBytes: number
  limits: { apkBytes: number; packageBytes: number; evidenceBytes: number }
  now: () => number
  random: (bytes: number) => Uint8Array
  freeBytes: () => number
  /** Values that must not reach a file or a viewer. */
  secrets: string[]
  log: (line: string) => void
}

export interface Sessions {
  claim: (token: Token, order: StartOrder) => Started
  list: (token: Token) => Session[]
  /** A session the caller may see, or a 404. Asking counts as use. */
  get: (caller: Caller, id: string) => Session
  stop: (caller: Caller, id: string, options: { evidence: boolean; force: boolean }) => Promise<Session>
  /** The sim's screen, at most a second old. */
  picture: (id: string) => Promise<Response>
  hello: (id: string, caller: Caller) => Hello | null
  /** What a person's page sent. Says why it is refused, or null. */
  page: (id: string, view: string, message: PageMessage) => RefusedInput | null
  heard: (id: string, view: string) => void
  drives: (id: string, view: string) => boolean
  /** An agent got a token: its daemon starts, now or when the session opens. */
  wantsAgent: (id: string) => void
  /**
   * A command of the agent's that the gate has read. Refuses it, or marks it and says where it goes. `done` is called
   * once the answer is here.
   */
  agent: (
    id: string,
    command: { change: boolean; tape: string | null },
  ) => { refused: 'not_open' | 'person' | 'person_gone' } | { slot: Slot; ended: AbortSignal; done: () => void }
  /** Why a person's turn refuses this now, for a command that got no answer. */
  taken: (id: string) => 'person' | 'person_gone' | null
  /** Tells everyone that the number of watchers changed. */
  watched: (id: string) => void
  slots: () => HostInfo['slots']
  events: SlotEvents
  tick: () => void
  /** Ends what a gate that was stopped left unfinished. */
  recover: () => Promise<void>
  /** For a gate that stops: breaks off what is being sent, and waits for the videos and the endings under way. */
  settled: () => Promise<void>
}

/** A session on its way: from the claim until it has ended. */
interface Active {
  session: Session
  token: number
  order: StartOrder
  /** Null for one that a stopped gate left. */
  slot: Slot | null
  claimedAt: number
  usedAt: number
  /** The start of the slot that got its first file. */
  boot: string | null
  abort: AbortController
  tape: Tape
  control: Control
  doings: Doings
  /** The same reading command again and again, which waits to be one mark. */
  reading: { text: string; count: number; at: number; last: number } | null
  /** The marks of an agent's reading. They don't count towards the end of the session. */
  reads: number
  agentWanted: boolean
  agentStarted: boolean
  recorder: Recorder
  settings: Settings
  /** The last picture asked for over HTTP. */
  screen: { at: number; png: Promise<Blob> } | null
  /** The check's screenshots, in the order they came. */
  shots: string[]
  /** When the slot's clock for the check began, on the gate's. */
  checkBegan: number | null
  steps: SimResult['steps']
  /** The last lines of the app's log. */
  log: string[]
  logBytes: number
  /** The check's result came, and its files are being written or are. */
  writing: Promise<void> | null
  ending: Promise<void> | null
  /** What it is now could not be written, for a disk that is full. It is tried again every tick. */
  unsaved: boolean
  /** Writes the session's report, until that has worked. */
  report: (() => Promise<void>) | null
  reporting: boolean
  reportTries: number
}

interface Row {
  id: string
  token: number
  slot: string
  state: string
  start_order: string
  claimed_at: number
  ended_at: number | null
  bytes: number
  /** The start of the slot that got its first file. */
  boot: string | null
}

const STARTING_MS = 600_000
/** An agent that starts and stops in a loop leaves evidence each round, which pushes older evidence out. */
const AGENT_CLAIMS = 30
const HOUR_MS = 3600_000
const SWEEP_MS = 600_000
/** What is marked besides an agent's reading. So nobody can fill the tape to hide what they do next. */
const MARKS = 5000
const SCREEN_MS = 1000
/** After this many marks for reading there are no more of them. */
const READ_MARKS = 1000
/** A reading that stays quiet this long is written. */
const READ_PAUSE_MS = 3000
/** With less than this left on the disk, sessions end while there is still room to write how. */
const LAST_BYTES = 512 * 1024 * 1024
/** The lines of the log a new viewer gets. */
const TAIL = 400
/** How often a report that could not be written is tried again, once the session itself could be. */
const REPORT_TRIES = 10
/** Four of them make an id. No look-alikes. */
const ID_LETTERS = '23456789abcdefghjkmnpqrstuvwxyz'
const ROW = 'id, token, slot, state, start_order, claimed_at, ended_at, bytes, boot'

/** The result of a check that ends without one, by how it ended. */
const NO_RESULT: Partial<Record<EndedBy, 'stopped' | 'sim_died'>> = {
  stopped: 'stopped',
  idle: 'stopped',
  too_long: 'stopped',
  revoked: 'stopped',
  not_started: 'sim_died',
  slot_died: 'sim_died',
  gate_restarted: 'sim_died',
}

export function openSessions(options: SessionsOptions): Sessions {
  const { db, files, evidence, now, log } = options
  const live = new Map<string, Active>()
  /** Which session has each slot. */
  const assigned = new Map<string, Active>()
  let sweptAt = now()
  /** The gate is stopping: what breaks off now is left for the next one. */
  let closing = false

  const mask = <T>(value: T): T => maskAll(value, options.secrets)
  const iso = (at: number): string => new Date(at).toISOString()
  const complain = (what: string, error: unknown): void =>
    log(`${what}: ${mask(error instanceof Error ? error.message : String(error))}`)

  // ---- what a session looks like ----------------------------------------------------------------------------------

  function describe(active: Active): Session {
    const { session, claimedAt, usedAt } = active
    if (session.state === 'ended') return session
    const latest = claimedAt + options.maxMs
    const idle = session.state === 'open' && options.live().viewers(session.id) === 0
    return {
      ...session,
      watchers: options.live().watchers(session.id),
      endsAt: iso(idle ? Math.min(latest, usedAt + options.idleMs) : latest),
    }
  }

  /**
   * Writes what the session is now. The database comes last, because a gate that starts repairs the sessions without an
   * `ended_at`. A full disk changes nothing for those who watch: `tick` tries again.
   */
  function store(active: Active): void {
    const session = describe(active)
    try {
      active.tape.flush()
      evidence.save(session)
      // Only `recover` needs the order, which may be 2 MB, and only until the session has ended.
      db.query(
        `UPDATE sessions SET state = ?1, result = ?2, bytes = ?3, message = ?4, ended_by = ?5, ended_at = ?6,
         start_order = CASE WHEN ?6 IS NULL THEN start_order ELSE '' END WHERE id = ?7`,
      ).run(
        session.state,
        session.result === null ? null : JSON.stringify(session.result),
        evidence.bytes(session.id),
        session.message,
        session.endedBy,
        session.endedAt === null ? null : Date.parse(session.endedAt),
        session.id,
      )
      active.unsaved = false
    } catch (error) {
      if (!active.unsaved) complain(`Session ${session.id} could not be saved. It is tried again`, error)
      active.unsaved = true
    }
  }

  function changed(active: Active): void {
    store(active)
    options.live().publish(active.session.id, { t: 'session', session: describe(active) })
  }

  /** Writes a mark at `at`, which is on the gate's clock. */
  function markAt(active: Active, at: number, kind: Mark['kind'], text: string, tone: Mark['tone'] = null): void {
    const added = active.tape.add(at - active.claimedAt, kind, text, tone)
    options.live().publish(active.session.id, { t: 'mark', mark: added })
    if (added.n - active.reads >= MARKS) void end(active, 'too_long')
  }

  function flushReading(active: Active): void {
    const { reading } = active
    if (reading === null) return
    active.reading = null
    if (active.reads >= READ_MARKS) return
    active.reads++
    const times = reading.count === 1 ? '' : ` (${reading.count} times)`
    markAt(active, reading.at, 'agent', `${reading.text}${times}`)
  }

  function mark(active: Active, kind: Mark['kind'], text: string, tone: Mark['tone'] = null): void {
    flushReading(active)
    active.doings.flush()
    markAt(active, now(), kind, text, tone)
  }

  /** Where a video begins: on the clock of the check's steps, or since the claim. */
  const offsetOf =
    ({ claimedAt, checkBegan }: Active) =>
    (part: 'check' | 'session', startedAt: number): number =>
      startedAt - (part === 'check' ? (checkBegan ?? claimedAt) : claimedAt)

  // ---- the check's result -------------------------------------------------------------------------------------------

  const about = ({ session, order }: Active) => ({ id: session.id, host: options.name, order })

  async function report(
    active: Active,
    made: { result: SimResult; crash: string | null; videos: VideoRecord[]; listed: boolean },
  ): Promise<void> {
    try {
      await writeCheck(evidence.folder(active.session.id), { ...made, log: active.log })
    } catch (error) {
      complain(`Session ${active.session.id}: its report was not written`, error)
    }
  }

  async function keepResult(active: Active, message: Extract<SlotMessage, { t: 'result' }>): Promise<void> {
    // What comes from here on belongs to the session, and the check's videos are whole before anybody gets the result.
    const videos = await active.recorder.to('session')
    const result = mask(givenResult(about(active), message))
    await report(active, { result, crash: mask(message.crash), videos, listed: true })
    active.session.result = result
    const tone = result.result === 'healthy' ? 'good' : result.result === 'inconclusive' ? null : 'bad'
    mark(active, 'step', HEADLINES[result.result], tone)
    // A gate that is killed while the session ends still has the result.
    if (active.ending === null) changed(active)
    else store(active)
  }

  // ---- the end ------------------------------------------------------------------------------------------------------

  /** The one way a session ends. Its slot is free at once; its state says `ended` when its files are written. */
  function end(active: Active, by: EndedBy, message: string | null = null): Promise<void> {
    if (active.ending !== null) return active.ending
    if (active.slot !== null && assigned.get(active.slot.name) === active) {
      assigned.delete(active.slot.name)
      active.abort.abort()
      // A slot that got a file is used up.
      if (active.boot !== null) active.slot.end()
    }
    // Not at once, so that `ending` is set when `finish` does something that would end the session again.
    active.ending = Promise.resolve()
      .then(() => finish(active, by, message))
      .catch((error) => complain(`Session ${active.session.id} did not end cleanly`, error))
    return active.ending
  }

  async function finish(active: Active, by: EndedBy, message: string | null): Promise<void> {
    const { session, order } = active
    if (active.writing !== null) await active.writing
    flushReading(active)
    active.doings.flush()
    // Its `session` tokens end with it.
    db.query("DELETE FROM tokens WHERE kind = 'session' AND session = ?").run(session.id)
    const folder = evidence.folder(session.id)
    const left = active.slot === null ? finishLeftover(folder, offsetOf(active)) : active.recorder.end()
    const videos = await left.catch((error: unknown): VideoRecord[] => {
      complain(`Session ${session.id}: its videos were not finished`, error)
      return []
    })
    // One that no slot took ran nothing, so it has nothing to report. It leaves only `session.json`.
    const ran = active.boot !== null
    const reason = NO_RESULT[by]
    const at = now()
    if (order.update !== null && session.result === null && reason !== undefined) {
      const times = { startedAt: iso(active.claimedAt), finishedAt: iso(at) }
      const result = mask(missingResult(about(active), { reason, steps: active.steps, ...times }))
      if (ran) await report(active, { result, crash: null, videos, listed: false })
      session.result = result
    }
    const ended: Session = {
      ...session,
      state: 'ended',
      endedAt: iso(at),
      endedBy: by,
      message,
      endsAt: null,
      watchers: 0,
      evidenceUntil: iso(at + options.keepMs),
      ...(ran ? {} : { report: false }),
    }
    const crash = existsSync(join(folder, 'crash.txt'))
      ? readFileSync(join(folder, 'crash.txt'), 'utf8').trimEnd()
      : null
    const input = { session: ended, marks: active.tape.marks, videos, crash, log: active.log }
    if (ran) {
      active.report = () => writeSessionReport(folder, input)
      await active
        .report()
        .then(() => (active.report = null))
        .catch((error) => complain(`Session ${session.id}: its report was not written`, error))
    }
    // From here on nothing waits, so nobody meets a session that has half ended.
    Object.assign(session, ended)
    store(active)
    options.live().end(session.id, { t: 'session', session })
    leave(active)
  }

  /** A session that has ended and is saved is on the disk alone. */
  function leave(active: Active): void {
    if (active.unsaved) return
    // The disk may have been full when the report was written. It has room again: the session was saved.
    if (active.report !== null && active.reportTries < REPORT_TRIES) {
      if (active.reporting) return
      active.reporting = true
      active.reportTries++
      void active
        .report()
        .then(() => {
          active.report = null
          store(active)
        })
        .catch(() => undefined)
        .finally(() => (active.reporting = false))
      return
    }
    live.delete(active.session.id)
    sweepEvidence()
  }

  /** Deletes what a session left. `session` when the database may not know yet that it has ended. */
  function removeEvidence(id: string, session: Session | null = null): void {
    live.delete(id)
    evidence.remove(id)
    // The row stays: it is what keeps a used start of a slot from getting a second session.
    db.query(
      `UPDATE sessions SET bytes = -1, result = NULL, start_order = '', state = 'ended',
         ended_at = coalesce(ended_at, ?), ended_by = coalesce(ended_by, ?) WHERE id = ?`,
    ).run(session === null ? null : Date.parse(session.endedAt ?? iso(now())), session?.endedBy ?? null, id)
  }

  /** What is too old goes, then the oldest until the rest fits. Never a session that has not ended. */
  function sweepEvidence(): void {
    const rows = db
      .query(`SELECT ${ROW} FROM sessions WHERE bytes >= 0 ORDER BY ended_at, rowid`)
      .all() as unknown as Row[]
    let total = 0
    const ended: Row[] = []
    for (const row of rows) {
      if (live.has(row.id)) total += evidence.bytes(row.id)
      else if (row.ended_at !== null && now() - row.ended_at > options.keepMs) removeEvidence(row.id)
      else {
        total += row.bytes
        ended.push(row)
      }
    }
    for (const row of ended) {
      if (total <= options.keepBytes) break
      removeEvidence(row.id)
      total -= row.bytes
    }
  }

  function sweep(): void {
    const needed = new Set<string>()
    for (const { order, token, ending } of live.values())
      if (ending === null) for (const { sha256 } of filesOf(order)) needed.add(files.path(token, sha256))
    files.sweep(needed)
    sweepEvidence()
  }

  // ---- a claim ------------------------------------------------------------------------------------------------------

  /** Every file the order names must be one this token stored, of the size it says and within the limits. */
  function checkFiles(token: number, order: StartOrder): void {
    const sizeOf = (sha256: string, declared: number | null = null): number => {
      const size = files.size(token, sha256)
      if (size === null || (declared !== null && size !== declared))
        throw new Refusal(400, 'missing_files', 'The order names a file that is not stored, or has another size')
      return size
    }
    if (sizeOf(order.build.apk) > options.limits.apkBytes)
      throw new Refusal(413, 'too_large', 'The APK is larger than 500 MB')
    for (const item of [order.update, order.broken]) {
      if (item === null) continue
      let total = sizeOf(item.bundle)
      for (const asset of sentAssets(item)) total += sizeOf(asset.sha256, asset.size)
      if (total > options.limits.packageBytes)
        throw new Refusal(413, 'too_large', 'The files of the update are larger than 100 MB together')
    }
  }

  /** The slot the next session gets, after the one that makes room for it has ended. */
  function takeSlot(token: Token): { slot: Slot; replaced: string | null } {
    const slots = options.slots()
    const free = slots.filter((slot) => !assigned.has(slot.name) && slot.condition().state !== 'off')
    const slot = free.find((entry) => entry.condition().state === 'ready') ?? free[0]
    if (slot !== undefined) return { slot, replaced: null }
    const own = [...assigned.values()].find(
      (entry) => entry.token === token.id && entry.session.state === 'open' && entry.control.holder().by !== 'person',
    )
    if (own !== undefined) {
      const taken = own.slot as Slot
      void end(own, 'replaced')
      return { slot: taken, replaced: own.session.id }
    }
    const busy = [...assigned.values()]
    if (busy.length === 0) {
      const reason = slots[0]?.condition().reason ?? null
      throw new Refusal(503, 'no_sim', `This host has no sim that can be used (${reason})`, { reason })
    }
    // The idle limit moves while a session is used. The maximum does not.
    const freeAt = iso(Math.min(...busy.map((entry) => entry.claimedAt + options.maxMs)))
    throw new Refusal(409, 'busy', 'Every sim of this host is in use', { freeAt })
  }

  /** The end of the app's log on the disk. */
  function tailOf(id: string): string[] {
    const file = join(evidence.folder(id), 'app.log')
    return existsSync(file) ? readFileSync(file, 'utf8').trimEnd().split('\n').slice(-TAIL) : []
  }

  /** A session with everything that belongs to it while it is on its way. */
  function begin(given: Pick<Active, 'session' | 'token' | 'order' | 'slot' | 'claimedAt' | 'steps'>): Active {
    const { session, order, claimedAt } = given
    const folder = evidence.folder(session.id)
    const first = order.update === null ? 'session' : order.video ? 'check' : null
    const active: Active = {
      ...given,
      usedAt: claimedAt,
      boot: null,
      abort: new AbortController(),
      tape: openTape(join(folder, 'tape.jsonl'), (error) =>
        complain(`Session ${session.id}: its tape could not be written. It is tried again`, error),
      ),
      control: openControl({
        now,
        open: () => active.session.state === 'open' && active.ending === null,
        send: (message) => active.slot?.send(message),
        changed: (event) => controlled(active, event),
      }),
      doings: openDoings({ now, mark: (at, text) => markAt(active, at, 'person', text) }),
      reading: null,
      // A gate that was stopped left its marks on the disk. They are not counted again.
      reads: 0,
      agentWanted: false,
      agentStarted: false,
      recorder: openRecorder({
        folder,
        now,
        first,
        offset: (part, startedAt) => offsetOf(active)(part, startedAt),
        log: (line) => log(`Session ${session.id}: ${mask(line)}`),
        problem: () => mark(active, 'step', 'The recording stopped', 'bad'),
      }),
      settings: { ...FIRST_SETTINGS },
      screen: null,
      shots: [],
      checkBegan: null,
      log: given.slot === null ? tailOf(session.id) : [],
      logBytes: 0,
      writing: null,
      ending: null,
      unsaved: false,
      report: null,
      reporting: false,
      reportTries: 0,
    }
    return active
  }

  function newId(): string {
    for (;;) {
      const id = [...options.random(4)].map((byte) => ID_LETTERS[byte % ID_LETTERS.length]).join('')
      if (db.query('SELECT 1 FROM sessions WHERE id = ?').get(id) === null) return id
    }
  }

  /** Every claim keeps its row, so the count holds over a restart of the gate. */
  function checkClaims(token: Token): void {
    if (token.kind !== 'agent') return
    const oldest = db
      .query(
        'SELECT claimed_at FROM sessions WHERE token = ? AND claimed_at > ? ORDER BY claimed_at DESC LIMIT 1 OFFSET ?',
      )
      .get(token.id, now() - HOUR_MS, AGENT_CLAIMS - 1) as { claimed_at: number } | null
    if (oldest === null) return
    const minutes = Math.ceil((oldest.claimed_at + HOUR_MS - now()) / 60_000)
    throw new Refusal(
      429,
      'too_many',
      `An agent token starts at most ${AGENT_CLAIMS} sessions in an hour. Try again in ${minutes} min`,
    )
  }

  // Everything here is synchronous, so two claims can't both see a free slot.
  function claim(token: Token, order: StartOrder): Started {
    checkFiles(token.id, order)
    if (options.freeBytes() < DISK_BYTES)
      throw new Refusal(507, 'disk_full', 'The host has less than 2 GB of free disk, so it starts no session')
    checkClaims(token)
    const { slot, replaced } = takeSlot(token)
    for (const { sha256 } of filesOf(order)) files.touch(token.id, sha256)
    const id = newId()
    const at = now()
    const { applicationId, versionName } = order.build
    const session: Session = mask({
      id,
      host: options.name,
      kind: order.update === null ? 'open' : 'check',
      state: 'starting',
      slot: slot.name,
      app: { applicationId, name: order.app.name, versionName, framework: order.app.framework },
      android: null,
      update: order.update === null ? null : { releaseId: order.update.releaseId, ...order.git },
      startedBy: token.name,
      watchers: 0,
      createdAt: iso(at),
      endsAt: iso(at + options.maxMs),
      endedAt: null,
      endedBy: null,
      message: null,
      result: null,
      evidenceUntil: iso(at + options.maxMs + options.keepMs),
    })
    db.query(
      `INSERT INTO sessions (id, kind, state, slot, token, start_order, created_at, claimed_at, bytes)
       VALUES (?, ?, 'starting', ?, ?, ?, ?, ?, 0)`,
    ).run(id, session.kind, slot.name, token.id, JSON.stringify(order), at, at)
    evidence.create(id)
    evidence.save(session)
    const active = begin({ session, token: token.id, order, slot, claimedAt: at, steps: [] })
    live.set(id, active)
    assigned.set(slot.name, active)
    send(active)
    return { session: describe(active), replaced }
  }

  /** Sends the files and the order, once the slot is ready. Until then it gets nothing. */
  async function transfer(active: Active): Promise<void> {
    const { slot, order, abort } = active
    if (slot === null || active.boot !== null || active.ending !== null || slot.condition().state !== 'ready') return
    const boot = slot.boot() as string
    try {
      // The column is unique, so no start of a slot gets a second session.
      db.query('UPDATE sessions SET boot = ? WHERE id = ?').run(boot, active.session.id)
    } catch (error) {
      return complain(`Slot ${slot.name}: its start had a session already`, error)
    }
    active.boot = boot
    active.session.android = slot.android()
    changed(active)
    try {
      for (const { sha256 } of filesOf(order)) {
        const answer = await slot.put(sha256, files.path(active.token, sha256), abort.signal)
        if (!answer.ok) return await end(active, 'failed', `The sim did not take a file (${answer.status})`)
        files.touch(active.token, sha256)
      }
      const answer = await slot.start(order, abort.signal)
      if (!answer.ok) return await end(active, 'failed', `The sim did not take the order (${answer.status})`)
      if (active.ending === null) checking(active)
    } catch (error) {
      if (active.ending !== null || closing) return
      complain(`Slot ${slot.name}`, error)
      await end(active, 'slot_died')
    }
  }

  const send = (active: Active): void =>
    void transfer(active).catch((error) => complain(`Session ${active.session.id} was not sent to its slot`, error))

  function checking(active: Active): void {
    if (active.order.update === null || active.session.state !== 'starting') return
    active.session.state = 'checking'
    changed(active)
  }

  function open(active: Active): void {
    if (active.ending !== null || active.session.state === 'open') return
    active.session.state = 'open'
    active.usedAt = now()
    changed(active)
    startAgent(active)
  }

  // ---- what an agent does -------------------------------------------------------------------------------------------

  function startAgent(active: Active): void {
    if (!active.agentWanted || active.agentStarted || active.session.state !== 'open' || active.ending !== null) return
    active.agentStarted = true
    active.slot?.send({ t: 'start-agent', session: active.session.id })
  }

  function wantsAgent(id: string): void {
    const active = live.get(id)
    if (active === undefined) return
    active.agentWanted = true
    startAgent(active)
  }

  function agent(id: string, command: { change: boolean; tape: string | null }): ReturnType<Sessions['agent']> {
    const active = live.get(id)
    if (active === undefined || active.ending !== null || active.session.state !== 'open')
      return { refused: 'not_open' }
    const refused = active.control.agentBegins(command.change)
    if (refused !== null) return { refused }
    active.usedAt = now()
    wantsAgent(id)
    const text = command.tape === null ? null : mask(command.tape)
    if (text !== null && command.change) mark(active, 'agent', text)
    else if (text !== null) {
      if (active.reading !== null && active.reading.text !== text) flushReading(active)
      active.reading ??= { text, count: 0, at: now(), last: now() }
      active.reading.count++
      active.reading.last = now()
    }
    let done = false
    return {
      slot: active.slot as Slot,
      ended: active.abort.signal,
      done() {
        if (done) return
        done = true
        active.control.agentDone()
      },
    }
  }

  // ---- what a person does -------------------------------------------------------------------------------------------

  const CONTROL_MARKS = {
    took: 'A person took over',
    drives: null,
    gave: 'The person handed back',
    left: 'The person left',
    idle: 'The person did nothing for 2 minutes',
    // The agent's commands are marks of their own.
    agent: null,
    quiet: null,
  } as const

  function controlled(active: Active, event: keyof typeof CONTROL_MARKS): void {
    active.usedAt = now()
    const text = CONTROL_MARKS[event]
    if (text !== null) mark(active, 'control', text)
    options.live().tell(active.session.id, (caller) => ({
      t: 'control',
      ...active.control.seen(caller.kind === 'view' ? caller.view.id : null),
    }))
  }

  function page(id: string, view: string, message: PageMessage): RefusedInput | null {
    const active = live.get(id)
    if (active === undefined || active.ending !== null) return 'not_open'
    const { control } = active
    if (message.t === 'take') return control.take(view)
    if (message.t === 'give') return control.give(view)
    const why = control.allows(view)
    if (why !== null) return why
    active.usedAt = now()
    active.slot?.send({ t: 'input', input: message })
    active.doings.saw(message)
    if (message.t === 'setting') {
      Object.assign(active.settings, { [message.name]: message.value })
      options.live().publish(id, message)
    } else if (message.t === 'touch' && message.phase === 'down')
      options.live().publish(id, { t: 'touch', x: message.x, y: message.y, by: 'person' })
    return null
  }

  /** The sim's screen. During a check nothing may touch the sim, so it is the newest of the check's screenshots. */
  async function picture(id: string): Promise<Response> {
    const active = live.get(id)
    if (active === undefined) throw new Refusal(409, 'ended', 'The session has ended')
    active.usedAt = now()
    if (active.session.state !== 'open') {
      const newest = active.shots.at(-1)
      if (newest === undefined) throw notFound()
      return evidence.serve(id, `check/shots/${newest}.png`, null)
    }
    // Every viewer without a decoder asks once a second. They share one answer, whose bytes are in memory once, however
    // many ask and never read it.
    if (active.screen === null || now() - active.screen.at >= SCREEN_MS)
      active.screen = { at: now(), png: (active.slot as Slot).screen().then((png) => new Blob([png])) }
    try {
      return evidence.picture(await active.screen.png)
    } catch (error) {
      complain(`Session ${id}`, error)
      throw new Refusal(503, 'no_sim', 'The sim gave no picture')
    }
  }

  // ---- what a slot says ---------------------------------------------------------------------------------------------

  /** The session this message is for: one whose files went to this very start of the slot. */
  function hearing(slot: Slot): Active | null {
    const active = assigned.get(slot.name)
    return active !== undefined && active.boot !== null && active.boot === slot.boot() ? active : null
  }

  function heard(active: Active, message: Exclude<SlotMessage, { t: 'hello' }>): void {
    const check = active.order.update !== null
    if (message.t === 'step') {
      if (!check || active.writing !== null || active.steps.length >= LIMITS.steps) return
      const step = mask({ at: message.at, what: message.what, detail: message.detail })
      // A message is never early, so the smallest difference is the closest.
      active.checkBegan = Math.min(active.checkBegan ?? Infinity, now() - message.at)
      active.steps.push(step)
      checking(active)
      mark(active, 'step', step.detail === null ? step.what : `${step.what}: ${step.detail}`)
    } else if (message.t === 'log') {
      const lines: string[] = []
      for (const line of mask(message.lines)) {
        active.logBytes += Buffer.byteLength(line) + 1
        if (active.logBytes <= LIMITS.logBytes) lines.push(line)
      }
      if (lines.length === 0) return
      try {
        const text = lines.map((line) => `${line}\n`).join('')
        appendFileSync(join(evidence.folder(active.session.id), 'app.log'), text, { mode: 0o600 })
      } catch (error) {
        // Those who watch still get them.
        if (!active.unsaved) complain(`Session ${active.session.id}: its log could not be written`, error)
        active.unsaved = true
      }
      active.log = [...active.log, ...lines].slice(-TAIL)
      options.live().publish(active.session.id, { t: 'log', lines })
    } else if (message.t === 'result') {
      if (!check || active.writing !== null) return
      active.writing = keepResult(active, message).catch((error) =>
        complain(`Session ${active.session.id}: its result was not kept`, error),
      )
      // A sim that died leaves nothing to keep open.
      if (!active.order.keep || message.result.reason === 'sim_died') void end(active, 'finished')
    } else if (message.t === 'opened') {
      if (!check) open(active)
      else if (active.order.keep && active.writing !== null) void active.writing.then(() => open(active))
    } else if (message.t === 'stopped') active.control.stopped(message.turn, message.daemonEnded)
    else if (message.t === 'touch') {
      if (active.control.holder().by === 'agent')
        options.live().publish(active.session.id, { t: 'touch', x: message.x, y: message.y, by: 'agent' })
    } else if (message.t === 'dropped') {
      const holder = active.control.holder()
      options.live().tell(active.session.id, (caller) => {
        const drives = holder.by === 'person' && caller.kind === 'view' && caller.view.id === holder.view
        return drives ? { t: 'refused', what: 'text', why: message.why } : null
      })
    } else void end(active, 'failed', mask(message.message))
  }

  const events: SlotEvents = {
    hello(slot) {
      const active = assigned.get(slot.name)
      if (active === undefined) return
      if (active.boot === null) return send(active)
      // Another start on the same connection is not the one that has the session.
      if (slot.boot() !== active.boot) return void end(active, 'slot_died')
      if (active.session.android !== slot.android()) {
        active.session.android = slot.android()
        changed(active)
      }
    },
    message(slot, message) {
      const active = hearing(slot)
      if (active !== null) heard(active, message)
    },
    shot(slot, name, png) {
      const active = hearing(slot)
      if (active === null || active.order.update === null || active.writing !== null) return
      // `decodeShot` let only a known name through.
      const file = join(evidence.folder(active.session.id), 'check', 'shots', `${name}.png`)
      const first = !existsSync(file)
      writeFileSync(file, png, { mode: 0o600 })
      active.shots = [...active.shots.filter((shot) => shot !== name), name]
      if (first) mark(active, 'shot', shotTitle(name))
    },
    settings(slot, settings) {
      const active = hearing(slot)
      if (active === null || active.ending !== null) return
      active.recorder.settings(settings)
      options.live().settings(active.session.id, settings)
    },
    picture(slot, picture) {
      const active = hearing(slot)
      if (active === null || active.ending !== null) return
      active.recorder.picture(picture)
      options.live().picture(active.session.id, picture)
    },
    closed(slot) {
      const active = assigned.get(slot.name)
      // Before the first file the session waits for the slot to come back.
      if (active !== undefined && active.boot !== null) void end(active, 'slot_died')
    },
  }

  // ---- reading ------------------------------------------------------------------------------------------------------

  const rowOf = (id: string): Row | null =>
    db.query(`SELECT ${ROW} FROM sessions WHERE id = ? AND bytes >= 0`).get(id) as Row | null

  /** 404 for another token's session, so an agent can't learn which exist. A view has one session. */
  function owned(caller: Caller, id: string): void {
    const row = rowOf(id)
    const own =
      caller.kind === 'view'
        ? caller.view.session === id
        : caller.token.kind === 'person' || row?.token === caller.token.id
    if (row === null || !own) throw notFound()
  }

  function current(id: string): Session | null {
    const active = live.get(id)
    return active === undefined ? evidence.load(id) : describe(active)
  }

  function get(caller: Caller, id: string): Session {
    owned(caller, id)
    const active = live.get(id)
    if (active !== undefined) active.usedAt = now()
    const session = current(id)
    if (session === null) throw notFound()
    return session
  }

  return {
    claim,
    get,
    events,
    list(token) {
      const rows = db
        .query(
          `SELECT id FROM sessions WHERE bytes >= 0 AND (?1 = 'person' OR token = ?2) ORDER BY created_at DESC, rowid DESC`,
        )
        .all(token.kind, token.id) as { id: string }[]
      return rows.flatMap(({ id }) => current(id) ?? [])
    },
    async stop(caller, id, { evidence: withEvidence, force }) {
      owned(caller, id)
      const isPerson = caller.kind === 'token' && caller.token.kind === 'person'
      if (withEvidence && !isPerson) throw new Refusal(403, 'not_allowed', 'Only a person token deletes evidence')
      const active = live.get(id)
      if (active !== undefined) {
        const holder = active.control.holder()
        const mine = caller.kind === 'view' && holder.by === 'person' && holder.view === caller.view.id
        if (holder.by === 'person' && !mine && !(isPerson && force))
          throw new Refusal(409, 'person_in_control', 'A person is driving this sim')
        await end(active, 'stopped')
      }
      const session = get(caller, id)
      if (withEvidence) removeEvidence(id, session)
      return session
    },
    picture,
    page,
    wantsAgent,
    agent,
    taken(id) {
      const holder = live.get(id)?.control.holder()
      if (holder?.by !== 'person') return null
      return holder.daemonEnded ? 'person_gone' : 'person'
    },
    heard: (id, view) => live.get(id)?.control.heard(view),
    drives(id, view) {
      const holder = live.get(id)?.control.holder()
      return holder?.by === 'person' && holder.view === view
    },
    watched(id) {
      const active = live.get(id)
      if (active !== undefined && active.ending === null)
        options.live().publish(id, { t: 'session', session: describe(active) })
    },
    hello(id, caller) {
      const session = current(id)
      if (session === null) return null
      const active = live.get(id)
      if (active !== undefined) active.usedAt = now()
      const view = caller.kind === 'view' ? caller.view : null
      const folder = evidence.folder(id)
      return {
        t: 'hello',
        session,
        you: { view: view?.id ?? null, may: view?.opens === true ? 'control' : 'watch' },
        control: active?.control.seen(view?.id ?? null) ?? { by: 'nobody', you: false, stopping: false },
        settings: active?.settings ?? FIRST_SETTINGS,
        marks: active?.tape.marks ?? readTape(join(folder, 'tape.jsonl')),
        shots: SHOT_NAMES.filter((name) => existsSync(join(folder, 'check', 'shots', `${name}.png`))),
        log: view !== null && !view.opens ? null : (active?.log ?? tailOf(id)),
        now: now(),
      }
    },
    slots: () =>
      options.slots().map((slot) => {
        const condition = assigned.has(slot.name) ? { state: 'busy' as const, reason: null } : slot.condition()
        return { name: slot.name, ...condition, android: slot.android(), lines: mask(slot.lines()) }
      }),
    tick() {
      // A session that waits to be sent does not have this start of the slot, so a used one is told again.
      for (const slot of options.slots()) slot.tick(hearing(slot) !== null)
      const full = live.size > 0 && options.freeBytes() < LAST_BYTES
      for (const active of live.values()) {
        if (active.unsaved) store(active)
        if (active.session.state === 'ended') leave(active)
        if (active.ending !== null) continue
        if (full) {
          void end(active, 'failed', 'The disk of the host is full')
          continue
        }
        active.doings.tick()
        if (active.reading !== null && now() - active.reading.last >= READ_PAUSE_MS) flushReading(active)
        const { state } = active.session
        // Not known what still moves on the sim.
        if (!active.control.tick()) {
          void end(active, 'slot_died')
          continue
        }
        const token = tokenById(db, active.token)
        // A token that only expired lets its sessions run out.
        if (token?.revokedAt !== null) void end(active, 'revoked')
        else if (state === 'starting' && now() - active.claimedAt >= STARTING_MS) void end(active, 'not_started')
        else if (now() - active.claimedAt >= options.maxMs) void end(active, 'too_long')
        else if (active.recorder.bytes() + active.logBytes >= options.limits.evidenceBytes) void end(active, 'too_long')
        else if (state === 'starting' && active.boot === null) {
          if (active.slot?.condition().state === 'off') void end(active, 'not_started')
          else send(active)
        } else if (state === 'open') {
          if (options.live().viewers(active.session.id) > 0) active.usedAt = now()
          else if (now() - active.usedAt >= options.idleMs) void end(active, 'idle')
        }
      }
      if (Math.abs(now() - sweptAt) >= SWEEP_MS) {
        sweptAt = now()
        sweep()
      }
    },
    async recover() {
      const rows = db
        .query(`SELECT ${ROW} FROM sessions WHERE ended_at IS NULL AND bytes >= 0`)
        .all() as unknown as Row[]
      for (const row of rows) {
        const session = evidence.load(row.id)
        if (session === null) {
          db.query("UPDATE sessions SET state = 'ended', ended_at = ?, ended_by = ?, bytes = -1 WHERE id = ?").run(
            now(),
            'gate_restarted',
            row.id,
          )
          // Nobody can ask for what is there.
          evidence.remove(row.id)
          continue
        }
        const folder = evidence.folder(row.id)
        // The check's own clock, as its finished videos have it. Without one nothing is measured against it.
        const clip = readVideos(folder).find((one) => one.name.startsWith('check/') && one.offsetMs !== undefined)
        const checkBegan = clip === undefined ? null : clip.startedAt - (clip.offsetMs as number)
        const since = checkBegan === null ? 0 : checkBegan - row.claimed_at
        const marks = readTape(join(folder, 'tape.jsonl'))
        const active = begin({
          session,
          token: row.token,
          order: JSON.parse(row.start_order) as StartOrder,
          slot: null,
          claimedAt: row.claimed_at,
          // The steps that were received are on the tape.
          steps: marks
            .filter((entry) => entry.kind === 'step')
            // Not all are the check's own.
            .slice(0, LIMITS.steps)
            .map((entry) => ({ at: Math.max(0, entry.at - since), what: entry.text, detail: null })),
        })
        active.checkBegan = checkBegan
        active.boot = row.boot
        live.set(row.id, active)
        if (session.state !== 'ended') await end(active, 'gate_restarted')
        else {
          // Only the database was not told.
          store(active)
          leave(active)
        }
      }
      sweep()
    },
    async settled() {
      closing = true
      for (const active of live.values()) {
        active.doings.flush()
        active.abort.abort()
      }
      // The videos are finished here, while their pictures are in memory. The rest is for the next gate.
      await Promise.all(
        [...live.values()].map(
          (active) => active.ending ?? active.writing?.then(active.recorder.end) ?? active.recorder.end(),
        ),
      )
    },
  }
}
