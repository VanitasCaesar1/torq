// The way to an SSH host: `ssh -L` to the gate's port, behind a port that Torq holds itself (forward.ts;
// docs/designs/sim-host.md, "Commands"). A command ends its own. `check --keep` leaves one behind for each host: a
// process of Torq's that holds the port and `ssh`, starts `ssh` again when it ends, and stops when the sessions that
// need it have ended. Its record in `.torq/sim/tunnels/` names it by pid and start time, so a killed one is cleaned up
// and a reused pid is not mistaken for it. Commands and the process change a record under its lock (lock.ts).
import { existsSync } from 'node:fs'
import { link, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CliError, HttpError } from '../../errors'
import { childEnv } from '../../ship/env'
import { processStart as linuxProcessStart } from '../emulator'
import { HostClient } from './client'
import { accepts, holdPort, ownedFolders, removeSocketFolder, socketFolder, writeOwner, type Front } from './forward'
import { checkTarget, readHosts, SESSION_ID, writePrivate } from './hosts'
import { withLock } from './lock'
import { LEFT_MS, PID_SPACE, pidSpace } from './pid-space'
import { GATE_PORT } from './protocol'

type Env = Record<string, string | undefined>

/** For `ssh` to sign in. A person may have to type a passphrase. */
const READY_MS = 120_000
/** For the gate to answer, once `ssh` has signed in. */
const GATE_MS = 15_000
const READY_POLL_MS = 200
const KEEP_POLL_MS = 1000
/** How often a tunnel that stays asks the gate, and how long it lives without an answer. */
const ASK_MS = 60_000
const SILENT_MS = 2 * 3600_000
/** A round of the keeper that took this long was a machine asleep: its longest waits add up to less than a minute. */
const SLEPT_MS = 120_000
/** How long the keeper waits before it starts `ssh` again, longer each time the gate did not answer. */
const AGAIN_MS = [1000, 2000, 5000, 15_000, 60_000]
/** How many starts may fail before the gate first answers. */
const FIRST_TRIES = 3
/** How long the process that was just started has to find its record. */
const RECORD_MS = 10_000
/** How often a command looks for a tunnel or starts one, when the one it found ended meanwhile. */
const ROUNDS = 5

export interface SshProcess {
  pid: number
  exited: Promise<number>
  kill(): void
}

export interface TunnelDeps {
  /** `ssh` with its errors on standard error, so a person sees what it asks and why it fails. `heard` gets them too. */
  ssh: (argv: string[], env: Env, heard: (text: string) => void) => SshProcess
  /** Starts the process that holds a tunnel after the command has returned. */
  keeper: (file: string, env: Env) => { pid: number; unref(): void }
  /** True when a gate answers at the address. */
  healthy: (url: string) => Promise<boolean>
  /** When the process started, in a form that differs for another process with the same pid. Null when it is gone. */
  processStart: (pid: number) => Promise<string | null>
  kill: (pid: number) => void
  /** Says in the folder of an `ssh`'s socket that it is this process's. */
  own: (folder: string, ssh: number) => Promise<void>
  /** Ends what processes of Torq's left that were killed. */
  sweep: () => Promise<void>
  fetch: typeof fetch
  /** Ends this process. */
  exit: (code: number) => void
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** This process. */
  pid: number
  /** The pids it can see (pid-space.ts). */
  space: string
}

/** `/proc` on Linux; elsewhere `ps`, which says the start to the second. */
async function processStart(pid: number): Promise<string | null> {
  if (process.platform === 'linux') return linuxProcessStart(pid)
  const child = Bun.spawn(['ps', '-o', 'stat=,lstart=', '-p', String(pid)], {
    // Commands with another language or time zone must read the same start.
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    stdout: 'pipe',
    stderr: 'ignore',
  })
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  const [state = '', ...start] = text.trim().split(/\s+/)
  return code !== 0 || state === '' || state.startsWith('Z') ? null : start.join(' ')
}

