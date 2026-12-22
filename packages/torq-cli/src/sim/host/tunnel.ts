// The way to an SSH host: `ssh -L` to the gate's port (docs/designs/sim-host.md, "Commands"). A command ends its own.
// `check --keep` leaves one behind for each host: a process of Torq's that holds `ssh`, starts it again on the same
// port when it ends, and stops when the sessions that need it have ended. Its record in `.torq/sim/tunnels/` names it
// by pid and start time, so a killed one is cleaned up and a reused pid is not mistaken for it.
import { existsSync } from 'node:fs'
import { readdir, readFile, rm } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CliError, HttpError } from '../../errors'
import { childEnv } from '../../ship/env'
import { processStart as linuxProcessStart } from '../emulator'
import { HostClient } from './client'
import { checkTarget, findHost, SESSION_ID, writePrivate } from './hosts'
import { GATE_PORT } from './protocol'

type Env = Record<string, string | undefined>

/** A person may have to type a passphrase. */
const READY_MS = 120_000
/** What the gate gets once the local port accepts a connection, which `ssh` does only after it has signed in. */
const GATE_MS = 15_000
const READY_POLL_MS = 200
const KEEP_POLL_MS = 1000
/** How often a tunnel that stays asks the gate, and how long it lives without an answer. */
const ASK_MS = 60_000
const SILENT_MS = 2 * 3600_000
/** How long the keeper waits before it starts `ssh` again, longer each time the gate did not answer. */
const AGAIN_MS = [1000, 2000, 5000, 15_000, 60_000]
/** How many starts may fail before the gate first answers. */
const FIRST_TRIES = 3
/** How long the process that was just started has to find its record. */
const RECORD_MS = 10_000

export interface SshProcess {
  pid: number
  exited: Promise<number>
  kill(): void
}

export interface TunnelDeps {
  /** `ssh` with its errors on standard error, so a person sees what it asks and why it fails. */
  ssh: (argv: string[], env: Env) => SshProcess
  /** Starts the process that holds a tunnel after the command has returned. */
  keeper: (file: string, env: Env) => { pid: number; unref(): void }
  freePort: () => Promise<number>
  /** True when a gate answers at the address. */
  healthy: (url: string) => Promise<boolean>
  /** True when the local port accepts a connection. */
  listening: (port: number) => Promise<boolean>
  /** When the process started, in a form that differs for another process with the same pid. Null when it is gone. */
  processStart: (pid: number) => Promise<string | null>
  kill: (pid: number) => void
  fetch: typeof fetch
  /** Ends this process. */
  exit: (code: number) => void
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** This process. */
  pid: number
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

export const realTunnelDeps: TunnelDeps = {
  ssh: (argv, env) => Bun.spawn(argv, { env: childEnv(env), stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' }),
  keeper: (file, env) =>
    Bun.spawn([process.execPath, binPath(), KEEPER_COMMAND, file], {
      env: childEnv(env),
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      detached: true,
    }),
  freePort: () =>
    new Promise((done, fail) => {
      const server = createServer()
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as { port: number }
        server.close((error) => (error ? fail(error) : done(port)))
      })
    }),
  healthy: (url) =>
    fetch(`${url}/v1/health`, { signal: AbortSignal.timeout(2000) }).then(
      (response) => response.ok,
      () => false,
    ),
  listening: (port) =>
    new Promise((done) => {
      const socket = connect(port, '127.0.0.1')
      const settle = (accepted: boolean) => {
        socket.destroy()
        done(accepted)
      }
      socket.once('connect', () => settle(true)).once('error', () => settle(false))
    }),
  processStart,
  kill: (pid) => {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // It ended first.
    }
  },
  fetch: globalThis.fetch,
  exit: (code) => process.exit(code),
  sleep: (ms) => Bun.sleep(ms),
  now: Date.now,
  pid: process.pid,
}

/** `batch` is for an `ssh` without a terminal: it fails where it would ask. */
export const sshArgs = (target: string, port: number, batch = false): string[] => [
  'ssh',
  '-N',
  '-L',
  `127.0.0.1:${port}:127.0.0.1:${GATE_PORT}`,
  '-o',
  'ExitOnForwardFailure=yes',
  '-o',
  'ServerAliveInterval=15',
  // Without it `ssh` prints a line for each try while no gate listens. A login it refuses still shows.
  '-o',
  'LogLevel=ERROR',
  ...(batch ? ['-o', 'BatchMode=yes'] : []),
  '--',
  checkTarget(target),
]

/** An `ssh` that is running, and whether it has ended. */
function startSsh(target: string, port: number, env: Env, deps: TunnelDeps, batch = false) {
  const child = deps.ssh(sshArgs(target, port, batch), env)
  const state = { child, exit: null as number | null }
  void child.exited.then((code) => (state.exit = code))
  return state
}

