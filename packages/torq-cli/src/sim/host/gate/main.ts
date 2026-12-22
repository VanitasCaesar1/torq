// The gate (docs/designs/sim-host.md, "How it fits together"): the one container people and agents talk to. This file
// puts its parts together, reads its settings, and is `torq-sim token`, which makes and revokes tokens beside it.
import { statfsSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { EMULATOR_VERSION } from '../../sdk/pins'
import { GATE_PORT, LIMITS, SLOT_PORT } from '../protocol'
import { createToken, listTokens, revokeToken, stillGood, tokenById, type Caller, type Token } from './auth'
import { openDatabase } from './db'
import { openEvidence } from './evidence'
import { openFiles, type FileLimits } from './files'
import { openAgentRoutes } from './agent'
import { handler } from './http'
import { openLinks } from './links'
import { openLive, type Live, type LiveData } from './live'
import { openPage } from './page'
import { openSessions } from './sessions'
import { openSlot, type Slot, type SlotSpec } from './slots'

declare const __TORQ_CLI_VERSION__: string | undefined

export interface GateOptions {
  dataDir: string
  /** `SIM_NAME` */
  name: string
  origin: string | null
  /** The folder of the live page's files. */
  pageDir: string
  slots: SlotSpec[]
  hostname: string
  port: number
  idleMinutes: number
  maxMinutes: number
  keepDays: number
  keepBytes: number
  version: string
  emulator: string
  log: (line: string) => void
  /** The rest is for tests. */
  now?: () => number
  random?: (bytes: number) => Uint8Array
  freeBytes?: () => number
  /** How often limits, revoked tokens and pings are looked at. */
  tickMs?: number
  reconnectMs?: number
  limits?: Partial<FileLimits & { packageBytes: number; evidenceBytes: number }>
}

export interface Gate {
  port: number
  stop: () => Promise<void>
}

const MB = 1024 * 1024
const DAY_MS = 24 * 3600_000

const randomBytes = (bytes: number): Uint8Array => crypto.getRandomValues(new Uint8Array(bytes))

export async function startGate(options: GateOptions): Promise<Gate> {
  const { dataDir, name, origin, log, version, emulator } = options
  const now = options.now ?? Date.now
  const random = options.random ?? randomBytes
  const freeBytes =
    options.freeBytes ??
    (() => {
      const disk = statfsSync(dataDir)
      return disk.bavail * disk.bsize
    })
  const db = openDatabase(dataDir)
  const files = openFiles(dataDir, { now, random, freeBytes, limits: options.limits })
  const evidence = openEvidence(dataDir)
  const maxMs = options.maxMinutes * 60_000
  const links = openLinks({ db, now, random, maxMs })
  let slots: Slot[] = []
  let live: Live
  const sessions = openSessions({
    ...{ db, files, evidence, name, now, random, freeBytes, log },
    live: () => live,
    slots: () => slots,
    idleMs: options.idleMinutes * 60_000,
    maxMs,
    keepMs: options.keepDays * DAY_MS,
    keepBytes: options.keepBytes,
    limits: { ...LIMITS, ...options.limits },
    secrets: options.slots.map((slot) => slot.secret),
  })
  const good = (caller: Caller): boolean =>
    caller.kind === 'view' ? links.good(caller.view) : stillGood(tokenById(db, caller.token.id), now())
  live = openLive({ now, good, ...sessions })
  await sessions.recover()
  const used = (boot: string): boolean => db.query('SELECT 1 FROM sessions WHERE boot = ?').get(boot) !== null
  slots = options.slots.map((spec) =>
    openSlot(spec, { now, log, used, reconnectMs: options.reconnectMs ?? 1000, events: sessions.events }),
  )
  const agents = openAgentRoutes({ db, sessions, now, random, secrets: options.slots.map((slot) => slot.secret) })
  const timer = setInterval(() => {
    try {
      sessions.tick()
      live.tick()
      links.sweep()
      agents.tick()
    } catch (error) {
      log(`The gate's tick failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }, options.tickMs ?? 1000)
  const page = openPage(options.pageDir)
  if (page === null) log(`There is no live page in ${options.pageDir}, so links open nothing`)
  const server = Bun.serve<LiveData>({
    hostname: options.hostname,
    port: options.port,
    // Bun ends a body at 128 MB unless told. An APK may be larger; every other body is read with a limit of its own.
    maxRequestBodySize: 500 * MB,
    // Bun ends a request that is quiet for 10 seconds unless told, and an upload over home Wi-Fi may stall.
    idleTimeout: 255,
    fetch: handler({
      ...{
        db,
        files,
        evidence,
        sessions,
        links,
        live,
        page,
        now,
        random,
        name,
        origin,
        version,
        emulator,
        freeBytes,
        log,
        agents,
      },
    }),
    websocket: live.handlers,
  })

  return {
    port: server.port as number,
    async stop() {
      clearInterval(timer)
      // Closed first, so that what closes is not taken for a slot that died: the next gate says `gate_restarted`.
      for (const slot of slots) slot.stop()
      await sessions.settled()
      await server.stop(true)
      db.close()
    },
  }
}

// ---- `torq-sim gate` ----------------------------------------------------------------------------------------------

type Env = Record<string, string | undefined>

class SettingError extends Error {}

/** A setting by its name. The message never holds the value, which may be a secret. */
function setting(env: Env, name: string, pattern: RegExp, wanted: string, fallback?: string): string {
  const value = env[name] || fallback
  if (value === undefined) throw new SettingError(`${name} is missing`)
  if (!pattern.test(value)) throw new SettingError(`${name} must be ${wanted}`)
  return value
}

function number(env: Env, name: string, fallback: number): number {
  const value = Number(setting(env, name, /^\d+(\.\d+)?$/, 'a number above 0', String(fallback)))
  if (value <= 0) throw new SettingError(`${name} must be a number above 0`)
  return value
}

function originOf(env: Env): string | null {
  const value = env.SIM_ORIGIN
  if (!value) return null
  const url = URL.canParse(value) ? new URL(value) : null
  if (url === null || !/^https?:$/.test(url.protocol) || url.href !== `${url.origin}/`)
    throw new SettingError('SIM_ORIGIN must be an address such as https://sims.example.com, with no path')
  return url.origin
}

/** What the environment says, with `/gate` and port 7788. Throws with the name of what is wrong. */
export function gateSettings(env: Env): Omit<GateOptions, 'log'> {
  const word = /^[a-z0-9][a-z0-9-]{0,39}$/
  const names = setting(env, 'SIM_SLOTS', /^[a-z0-9-]+(,[a-z0-9-]+)*$/, 'names such as sim-1, separated by commas')
  const slots = names.split(',').map((slot, index) => ({
    name: slot,
    url: `http://${slot}:${SLOT_PORT}`,
    secret: setting(env, `SIM_SECRET_${index + 1}`, /^[!-~]{16,200}$/, 'at least 16 characters without spaces'),
  }))
  if (new Set(slots.map((slot) => slot.name)).size !== slots.length)
    throw new SettingError('SIM_SLOTS names a slot twice')
  return {
    dataDir: '/gate',
    // Beside the program, in the image and in `dist`.
    pageDir: join(import.meta.dir, 'sim-page'),
    hostname: '0.0.0.0',
    port: GATE_PORT,
    name: setting(env, 'SIM_NAME', word, 'a short name of small letters, digits and dashes'),
    origin: originOf(env),
    slots,
    idleMinutes: number(env, 'SIM_IDLE_MINUTES', 30),
    maxMinutes: number(env, 'SIM_MAX_MINUTES', 120),
    keepDays: number(env, 'SIM_KEEP_DAYS', 7),
    keepBytes: number(env, 'SIM_KEEP_GB', 10) * 1024 ** 3,
    version: typeof __TORQ_CLI_VERSION__ === 'string' ? __TORQ_CLI_VERSION__ : '0.0.0',
    emulator: EMULATOR_VERSION,
  }
}

export async function runGate(env: Env): Promise<number> {
  const log = (line: string): void => console.error(line)
  let gate: Gate
  try {
    gate = await startGate({ ...gateSettings(env), log })
  } catch (error) {
    log(error instanceof Error ? error.message : String(error))
    return 1
  }
  log(`The gate listens on port ${gate.port}`)
  await new Promise<void>((done) => {
    process.once('SIGTERM', () => done())
    process.once('SIGINT', () => done())
  })
  await gate.stop()
  return 0
}

// ---- `torq-sim token` ---------------------------------------------------------------------------------------------

const NAME = /^[\p{L}\p{N}._@+-]{1,100}$/u

const iso = (at: number | null): string | null => (at === null ? null : new Date(at).toISOString())

const listed = ({ name, kind, createdAt, expiresAt, lastUsedAt, revokedAt }: Token) => ({
  name,
  kind,
  createdAt: iso(createdAt),
  expiresAt: iso(expiresAt),
  lastUsedAt: iso(lastUsedAt),
  revokedAt: iso(revokedAt),
})

/** Prints one line of JSON. The token it makes is on that line and nowhere else. */
export async function runToken(args: string[], out: (line: string) => void, dataDir = '/gate'): Promise<number> {
  const print = (value: unknown): void => out(JSON.stringify(value))
  const fail = (message: string): number => {
    print({ error: message })
    return 1
  }
  let values
  try {
    values = parseArgs({
      args,
      options: {
        kind: { type: 'string' },
        name: { type: 'string' },
        expires: { type: 'string' },
        list: { type: 'boolean' },
        revoke: { type: 'string' },
      },
    }).values
  } catch {
    return fail('use --kind person|agent [--name <name>] [--expires <days>], --list, or --revoke <name>')
  }
  const { kind, name, expires, list, revoke } = values
  if (name !== undefined && !NAME.test(name)) return fail('a name has letters, digits and . _ @ + - only')
  if (expires !== undefined && !/^[1-9]\d{0,3}$/.test(expires)) return fail('--expires is a number of days')
  const making = list !== true && revoke === undefined
  if (making && kind !== 'person' && kind !== 'agent') return fail('--kind is person or agent')

  const db = openDatabase(dataDir)
  try {
    if (list === true) print({ tokens: listTokens(db).map(listed) })
    else if (revoke !== undefined) {
      if (!revokeToken(db, revoke, Date.now())) return fail('there is no token of that name')
      print({ revoked: revoke })
    } else {
      const { token, record } = createToken(db, {
        kind: kind as 'person' | 'agent',
        name: name ?? null,
        expiresDays: expires === undefined ? 90 : Number(expires),
        now: Date.now(),
        random: randomBytes,
      })
      print({ name: record.name, kind: record.kind, token, expiresAt: iso(record.expiresAt) })
    }
    return 0
  } finally {
    db.close()
  }
}