/** `bin.js` of the bundled CLI, or `bin.ts` when run from source. */
function binPath(): string {
  const files = ['./bin.js', '../../bin.ts'].map((path) => fileURLToPath(new URL(path, import.meta.url)))
  return files.find((file) => existsSync(file)) ?? (files[0] as string)
}

export const KEEPER_COMMAND = 'sim-tunnel'

/**
 * What `ssh` says of each connection to a unix socket, as if it were a TCP one (OpenSSH 10.5 on macOS). It means
 * nothing, and no option stops it without hiding errors too.
 */
const NOISE = /^[gs]etsockopt TCP_NODELAY: [^\n]*\n/gm

/** `ssh`, with what it says passed on without the noise. It has ended once all it said is out. */
function spawnSsh(argv: string[], env: Env, heard: (text: string) => void): SshProcess {
  const child = Bun.spawn(argv, { env: childEnv(env), stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })
  const said = child.stderr.getReader()
  const passed = (async () => {
    // `ssh` writes a line at once, so none is cut in two.
    for (let part = await said.read(); !part.done; part = await said.read()) {
      const text = new TextDecoder().decode(part.value).replace(NOISE, '')
      process.stderr.write(text)
      heard(text)
    }
  })().catch(() => undefined)
  const exited = child.exited.then(async (code) => {
    // A `ProxyCommand` that stays behind would keep the pipe open.
    await Promise.race([passed, Bun.sleep(200)])
    void said.cancel()
    return code
  })
  return { pid: child.pid, exited, kill: () => child.kill() }
}

const killProcess = (pid: number): void => {
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // It ended first.
  }
}

/** A command that got SIGKILL, as from an agent that waits no longer, could not end its `ssh`, which would go on. */
export async function sweepFolders(base?: string, space = pidSpace()): Promise<void> {
  for (const { folder, owner, touched } of await ownedFolders(base)) {
    if (owner.space !== space) {
      if (Date.now() - touched > LEFT_MS) removeSocketFolder(folder)
      continue
    }
    const [torq, ssh] = await Promise.all([processStart(owner.torq.pid), processStart(owner.ssh.pid)])
    if (torq === owner.torq.start) continue
    if (ssh !== null && ssh === owner.ssh.start) killProcess(owner.ssh.pid)
    removeSocketFolder(folder)
  }
}

export const realTunnelDeps: TunnelDeps = {
  ssh: spawnSsh,
  keeper: (file, env) =>
    Bun.spawn([process.execPath, binPath(), KEEPER_COMMAND, file], {
      env: childEnv(env),
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      detached: true,
    }),
  healthy: (url) =>
    fetch(`${url}/v1/health`, { signal: AbortSignal.timeout(2000) }).then(
      (response) => response.ok,
      () => false,
    ),
  processStart,
  kill: killProcess,
  own: async (folder, ssh) => {
    const [mine, its] = await Promise.all([processStart(process.pid), processStart(ssh)])
    if (mine === null || its === null) return
    const space = pidSpace()
    writeOwner(folder, { torq: { pid: process.pid, start: mine }, ssh: { pid: ssh, start: its }, space })
  },
  sweep: () => sweepFolders(),
  fetch: globalThis.fetch,
  exit: (code) => process.exit(code),
  sleep: (ms) => Bun.sleep(ms),
  now: Date.now,
  pid: process.pid,
  space: pidSpace(),
}

/**
 * `ssh` forwards a unix socket, not a port. The settings of the user's config that would leave the socket unmade, hand
 * it to another `ssh` (a `ControlMaster`) or to a process that Torq can not end (`ForkAfterAuthentication`), or keep a
 * dead connection, are set here. Who may open the socket is the folder's matter: `ssh` takes `StreamLocalBindMask` from
 * the config even over the command line.
 * `ExitOnForwardFailure` is off because it counts the config's own `LocalForward`s, whose ports another `ssh` to the
 * host already holds: the command's own, when a tunnel that stays starts beside it. `startSsh` sees to Torq's socket.
 * `ssh` before 8.7 does not know `ForkAfterAuthentication`. The first `IgnoreUnknown` it reads is the only one, so this
 * one stands in for the config's too and must hold all that it may name.
 * `batch` is for an `ssh` without a terminal: it fails where it would ask.
 */