/**
 * Ends this process on SIGTERM or SIGHUP, and `end` first, so no `ssh` is left running. Returns what takes it off.
 */
function onEnd(end: () => void, deps: TunnelDeps): () => void {
  const handlers = (['SIGTERM', 'SIGHUP'] as const).map((signal) => {
    const handler = () => {
      end()
      deps.exit(signal === 'SIGTERM' ? 143 : 129)
    }
    process.on(signal, handler)
    return () => void process.off(signal, handler)
  })
  return () => handlers.forEach((off) => off())
}

export interface Tunnel {
  url: string
  port: number
  /** Starts `ssh` again, on the same port, when it has ended. */
  ensure(): Promise<void>
  close(): void
}

/** Opens a tunnel and waits until the gate answers through it. */
export async function openTunnel(target: string, env: Env, deps: TunnelDeps = realTunnelDeps): Promise<Tunnel> {
  const port = await deps.freePort()
  const url = `http://127.0.0.1:${port}`
  let ssh: ReturnType<typeof startSsh> | null = null
  const end = () => ssh?.child.kill()
  const off = onEnd(end, deps)
  const close = () => {
    off()
    end()
  }
  const ensure = async () => {
    if (ssh !== null && ssh.exit === null) return
    const started = (ssh = startSsh(target, port, env, deps))
    let until = deps.now() + READY_MS
    let signedIn = false
    for (;;) {
      if (started.exit !== null)
        throw new CliError(`ssh to ${target} ended (exit ${started.exit}). Check that \`ssh ${target}\` works`)
      // Anything on the port that answers counts, though `ssh` may still be signing in. That is accepted: another account
      // on the developer's own machine would have to take the port in the moment before `ssh` binds it.
      if (await deps.healthy(url)) return
      if (!signedIn && (await deps.listening(port))) {
        signedIn = true
        until = Math.min(until, deps.now() + GATE_MS)
      }
      if (deps.now() >= until) {
        end()
        throw new CliError(
          `no gate answered through ssh to ${target}. Check that \`docker compose up -d\` ran on the server`,
        )
      }
      await deps.sleep(READY_POLL_MS)
    }
  }
  await ensure().catch((error: unknown) => {
    close()
    throw error
  })
  return { url, port, ensure, close }
}

// ---- The tunnels that stay ------------------------------------------------------------------------------------------

export interface TunnelRecord {
  v: 1
  /** The checkout and the host's name in it, which is where the token is. */
  root: string
  host: string
  target: string
  port: number
  /** The sessions that need the tunnel. */
  sessions: string[]
  /** The process that holds it. */
  pid: number
  start: string
  startedAt: number
}

const tunnelsDir = (root: string): string => join(root, '.torq', 'sim', 'tunnels')
const recordFile = (root: string, host: string): string => join(tunnelsDir(root), `${host}.json`)
/** The keeper's `ssh`, which lives on when the keeper is killed. Only the keeper writes it. */
const sshFile = (file: string): string => file.replace(/\.json$/, '.ssh')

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

const running = async (pid: number, start: string, deps: TunnelDeps): Promise<boolean> =>
  (await deps.processStart(pid)) === start

/**
 * Ends the record's processes that still run, and removes its files. Files that now name another process are that one's:
 * two commands may keep a tunnel to a host at once, and the later one's record stays.
 */
async function remove(file: string, record: TunnelRecord | null, deps: TunnelDeps): Promise<void> {
  if (record !== null && record.pid !== deps.pid && (await running(record.pid, record.start, deps)))
    deps.kill(record.pid)
  const held = await readRecord(file)
  if (held !== null && held.pid !== record?.pid) return
  const ssh = await readFile(sshFile(file), 'utf8')
    .then((text) => JSON.parse(text) as { pid: number; start: string })
    .catch(() => null)
  if (ssh !== null && ssh.pid > 1 && (await running(ssh.pid, ssh.start, deps))) deps.kill(ssh.pid)
  await rm(sshFile(file), { force: true })
  await rm(file, { force: true })
}

/** The tunnels that stay for this checkout, after removing what killed ones left. */
export async function listTunnels(root: string, deps: TunnelDeps = realTunnelDeps): Promise<TunnelRecord[]> {
  const names = await readdir(tunnelsDir(root)).catch(() => [] as string[])
  const found: TunnelRecord[] = []
  for (const name of names.filter((item) => item.endsWith('.json')).sort()) {
    const file = join(tunnelsDir(root), name)
    const record = await readRecord(file)
    if (record !== null && (await running(record.pid, record.start, deps))) found.push(record)
    else await remove(file, record, deps)
  }
  return found
}

