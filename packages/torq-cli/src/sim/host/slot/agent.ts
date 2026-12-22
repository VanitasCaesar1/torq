// agent-device in a slot (docs/designs/sim-host.md, "Agents" and "Who is in control"): its daemon on loopback, and in
// front of it, in this process, `@agent-device/proxy`. A request is read again with the gate's own list. When a person
// takes over, a command that does not end is ended with the daemon and everything it started.
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createDaemonProxy } from '@agent-device/proxy'
import type { AdbProgram } from '../../adb'
import type { Clock } from '../../check'
import {
  AGENT_BODY_BYTES,
  agentRefusal,
  AgentRefused,
  isAgentReadRoute,
  parseAgentRequest,
  readLimited,
  type AgentRequest,
} from '../gate/agent-commands'
import { LIMITS, type SlotMessage } from '../protocol'
import { SERIAL } from './run'

/** How long a command that changes something may take to finish when a person takes over. */
const FINISH_MS = 5000
/** How long a command waits for a daemon that is starting. */
const START_MS = 10_000
const ADB_MS = 5000
/** How long after a request that failed the daemon's process is seen to be gone, when that is why. */
const DIED_MS = 500
/** agent-device's own apps on the sim: what it may still be doing there runs in them. */
const HELPERS = ['com.callstack.agentdevice.snapshothelper', 'com.callstack.agentdevice.imehelper']
const DAEMON = '/opt/agent-device/node_modules/agent-device/dist/src/internal/daemon.js'
/** These answer with the place they tapped. */
const TAPS = ['press', 'click', 'longpress', 'fill', 'focus']

export interface Daemon {
  /** Its HTTP server, on loopback. */
  url: string
  token: string
  /** Ends it and everything it started. */
  end(): void
  /** Resolves when its process is gone. */
  exited: Promise<void>
}

export type StartDaemon = () => Promise<Daemon>

export interface SlotAgentOptions {
  startDaemon: StartDaemon
  adb: AdbProgram
  clock: Clock
  /** Lifts every finger that is down. */
  lift: () => void
  send: (message: SlotMessage) => void
  log: (line: string) => void
}

interface Running {
  daemon: Daemon
  proxy: ReturnType<typeof createDaemonProxy>
  /** What the proxy asks of a request. It never leaves this process. */
  token: string
}

/** Where a command's answer says it tapped, from 0 to 1. */
function tapped(body: string): { x: number; y: number } | null {
  try {
    const { x, y, referenceWidth, referenceHeight } = JSON.parse(body).result.data
    const spot = { x: x / referenceWidth, y: y / referenceHeight }
    return spot.x >= 0 && spot.x <= 1 && spot.y >= 0 && spot.y <= 1 ? spot : null
  } catch {
    return null
  }
}

export class SlotAgent {
  private app: { session: string; applicationId: string } | null = null
  private running: Promise<Running | null> | null = null
  /** The daemon that runs now. */
  private daemon: Daemon | null = null
  /** A command of the agent's has reached a daemon, which may have set its own keyboard. */
  private used = false
  /** A person has the sim. `ended`: the daemon was ended for it, and the agent's session with it. */
  private held: { ended: boolean } | null = null
  /** Goes up each time a daemon is ended on purpose. A request of an older one gets no answer of its own. */
  private generation = 0
  /** The changing commands that run now. */
  private readonly changing = new Set<Promise<unknown>>()
  /** A changing command was given up by its caller, or its daemon died. What it does on the sim may go on. */
  private left = false
  private closed = false

  constructor(private readonly options: SlotAgentOptions) {}

  /** The gate says so once the session is open and an agent wants it. */
  start(session: string, applicationId: string): void {
    if (this.app !== null || this.closed) return
    this.app = { session, applicationId }
    this.running = this.boot()
  }

