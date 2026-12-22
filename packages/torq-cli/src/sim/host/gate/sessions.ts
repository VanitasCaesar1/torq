// The sessions (docs/designs/sim-host.md, "A session"): who gets a slot, what a slot's messages do to the session that
// has it, the limits, and every way it ends. A session ends in one place, once. The result and the state that says so
// appear only when the check's files are written.
import type { Database } from 'bun:sqlite'
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { maskAll } from '../../../ship/redact'
import { SHOT_NAMES, shotTitle } from '../../report/data'
import { writeReports } from '../../report/write'
import { explain, HEADLINES } from '../../text'
import type { SimResult } from '../../types'
import {
  filesOf,
  LIMITS,
  sentAssets,
  type EndedBy,
  type HostInfo,
  type LiveMessage,
  type Session,
  type SlotMessage,
  type StartOrder,
  type Started,
} from '../protocol'
import { notFound, Refusal, stillGood, tokenById, type Token } from './auth'
import type { Evidence } from './evidence'
import { DISK_BYTES, type Files } from './files'
import type { Live } from './live'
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
  limits: { apkBytes: number; packageBytes: number }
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
  /** A session the token may see, or a 404. Asking counts as use. */
  get: (token: Token, id: string) => Session
  stop: (token: Token, id: string, withEvidence: boolean) => Promise<Session>
  hello: (id: string) => Extract<LiveMessage, { t: 'hello' }> | null
  slots: () => HostInfo['slots']
  events: SlotEvents
  tick: () => void
  /** Ends what a gate that was stopped left unfinished. */
  recover: () => Promise<void>
  /** For a gate that stops: breaks off what is being sent, and waits for the endings under way. */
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
  steps: SimResult['steps']
  /** The last lines of the app's log. */
  log: string[]
  logBytes: number
  /** The check's result came, and its files are being written or are. */
  writing: Promise<void> | null
  ending: Promise<void> | null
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
}