export const sshArgs = (target: string, socket: string, batch = false): string[] => [
  'ssh',
  '-N',
  '-L',
  `${socket}:127.0.0.1:${GATE_PORT}`,
  '-o',
  'IgnoreUnknown=*',
  '-o',
  'ForkAfterAuthentication=no',
  '-o',
  'ExitOnForwardFailure=no',
  '-o',
  'ClearAllForwardings=no',
  '-o',
  'ControlMaster=no',
  '-o',
  'ControlPath=none',
  '-o',
  'ServerAliveInterval=15',
  '-o',
  'ServerAliveCountMax=3',
  // Without it `ssh` prints a line for each try while no gate listens. A login it refuses still shows.
  '-o',
  'LogLevel=ERROR',
  ...(batch ? ['-o', 'BatchMode=yes'] : []),
  '--',
  checkTarget(target),
]

/** An `ssh` that is running, the socket it is to make, and whether it has ended. */
function startSsh(target: string, env: Env, deps: TunnelDeps, front: Front, batch = false) {
  const { folder, socket, remove } = socketFolder()
  let child: SshProcess | undefined
  const state = {
    pid: 0,
    folder,
    socket,
    startedAt: deps.now(),
    /** It signed in and could not make its socket, for which it does not end. */
    unbound: false,
    exit: null as number | null,
    kill() {
      child?.kill()
      remove()
    },
  }
  try {
    child = deps.ssh(sshArgs(target, socket, batch), env, (text) => {
      // It names the socket only to say what is wrong with it.
      if (!text.includes(socket)) return
      state.unbound = true
      state.kill()
    })
  } catch (error) {
    remove()
    throw error
  }
  state.pid = child.pid
  // It may have ended by then, and its folder with it.
  void deps.own(folder, child.pid).catch(() => undefined)
  void child.exited.then((code) => {
    state.exit = code
    remove()
    front.drop()
  })
  return state
}

/** Where connections to the held port go: to the socket of an `ssh` that runs. */
const through = (ssh: ReturnType<typeof startSsh> | null): string | null =>
  ssh !== null && ssh.exit === null ? ssh.socket : null

/** The handlers of `onEnd`. */
const ours = new WeakSet<object>()

/**
 * Ends this process on SIGTERM, SIGHUP or SIGINT, and `end` first, so no `ssh` is left running. A Ctrl+C that a command
 * handles itself, as a check on a host does to end its session, is that command's. Returns what takes it off.
 */
function onEnd(end: () => void, deps: TunnelDeps): () => void {
  const codes = { SIGTERM: 143, SIGHUP: 129, SIGINT: 130 } as const
  const handlers = (['SIGTERM', 'SIGHUP', 'SIGINT'] as const).map((signal) => {
    const handler = () => {
      if (signal === 'SIGINT' && process.listeners(signal).some((one) => !ours.has(one))) return
      end()
      deps.exit(codes[signal])
    }
    ours.add(handler)
    process.on(signal, handler)
    return () => void process.off(signal, handler)
  })
  return () => handlers.forEach((off) => off())
}

export interface Tunnel {
  url: string
  port: number
  /** Starts `ssh` again, behind the same port, when it has ended or its socket is gone. */
  ensure(): Promise<void>
  close(): void
}