  private async boot(): Promise<Running | null> {
    const { generation } = this
    try {
      const daemon = await this.options.startDaemon()
      // Closed, or ended for a take-over, while it started.
      if (this.closed || generation !== this.generation) {
        daemon.end()
        return null
      }
      this.daemon = daemon
      // One that ends by itself is started again by the next command.
      void daemon.exited.then(() => {
        if (this.daemon !== daemon) return
        this.options.log('agent-device ended')
        // What it started may still run.
        daemon.end()
        this.daemon = null
        this.running = null
      })
      // Not `authenticate`: it marks every request with a tenant, for which the daemon asks a lease that only
      // agent-device's command line takes. Its MCP server and its JavaScript client would then be refused.
      const token = randomBytes(32).toString('base64url')
      const proxy = createDaemonProxy({ upstreamBaseUrl: daemon.url, upstreamToken: daemon.token, clientToken: token })
      return { daemon, proxy, token }
    } catch (error) {
      this.options.log(`agent-device did not start: ${(error as Error).message}`)
      if (generation === this.generation) this.running = null
      return null
    }
  }

  private current(): Promise<Running | null> {
    this.running ??= this.boot()
    const late = this.options.clock.sleep(START_MS).then(() => null)
    return Promise.race([this.running, late])
  }

  /** `POST` or `GET /agent-device/<route>`. The gate asked, and it has been looked at once. */
  async handle(request: Request, route: string): Promise<Response> {
    const { app } = this
    if (app === null || this.closed) return agentRefusal('not_open', null)
    const post = request.method === 'POST' && (route === 'rpc' || route === 'rpc/checked')
    if (!post && !(request.method === 'GET' && isAgentReadRoute(route, app.session)))
      return agentRefusal('not_allowed', null)
    let asked: AgentRequest | null = null
    if (post) {
      const body = await readLimited(request.body, AGENT_BODY_BYTES)
      if (body === null) return agentRefusal('bad_request', null, 'The request is larger than 1 MB')
      try {
        asked = parseAgentRequest(Buffer.from(body).toString('utf8'), app)
      } catch (error) {
        if (!(error instanceof AgentRefused)) throw error
        return agentRefusal(error.why, error.rpcId, error.message)
      }
    }
    const refused = (): Response | null => {
      if (this.held === null) return null
      if (this.held.ended) return agentRefusal('person_gone', asked?.rpcId ?? null)
      return asked?.change ? agentRefusal('person', asked.rpcId) : null
    }
    const before = refused()
    if (before !== null) return before
    const running = await this.current()
    // A person may have taken over while the daemon was starting.
    const meanwhile = refused()
    if (meanwhile !== null) return meanwhile
    if (running === null) return agentRefusal('failed', asked?.rpcId ?? null)

    const headers = new Headers(request.headers)
    headers.set('authorization', `Bearer ${running.token}`)
    const passed = new Request(`http://127.0.0.1/agent-device/${route}`, {
      method: request.method,
      headers,
      body: asked?.send,
      signal: request.signal,
    })
    if (asked === null) return running.proxy.handle(passed)
    return this.run(running, passed, asked, request.signal)
  }

  private async run(running: Running, passed: Request, asked: AgentRequest, gone: AbortSignal): Promise<Response> {
    const { generation } = this
    this.used = true
    let answered = false
    const over = Promise.withResolvers<void>()
    const give = (): void => {
      this.left = true
    }
    if (asked.change) {
      this.changing.add(over.promise)
      gone.addEventListener('abort', give, { once: true })
    }
    try {
      const response = await running.proxy.handle(passed)
      const body = await readLimited(response.body, 2 * LIMITS.shotBytes)
      answered = response.ok
      // The daemon was ended under it.
      if (generation !== this.generation) return agentRefusal('person_gone', asked.rpcId)
      if (body === null) return agentRefusal('failed', asked.rpcId)
      if (TAPS.includes(asked.command) && response.ok) {
        const spot = tapped(Buffer.from(body).toString('utf8'))
        if (spot !== null) this.options.send({ t: 'touch', ...spot })
      }
      return new Response(body, { status: response.status, headers: response.headers })
    } finally {
      const done = (): void => {
        gone.removeEventListener('abort', give)
        this.changing.delete(over.promise)
        over.resolve()
      }
      // A daemon that died under a change may have left it moving. The answer does not wait to see that; a take-over does.
      if (asked.change && !answered && generation === this.generation)
        void this.died(running.daemon).then((dead) => {
          if (dead) this.left = true
          done()
        })
      else done()
    }
  }