const STARTING_MS = 600_000
const SWEEP_MS = 600_000
/** The lines of the log a new viewer gets. */
const TAIL = 400
/** Four of them make an id. No look-alikes. */
const ID_LETTERS = '23456789abcdefghjkmnpqrstuvwxyz'
const ROW = 'id, token, slot, state, start_order, claimed_at, ended_at, bytes'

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
    return { ...session, endsAt: iso(idle ? Math.min(latest, usedAt + options.idleMs) : latest) }
  }

  function changed(active: Active): void {
    const session = describe(active)
    evidence.save(session)
    db.query('UPDATE sessions SET state = ?, result = ?, bytes = ? WHERE id = ?').run(
      session.state,
      session.result === null ? null : JSON.stringify(session.result),
      evidence.bytes(session.id),
      session.id,
    )
    options.live().publish(session.id, { t: 'session', session })
  }

  function mark(
    active: Active,
    ...[kind, text, tone]: Parameters<Tape['add']> extends [number, ...infer R] ? R : never
  ) {
    const added = active.tape.add(now() - active.claimedAt, kind, text, tone)
    options.live().publish(active.session.id, { t: 'mark', mark: added })
  }

  // ---- the check's files --------------------------------------------------------------------------------------------

  /** Writes what a check leaves. `listed` is false for a result the gate made, which names no files. */
  async function report(active: Active, result: SimResult, crash: string | null, listed: boolean): Promise<void> {
    const folder = evidence.folder(active.session.id)
    const out = join(folder, 'check')
    try {
      if (listed) {
        // Made from what the gate wrote: the report reads the files it names, so a slot's own list is never used.
        const shots = SHOT_NAMES.filter((name) => existsSync(join(out, 'shots', `${name}.png`)))
        result.files = [
          ...shots.map((name) => `shots/${name}.png`),
          ...(existsSync(join(folder, 'app.log')) ? ['app.log'] : []),
          'result.json',
        ]
      }
      const written = await writeReports(out, { result, videos: [], crash, log: active.log }, {})
      if (listed) result.files.push(...written)
      // The design keeps the crash record beside the log, not among the check's files.
      if (crash !== null) renameSync(join(out, 'crash.txt'), join(folder, 'crash.txt'))
      writeFileSync(join(out, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
    } catch (error) {
      complain(`Session ${active.session.id}: its report was not written`, error)
    }
  }

  /** What a check's result says about what was checked. The gate has it from the order, never from a slot. */
  function ordered({ order }: Active): Pick<SimResult, 'appId' | 'nativeCode' | 'update' | 'build'> {
    const update = order.update as NonNullable<StartOrder['update']>
    const { commit, codeSha256, frameworkId, abi, apkSha256, versionName, versionCode } = order.build
    return {
      appId: order.build.appId,
      nativeCode: order.nativeCode,
      update: {
        commit: order.git.commit,
        dirty: order.git.dirty,
        codeSha256: update.codeSha256,
        assetsSha256: update.assetsSha256,
        frameworkId: update.frameworkId,
      },
      build: { commit, codeSha256, frameworkId, abi, apkSha256, versionName, versionCode },
    }
  }

  function madeResult(active: Active, reason: 'stopped' | 'sim_died'): SimResult {
    const { session } = active
    return mask({
      v: 1,
      id: session.id,
      ...ordered(active),
      result: 'inconclusive',
      exitCode: 3,
      reason,
      explanation: explain('inconclusive', reason),
      attempts: [],
      sim: null,
      timings: { bootMs: null, firstContactMs: null, downloadMs: null, healthyMs: null },
      steps: active.steps,
      extras: [],
      then: null,
      files: [],
      session: { host: options.name, id: session.id, watchUrl: null },
      startedAt: iso(active.claimedAt),
      finishedAt: iso(now()),
    })
  }

  async function keepResult(active: Active, message: Extract<SlotMessage, { t: 'result' }>): Promise<void> {
    const { id } = active.session
    const result = mask<SimResult>({
      ...message.result,
      ...ordered(active),
      // A slot does not know the session's name, and may not name files of the gate's.
      id,
      session: { host: options.name, id, watchUrl: null },
      files: [],
    })
    await report(active, result, mask(message.crash), true)
    active.session.result = result
    const tone = result.result === 'healthy' ? 'good' : result.result === 'inconclusive' ? null : 'bad'
    mark(active, 'step', HEADLINES[result.result], tone)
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
    active.ending = finish(active, by, message).catch((error) =>
      complain(`Session ${active.session.id} did not end cleanly`, error),
    )
    return active.ending
  }

  async function finish(active: Active, by: EndedBy, message: string | null): Promise<void> {
    const { session, order } = active
    if (active.writing !== null) await active.writing
    const reason = NO_RESULT[by]
    if (order.update !== null && session.result === null && reason !== undefined) {
      const result = madeResult(active, reason)
      await report(active, result, null, false)
      session.result = result
    }
    const at = now()
    Object.assign(session, {
      state: 'ended',
      endedBy: by,
      message,
      endsAt: null,
      watchers: 0,
      evidenceUntil: iso(at + options.keepMs),
    } satisfies Partial<Session>)
    // Only `recover` needs the order, which may be 2 MB, and only until the session has ended.
    db.query("UPDATE sessions SET ended_at = ?, ended_by = ?, message = ?, start_order = '' WHERE id = ?").run(
      at,
      by,
      message,
      session.id,
    )
    changed(active)
    options.live().end(session.id, { t: 'session', session })
    live.delete(session.id)
    sweepEvidence()
  }

  function removeEvidence(id: string): void {
    evidence.remove(id)
    // The row stays: it is what keeps a used start of a slot from getting a second session.
    db.query("UPDATE sessions SET bytes = -1, result = NULL, start_order = '' WHERE id = ?").run(id)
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
    const own = [...assigned.values()].find((entry) => entry.token === token.id && entry.session.state === 'open')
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
    const freeAt = busy.map((entry) => describe(entry).endsAt as string).sort()[0] as string
    throw new Refusal(409, 'busy', 'Every sim of this host is in use', { freeAt })
  }

  function newId(): string {
    for (;;) {
      const id = [...options.random(4)].map((byte) => ID_LETTERS[byte % ID_LETTERS.length]).join('')
      if (db.query('SELECT 1 FROM sessions WHERE id = ?').get(id) === null) return id
    }
  }

  // Everything here is synchronous, so two claims can't both see a free slot.
  function claim(token: Token, order: StartOrder): Started {
    checkFiles(token.id, order)
    if (options.freeBytes() < DISK_BYTES)
      throw new Refusal(507, 'disk_full', 'The host has less than 2 GB of free disk, so it starts no session')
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
    const active: Active = {
      session,
      token: token.id,
      order,
      slot,
      claimedAt: at,
      usedAt: at,
      boot: null,
      abort: new AbortController(),
      tape: openTape(join(evidence.folder(id), 'tape.jsonl')),
      steps: [],
      log: [],
      logBytes: 0,
      writing: null,
      ending: null,
    }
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
      appendFileSync(join(evidence.folder(active.session.id), 'app.log'), lines.map((line) => `${line}\n`).join(''), {
        mode: 0o600,
      })
      active.log = [...active.log, ...lines].slice(-TAIL)
      options.live().publish(active.session.id, { t: 'log', lines })
    } else if (message.t === 'result') {
      if (!check || active.writing !== null) return
      active.writing = keepResult(active, message).catch((error) =>
        complain(`Session ${active.session.id}: its result was not kept`, error),
      )
      // A sim that died leaves nothing to keep open.
      if (!active.order.keep || message.result.reason === 'sim_died') void end(active, 'finished')
      else void active.writing.then(() => open(active))
    } else if (message.t === 'opened') {
      if (!check) open(active)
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
      if (first) mark(active, 'shot', shotTitle(name))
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

  /** 404 for another token's session, so an agent can't learn which exist. */
  function owned(token: Token, id: string): void {
    const row = rowOf(id)
    if (row === null || (token.kind !== 'person' && row.token !== token.id)) throw notFound()
  }

  function current(id: string): Session | null {
    const active = live.get(id)
    return active === undefined ? evidence.load(id) : describe(active)
  }

  function get(token: Token, id: string): Session {
    owned(token, id)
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
    async stop(token, id, withEvidence) {
      owned(token, id)
      if (withEvidence && token.kind !== 'person')
        throw new Refusal(403, 'not_allowed', 'Only a person token deletes evidence')
      const active = live.get(id)
      if (active !== undefined) await end(active, 'stopped')
      const session = get(token, id)
      if (withEvidence) removeEvidence(id)
      return session
    },
    hello(id) {
      const session = current(id)
      if (session === null) return null
      const active = live.get(id)
      if (active !== undefined) active.usedAt = now()
      const folder = evidence.folder(id)
      let tail = active?.log
      if (tail === undefined)
        tail = existsSync(join(folder, 'app.log'))
          ? readFileSync(join(folder, 'app.log'), 'utf8').trimEnd().split('\n').slice(-TAIL)
          : []
      return {
        t: 'hello',
        session,
        marks: active?.tape.marks ?? readTape(join(folder, 'tape.jsonl')),
        shots: SHOT_NAMES.filter((name) => existsSync(join(folder, 'check', 'shots', `${name}.png`))),
        log: tail,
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
      for (const active of live.values()) {
        if (active.ending !== null) continue
        const { state } = active.session
        const token = tokenById(db, active.token)
        // A token that only expired lets its sessions run out.
        if (token?.revokedAt !== null) void end(active, 'revoked')
        else if (state === 'starting' && now() - active.claimedAt >= STARTING_MS) void end(active, 'not_started')
        else if (now() - active.claimedAt >= options.maxMs) void end(active, 'too_long')
        else if (state === 'starting' && active.boot === null) {
          if (active.slot?.condition().state === 'off') void end(active, 'not_started')
          else send(active)
        } else if (state === 'open') {
          if (options.live().viewers(active.session.id) > 0) active.usedAt = now()
          else if (now() - active.usedAt >= options.idleMs) void end(active, 'idle')
        }
      }
      if (now() - sweptAt >= SWEEP_MS) {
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
          continue
        }
        const marks = readTape(join(evidence.folder(row.id), 'tape.jsonl'))
        const active: Active = {
          session,
          token: row.token,
          order: JSON.parse(row.start_order) as StartOrder,
          slot: null,
          claimedAt: row.claimed_at,
          usedAt: row.claimed_at,
          boot: null,
          abort: new AbortController(),
          tape: openTape(join(evidence.folder(row.id), 'tape.jsonl')),
          // The steps that were received are on the tape.
          steps: marks
            .filter((entry) => entry.kind === 'step')
            .map((entry) => ({ at: entry.at, what: entry.text, detail: null })),
          log: [],
          logBytes: 0,
          writing: null,
          ending: null,
        }
        live.set(row.id, active)
        await end(active, 'gate_restarted')
      }
      sweep()
    },
    async settled() {
      closing = true
      for (const active of live.values()) active.abort.abort()
      await Promise.all([...live.values()].flatMap((active) => active.ending ?? active.writing ?? []))
    },
  }
}

/** Whether a token may still be on a connection. */
export const tokenGood = (db: Database, id: number, now: number): boolean => stillGood(tokenById(db, id), now)