/** Opens a tunnel and waits until the gate answers through it. */
export async function openTunnel(target: string, env: Env, deps: TunnelDeps = realTunnelDeps): Promise<Tunnel> {
  let ssh: ReturnType<typeof startSsh> | null = null
  await deps.sweep().catch(() => undefined)
  const front = await holdPort(() => through(ssh))
  const url = `http://127.0.0.1:${front.port}`
  const end = () => ssh?.kill()
  const off = onEnd(end, deps)
  const close = () => {
    off()
    end()
    front.close()
  }
  const start = async () => {
    if (ssh !== null && ssh.exit === null) {
      if (existsSync(ssh.socket)) return
      ssh.kill()
    }
    const started = (ssh = startSsh(target, env, deps, front))
    let until = deps.now() + READY_MS
    let signedIn = false
    for (;;) {
      if (started.unbound)
        throw new CliError(
          `ssh signed in to ${target} but could not make its socket in ${started.folder}. Set TMPDIR to a folder on this computer's own disk`,
        )
      if (started.exit !== null)
        throw new CliError(`ssh to ${target} ended (exit ${started.exit}). Check that \`ssh ${target}\` works`)
      if (!signedIn && (await accepts(started.socket))) {
        signedIn = true
        until = deps.now() + GATE_MS
      }
      if (signedIn && (await deps.healthy(url))) return
      if (deps.now() >= until) {
        end()
        throw new CliError(
          signedIn
            ? `no gate answered through ssh to ${target}. Check that \`docker compose up -d\` ran on the server, and that its SSH server allows forwarding (\`AllowTcpForwarding\`)`
            : `ssh to ${target} did not sign in within 2 minutes. Check that \`ssh ${target}\` works`,
        )
      }
      await deps.sleep(READY_POLL_MS)
    }
  }
  let starting: Promise<void> | null = null
  const ensure = () => (starting ??= start().finally(() => (starting = null)))
  await ensure().catch((error: unknown) => {
    close()
    throw error
  })
  return { url, port: front.port, ensure, close }
}

// ---- The tunnels that stay ------------------------------------------------------------------------------------------

export interface TunnelRecord {
  v: 1
  /** The checkout and the host's name in it, which is where the token is. */
  root: string
  host: string
  target: string
  /** 0 until the process that holds the tunnel has its port. */
  port: number
  /** The sessions that need the tunnel. */
  sessions: string[]
  /** The process that holds it. */
  pid: number
  start: string
  startedAt: number
}

/**
 * The records of the tunnels whose processes this one can see. A container or a sandbox with pids of its own has its
 * own folder, or it would take the machine's live tunnel for a dead one, and its lock too.
 */
const tunnelsDir = (root: string, { space }: TunnelDeps): string => join(root, '.torq', 'sim', 'tunnels', space)
const recordFile = (root: string, host: string, deps: TunnelDeps): string =>
  join(tunnelsDir(root, deps), `${host}.json`)
/** The keeper's `ssh` and its socket's folder, which are left when the keeper is killed. Only the keeper writes it. */
const sshFile = (file: string): string => file.replace(/\.json$/, '.ssh')
/**
 * Runs `run` while no other command or keeper changes the record. A record is read and written, or removed, only under
 * its lock: two commands would lose each other's session, and a keeper would end under a session just added.
 */
const locked = <T>(file: string, deps: TunnelDeps, run: () => Promise<T>): Promise<T> =>
  withLock(file.replace(/\.json$/, '.lock'), deps, run)

async function readRecord(file: string): Promise<TunnelRecord | null> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as TunnelRecord
    const ok =
      value.v === 1 &&
      Number.isInteger(value.pid) &&
      value.pid > 1 &&
      Number.isInteger(value.port) &&
      typeof value.start === 'string' &&
      Array.isArray(value.sessions) &&
      value.sessions.every((id) => SESSION_ID.test(id))
    return ok ? value : null
  } catch {
    return null
  }
}

const save = (file: string, record: TunnelRecord): Promise<void> => writePrivate(file, JSON.stringify(record))

/** Writes a record where there is none. False when another command's is there. */
async function create(file: string, record: TunnelRecord): Promise<boolean> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const next = `${file}.${record.pid}.new`
  await writeFile(next, JSON.stringify(record), { mode: 0o600 })
  try {
    // Unlike a rename, a link takes nobody's place.
    await link(next, file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return false
  } finally {
    await rm(next, { force: true })
  }
}

const running = async ({ pid, start }: { pid: number; start: string }, deps: TunnelDeps): Promise<boolean> =>
  (await deps.processStart(pid)) === start