  private died(daemon: Daemon): Promise<boolean> {
    const lives = this.options.clock.sleep(DIED_MS).then(() => false)
    return Promise.race([daemon.exited.then(() => true), lives])
  }

  /**
   * A person takes over. Says `stopped` once nothing of the agent's moves on the sim. The gate waits 20 seconds: 5 for a
   * command to finish, and 5 more at most for what is run on the sim, all of it at once.
   */
  async stop(turn: number): Promise<void> {
    const held = { ended: false }
    this.held = held
    const { clock, lift, send } = this.options
    if (this.changing.size > 0) {
      const all = Promise.all(this.changing)
      await Promise.race([all, clock.sleep(FINISH_MS)])
    }
    held.ended = this.changing.size > 0 || this.left
    if (held.ended) await this.end()
    const helpers = held.ended ? HELPERS.map((helper) => `am force-stop ${helper}`) : []
    // The keyboard of agent-device's helper is not one a person can type on.
    const commands = this.used ? [...helpers, 'ime reset'] : helpers
    const done = await Promise.all(commands.map((command) => this.shell(command)))
    if (held.ended) {
      // Without `stopped` the gate ends the session: nobody can say what still moves.
      if (done.includes(false)) return
      this.left = false
      // Handing back during this lets it finish first, and then nothing is held.
      this.running = this.closed ? null : this.boot()
    }
    // With the daemon left running, a keyboard that could not be put back is only logged: nothing of the agent's moves,
    // and a person who can't type is better off than one whose session ends.
    lift()
    send({ t: 'stopped', turn, daemonEnded: held.ended })
  }

  private async shell(command: string): Promise<boolean> {
    const { code } = await this.options.adb.run(['-s', SERIAL, 'shell', command], ADB_MS)
    if (code !== 0) this.options.log(`\`${command}\` failed on the sim`)
    return code === 0
  }

  /** Ends the daemon with all it started. One that is still starting ends itself. */
  private async end(): Promise<void> {
    this.generation++
    const { daemon } = this
    this.daemon = null
    this.running = null
    daemon?.end()
    await daemon?.exited
  }

  /** The person handed back. */
  free(): void {
    this.held = null
  }

  async close(): Promise<void> {
    this.closed = true
    this.generation++
    const running = await this.running
    running?.daemon.end()
  }
}

/** agent-device's daemon, in its own process group so that ending it ends all it started. */
export function daemonStarter(options: {
  /** A folder only this user can read. The daemon writes its token there. */
  dir: string
  /** Node and the daemon's script. A test has its own. */
  program?: string[]
  env: Record<string, string | undefined>
  clock: Clock
}): StartDaemon {
  return async () => {
    // A folder for each start. One that is ended while it starts could otherwise leave its address to the next.
    const state = await mkdtemp(join(options.dir, 'agent-device-'))
    const info = join(state, 'daemon.json')
    // What it writes could hold typed text, so nothing of it is kept.
    const child = Bun.spawn(options.program ?? ['/usr/local/bin/node', DAEMON], {
      detached: true,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      env: {
        ...options.env,
        AGENT_DEVICE_STATE_DIR: state,
        AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
        AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1',
      },
    })
    let gone = false
    const exited = child.exited.then(() => {
      gone = true
      void rm(state, { recursive: true, force: true }).catch(() => undefined)
    })
    const end = (): void => {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // The whole group is gone already.
      }
    }
    const until = options.clock.now() + START_MS
    while (!gone && options.clock.now() < until) {
      try {
        const { httpPort, token } = JSON.parse(await readFile(info, 'utf8'))
        if (Number.isInteger(httpPort) && typeof token === 'string')
          return { url: `http://127.0.0.1:${httpPort}`, token, end, exited }
      } catch {
        // Not written yet.
      }
      await options.clock.sleep(100)
    }
    end()
    throw new Error('it did not say where it listens')
  }
}