/** Keeps a tunnel to the host until the session has ended: the one that is there, or a new one. Returns its address. */
export async function keepTunnel(
  input: { root: string; host: string; target: string; session: string; env: Env },
  deps: TunnelDeps = realTunnelDeps,
): Promise<string> {
  const { root, host, target, session, env } = input
  const file = recordFile(root, host)
  const there = (await listTunnels(root, deps)).find((record) => record.host === host)
  if (there?.target === target) {
    await save(file, { ...there, sessions: [...new Set([...there.sessions, session])] })
    return `http://127.0.0.1:${there.port}`
  }
  if (there !== undefined) await remove(file, there, deps)

  const port = await deps.freePort()
  const child = deps.keeper(file, env)
  const start = await deps.processStart(child.pid)
  const failed = new CliError(
    `no tunnel to ${target} stayed. If your SSH key has a passphrase, add it to ssh-agent (\`ssh-add\`)`,
  )
  if (start === null) throw failed
  const record: TunnelRecord = {
    ...{ v: 1, root, host, target, port, sessions: [session] },
    ...{ pid: child.pid, start, startedAt: deps.now() },
  }
  await save(file, record)
  child.unref()
  const until = deps.now() + RECORD_MS * 3
  const url = `http://127.0.0.1:${port}`
  while (!(await deps.healthy(url))) {
    if (deps.now() >= until || !(await running(child.pid, start, deps))) {
      await remove(file, record, deps)
      throw failed
    }
    await deps.sleep(READY_POLL_MS)
  }
  return url
}

/** Takes a session off the host's tunnel, and ends the tunnel with its last one. */
export async function dropSession(
  root: string,
  host: string,
  session: string,
  deps: TunnelDeps = realTunnelDeps,
): Promise<void> {
  const record = (await listTunnels(root, deps)).find((item) => item.host === host)
  if (record === undefined) return
  const sessions = record.sessions.filter((id) => id !== session)
  if (sessions.length === 0) await remove(recordFile(root, host), record, deps)
  else await save(recordFile(root, host), { ...record, sessions })
}

export async function endTunnel(root: string, host: string, deps: TunnelDeps = realTunnelDeps): Promise<void> {
  const file = recordFile(root, host)
  await remove(file, await readRecord(file), deps)
}

/** Whether every session the record names has ended. The gate's list is asked once. */
async function allEnded(record: TunnelRecord, client: HostClient): Promise<boolean> {
  try {
    const open = new Set((await client.sessions()).filter((one) => one.state !== 'ended').map((one) => one.id))
    return !record.sessions.some((id) => open.has(id))
  } catch (error) {
    // A token the gate no longer takes has no session left either.
    if (error instanceof HttpError && error.status === 401) return true
    throw error
  }
}

/** The process that stays. It only reads its record, which the commands change, and ends when that is taken away. */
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
  const { token } = await findHost(record.root, record.host)
  const client = new HostClient(`http://127.0.0.1:${record.port}`, token, deps.fetch)
  let ssh: ReturnType<typeof startSsh> | null = null
  /** The gate has answered through this `ssh`. Before that, another program may hold the port. */
  let up = false
  let everUp = false
  /** Starts in a row that ended before the gate answered, and when the next is due. */
  let failed = 0
  let retryAt: number | null = null
  let answered = deps.now()
  let asked = deps.now()
  const off = onEnd(() => ssh?.child.kill(), deps)
  try {
    for (;;) {
      if (ssh !== null && ssh.exit !== null && retryAt === null) {
        failed = up ? 0 : failed + 1
        // The command still waits for the first answer, and a server locks out whoever fails to sign in too often.
        if (!everUp && failed >= FIRST_TRIES) break
        retryAt = deps.now() + (failed === 0 ? 0 : (AGAIN_MS[Math.min(failed, AGAIN_MS.length) - 1] as number))
        up = false
      }
      if (ssh === null || (retryAt !== null && deps.now() >= retryAt)) {
        retryAt = null
        ssh = startSsh(record.target, record.port, env, deps, true)
        const start = await deps.processStart(ssh.child.pid)
        if (start !== null) await writePrivate(sshFile(file), JSON.stringify({ pid: ssh.child.pid, start }))
      }
      await deps.sleep(KEEP_POLL_MS)
      record = await mine()
      if (record === null) return
      if (!up && ssh.exit === null) {
        up = (await deps.healthy(`http://127.0.0.1:${record.port}`)) && ssh.exit === null
        everUp ||= up
      }
      // The token goes only through an `ssh` that runs and that the gate has answered through.
      if (up && ssh.exit === null && deps.now() - asked >= ASK_MS) {
        asked = deps.now()
        const ended = await allEnded(record, client).catch(() => null)
        if (ended !== null) answered = deps.now()
        // A command may have added a session while the gate was asked.
        const now = await mine()
        if (ended === true && now?.sessions.join() === record.sessions.join()) break
      }
      if (deps.now() - answered >= SILENT_MS) break
    }
    await remove(file, record, deps)
  } finally {
    off()
    ssh?.child.kill()
  }
}