/**
 * Ends the record's processes that still run, and removes its files. Called under the lock. Files that now name another
 * process are that one's, and stay.
 */
async function remove(file: string, record: TunnelRecord | null, deps: TunnelDeps): Promise<void> {
  if (record !== null && record.pid !== deps.pid && (await running(record, deps))) deps.kill(record.pid)
  const held = await readRecord(file)
  if (held !== null && held.pid !== record?.pid) return
  const ssh = await readFile(sshFile(file), 'utf8')
    .then((text) => JSON.parse(text) as { pid: number; start: string; folder: string })
    .catch(() => null)
  if (ssh !== null && ssh.pid > 1 && (await running(ssh, deps))) deps.kill(ssh.pid)
  if (typeof ssh?.folder === 'string') removeSocketFolder(ssh.folder)
  await rm(sshFile(file), { force: true })
  await rm(file, { force: true })
}

/** Removes the records of containers and sandboxes that are long gone. */
async function forgetSpaces(root: string, deps: TunnelDeps): Promise<void> {
  const all = join(root, '.torq', 'sim', 'tunnels')
  for (const name of await readdir(all).catch(() => [] as string[])) {
    if (!PID_SPACE.test(name) || name === deps.space) continue
    const folder = join(all, name)
    const { mtimeMs } = await stat(folder).catch(() => ({ mtimeMs: Infinity }))
    if (Date.now() - mtimeMs > LEFT_MS) await rm(folder, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** The tunnels that stay for this checkout, after removing what killed ones left. */
export async function listTunnels(root: string, deps: TunnelDeps = realTunnelDeps): Promise<TunnelRecord[]> {
  await forgetSpaces(root, deps)
  const names = await readdir(tunnelsDir(root, deps)).catch(() => [] as string[])
  const found: TunnelRecord[] = []
  for (const name of names.filter((item) => item.endsWith('.json')).sort()) {
    const file = join(tunnelsDir(root, deps), name)
    const record = await readRecord(file)
    if (record !== null && (await running(record, deps))) found.push(record)
    else
      await locked(file, deps, async () => {
        // Another command may have cleaned up, and started one of its own.
        const now = await readRecord(file)
        if (now === null || !(await running(now, deps))) await remove(file, now, deps)
      })
  }
  return found
}

/**
 * Waits until the keeper `pid` has written its port and, with `healthy`, until the gate answers through it. While the
 * keeper runs the port is its own, so what answers there came through its `ssh`. Returns the record, or null when the
 * keeper ended or the time ran out.
 */
async function comesUp(
  file: string,
  keeper: { pid: number; start: string },
  deps: TunnelDeps,
  healthy: boolean,
): Promise<TunnelRecord | null> {
  const until = deps.now() + RECORD_MS * 3
  for (;;) {
    const record = await readRecord(file)
    if (record?.pid === keeper.pid && record.start === keeper.start && record.port > 0)
      if (!healthy || (await deps.healthy(`http://127.0.0.1:${record.port}`))) return record
    if (deps.now() >= until || !(await running(keeper, deps))) return null
    await deps.sleep(READY_POLL_MS)
  }
}

interface Kept {
  root: string
  host: string
  target: string
  session: string
  env: Env
}

/** Keeps a tunnel to the host until the session has ended: the one that is there, or a new one. Returns its address. */
export async function keepTunnel(input: Kept, deps: TunnelDeps = realTunnelDeps): Promise<string> {
  const file = recordFile(input.root, input.host, deps)
  for (let round = 0; round < ROUNDS; round++) {
    const there = (await listTunnels(input.root, deps)).find((record) => record.host === input.host)
    if (there !== undefined && there.target !== input.target) await locked(file, deps, () => remove(file, there, deps))
    const url = await (there?.target === input.target
      ? joinTunnel(file, there, input, deps)
      : beginTunnel(file, input, deps))
    if (url !== null) return url
  }
  throw new CliError(`the tunnel to ${input.target} ended each time. Run this again`)
}

/** Adds the session to the tunnel that is there. Null when that one has ended meanwhile. */
async function joinTunnel(file: string, there: TunnelRecord, input: Kept, deps: TunnelDeps): Promise<string | null> {
  const down = async () => {
    if (!(await running(there, deps))) return null
    throw new CliError(`the tunnel to ${input.target} is down and did not come back. It is still tried: run this again`)
  }
  // One that another command has just started has no port yet.
  if ((await comesUp(file, there, deps, false)) === null) return down()
  const held = await locked(file, deps, async () => {
    const now = await readRecord(file)
    if (now?.pid !== there.pid || !(await running(there, deps))) return null
    await save(file, { ...now, sessions: [...new Set([...now.sessions, input.session])] })
    return now
  })
  if (held === null) return null
  // Its `ssh` may be away: a laptop slept, or changed its network.
  return (await comesUp(file, there, deps, true)) === null ? down() : `http://127.0.0.1:${held.port}`
}

/** Starts the process that holds a new tunnel. Null when another command was first: that one's is used then. */
async function beginTunnel(file: string, input: Kept, deps: TunnelDeps): Promise<string | null> {
  const { root, host, target, session, env } = input
  const child = deps.keeper(file, env)
  const start = await deps.processStart(child.pid)
  const failed = new CliError(
    `no tunnel to ${target} stayed. If your SSH key has a passphrase, add it to ssh-agent (\`ssh-add\`)`,
  )
  if (start === null) throw failed
  const record: TunnelRecord = {
    ...{ v: 1, root, host, target, port: 0, sessions: [session] },
    ...{ pid: child.pid, start, startedAt: deps.now() },
  }
  let first = false
  try {
    first = await locked(file, deps, () => create(file, record))
  } finally {
    if (!first) deps.kill(child.pid)
  }
  if (!first) return null
  child.unref()
  const up = await comesUp(file, record, deps, true)
  if (up !== null) return `http://127.0.0.1:${up.port}`
  await locked(file, deps, () => remove(file, record, deps))
  throw failed
}

/** Takes a session off the host's tunnel, and ends the tunnel with its last one. */
export async function dropSession(
  root: string,
  host: string,
  session: string,
  deps: TunnelDeps = realTunnelDeps,
): Promise<void> {
  const file = recordFile(root, host, deps)
  if (!existsSync(file)) return
  await locked(file, deps, async () => {
    const record = await readRecord(file)
    const sessions = record?.sessions.filter((id) => id !== session) ?? []
    if (record !== null && sessions.length > 0 && (await running(record, deps)))
      await save(file, { ...record, sessions })
    else await remove(file, record, deps)
  })
}

export async function endTunnel(root: string, host: string, deps: TunnelDeps = realTunnelDeps): Promise<void> {
  const file = recordFile(root, host, deps)
  if (existsSync(file)) await locked(file, deps, async () => remove(file, await readRecord(file), deps))
}

/**
 * Whether every session the record names has ended. The gate's list is asked once, with the token the checkout has now:
 * a host that was added again has a new one. A host that is gone from the checkout, or is another server's by now, has
 * no session here either.
 */
async function allEnded(record: TunnelRecord, url: string, deps: TunnelDeps): Promise<boolean> {
  const saved = async () => (await readHosts(record.root)).get(record.host)
  const host = await saved()
  if (host?.ssh !== record.target) return true
  try {
    const listed = await new HostClient(url, host.token, deps.fetch).sessions()
    const open = new Set(listed.filter((one) => one.state !== 'ended').map((one) => one.id))
    return !record.sessions.some((id) => open.has(id))
  } catch (error) {
    // A token the gate no longer takes has no session left, unless it was replaced while the gate was asked.
    if (error instanceof HttpError && error.status === 401) return (await saved())?.token === host.token
    throw error
  }
}

/** The process that stays. It ends when its record is taken away. */
export async function runKeeper(file: string, env: Env, deps: TunnelDeps = realTunnelDeps): Promise<void> {
  const mine = async () => {
    const record = await readRecord(file)
    return record?.pid === deps.pid ? record : null
  }
  // The command writes the record once it knows this process.
  const until = deps.now() + RECORD_MS
  let record = await mine()
  while (record === null) {
    if (deps.now() >= until) return
    await deps.sleep(READY_POLL_MS)
    record = await mine()
  }
  let ssh: ReturnType<typeof startSsh> | null = null
  // Held until this process ends, also while `ssh` is away.
  const front = await holdPort(() => through(ssh))
  const url = `http://127.0.0.1:${front.port}`
  /** The gate has answered through this `ssh`. */
  let up = false
  /** Starts in a row that ended before the gate answered, and when the next is due. */
  let failed = 0
  let retryAt: number | null = null
  let answered = deps.now()
  let asked = deps.now()
  let touched = deps.now()
  const off = onEnd(() => ssh?.kill(), deps)
  try {
    // The one write of the port. Commands wait for it before they add a session.
    const bound = await locked(file, deps, async () => {
      const unbound = await mine()
      if (unbound !== null) await save(file, { ...unbound, port: front.port })
      return unbound !== null
    })
    if (!bound) return
    for (;;) {
      const began = deps.now()
      if (ssh !== null && ssh.exit !== null && retryAt === null) {
        failed = up ? 0 : failed + 1
        // The command still waits for the first answer, and a server locks out whoever fails to sign in too often. Once
        // it has its answer it gives the address out, maybe before this loop has asked: so it is the port that knows.
        if (!front.answered && failed >= FIRST_TRIES) break
        retryAt = deps.now() + (failed === 0 ? 0 : (AGAIN_MS[Math.min(failed, AGAIN_MS.length) - 1] as number))
        up = false
      }
      if (ssh === null || (retryAt !== null && deps.now() >= retryAt)) {
        retryAt = null
        ssh = startSsh(record.target, env, deps, front, true)
        const { pid, folder } = ssh
        const start = await deps.processStart(pid)
        if (start !== null) await writePrivate(sshFile(file), JSON.stringify({ pid, start, folder }))
      }
      await deps.sleep(KEEP_POLL_MS)
      record = await mine()
      if (record === null) return
      // For those who can not see this process, that it runs.
      if (deps.now() - touched >= ASK_MS) {
        touched = deps.now()
        const at = new Date()
        for (const folder of [dirname(file), ssh.folder]) await utimes(folder, at, at).catch(() => undefined)
      }
      // Whatever cleans the temporary folder took its socket. `ssh` does not notice, and nothing reaches it any more.
      if (up && ssh.exit === null && !existsSync(ssh.socket)) ssh.kill()
      if (!up && ssh.exit === null) {
        up = (await deps.healthy(url)) && ssh.exit === null
        // `ssh` has no limit of its own for signing in. A network that changed meanwhile leaves it waiting for good.
        if (!up && deps.now() - ssh.startedAt >= READY_MS && !(await accepts(ssh.socket))) ssh.kill()
      }
      // Nothing is asked while no `ssh` runs: the connection would only be closed.
      if (up && ssh.exit === null && deps.now() - asked >= ASK_MS) {
        asked = deps.now()
        const names = record.sessions.join()
        const ended = await allEnded(record, url, deps).catch(() => null)
        if (ended !== null) answered = deps.now()
        // The record stays when a command added a session while the gate was asked. One that comes later finds none.
        const over = async () => {
          const now = await mine()
          if (now !== null && now.sessions.join() !== names) return false
          await remove(file, now, deps)
          return true
        }
        if (ended === true && (await locked(file, deps, over).catch(() => false))) return
      }
      // Nobody could answer a machine that was asleep. It has the whole time again to find the gate.
      if (deps.now() - began >= SLEPT_MS) answered = deps.now()
      if (deps.now() - answered >= SILENT_MS) break
    }
    await locked(file, deps, async () => remove(file, await mine(), deps))
  } finally {
    off()
    ssh?.kill()
    front.close()
  }
}
