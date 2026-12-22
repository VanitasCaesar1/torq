// The hosts a checkout knows (`.torq/sim/hosts.json`, which holds their tokens) and what Torq does on one over SSH
// (docs/designs/sim-host.md, "Commands" and "The firewall"). `ssh` is the system's, with the user's own configuration.
import { lookup } from 'node:dns/promises'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { hostname, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { ensureGitignored } from '../../config'
import { CliError } from '../../errors'
import { childEnv } from '../../ship/env'
import { blockEntries, blockList, isBlockEntry } from './compose'

type Env = Record<string, string | undefined>

/** An SSH host has `ssh` and `dir`; an HTTPS host has `url`. */
export type SimHost = { token: string; tokenName: string | null } & (
  { ssh: string; dir: string; url?: undefined } | { url: string; ssh?: undefined; dir?: undefined }
)

/** A host's name goes into file names and before the `/` of a session's name. */
const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/
export const SESSION_ID = /^[A-Za-z0-9]{4,16}$/
export const TOKEN = /^torq_sim_[A-Za-z0-9_-]{43}$/

export function checkHostName(name: string): string {
  if (!HOST_NAME.test(name) || name === 'local')
    throw new CliError(`"${name}" is not a name for a host. Use letters, digits, - and _, at most 32, and not "local"`)
  return name
}

const hostsFile = (root: string): string => join(root, '.torq', 'sim', 'hosts.json')

/** Writes the whole file in one step, readable by its owner only. */
export async function writePrivate(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const next = `${file}.${process.pid}.tmp`
  try {
    await writeFile(next, text, { mode: 0o600 })
    await rename(next, file)
  } finally {
    await rm(next, { force: true })
  }
}

export async function readHosts(root: string): Promise<Map<string, SimHost>> {
  const text = await readFile(hostsFile(root), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (text === null) return new Map()
  try {
    const { hosts } = JSON.parse(text) as { hosts: Record<string, SimHost> }
    return new Map(
      Object.entries(hosts).filter(
        ([name, host]) =>
          HOST_NAME.test(name) &&
          typeof host.token === 'string' &&
          (typeof host.url === 'string' || (typeof host.ssh === 'string' && typeof host.dir === 'string')),
      ),
    )
  } catch {
    // The text is not repeated: it holds tokens.
    throw new CliError('.torq/sim/hosts.json is broken. Delete it and add your hosts again with `torq sim-host add`')
  }
}

async function writeHosts(root: string, hosts: Map<string, SimHost>): Promise<void> {
  await ensureGitignored(root)
  await writePrivate(hostsFile(root), `${JSON.stringify({ v: 1, hosts: Object.fromEntries(hosts) }, null, 2)}\n`)
}

export async function saveHost(root: string, name: string, host: SimHost): Promise<void> {
  await writeHosts(root, (await readHosts(root)).set(checkHostName(name), host))
}

export async function removeHost(root: string, name: string): Promise<void> {
  const hosts = await readHosts(root)
  hosts.delete(name)
  await writeHosts(root, hosts)
}

export async function findHost(root: string, name: string): Promise<SimHost> {
  const host = (await readHosts(root)).get(name)
  if (host === undefined) throw new CliError(`this checkout knows no host "${name}". \`torq sim-host add\` saves one`)
  return host
}

/** A session is `vps/7f3k`, or `7f3k` when the checkout knows one host. */
export async function findSession(root: string, asked: string): Promise<{ name: string; host: SimHost; id: string }> {
  const at = asked.indexOf('/')
  let name = asked.slice(0, at)
  if (at < 0) {
    const names = [...(await readHosts(root)).keys()]
    if (names.length !== 1)
      throw new CliError(
        names.length === 0
          ? 'this checkout knows no host. `torq sim-host add` saves one'
          : `say which host: ${names.map((one) => `${one}/${asked}`).join(' or ')}`,
      )
    name = names[0] as string
  }
  const id = asked.slice(at + 1)
  if (!SESSION_ID.test(id)) throw new CliError(`"${asked}" is not a session. \`torq sim list\` shows them`)
  return { name, host: await findHost(root, name), id }
}

// ---- Over SSH -----------------------------------------------------------------------------------------------------

export interface SshDeps {
  /** Runs `ssh` to its end. A passphrase is asked for on the terminal, which `ssh` opens itself. */
  run: (argv: string[], env: Env) => Promise<{ code: number; stdout: string; stderr: string }>
  /** The IPv4 addresses of a name, or the address itself. */
  lookup: (name: string) => Promise<string[]>
  who: () => { user: string; machine: string }
}

export const realSshDeps: SshDeps = {
  run: async (argv, env) => {
    const child = Bun.spawn(argv, { env: childEnv(env), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { code, stdout, stderr }
  },
  lookup: async (name) => (await lookup(name, { all: true, family: 4 })).map((found) => found.address),
  who: () => ({ user: userInfo().username, machine: hostname() }),
}

/** A target that starts with `-` would be read by `ssh` as an option. */
export function checkTarget(target: string): string {
  if (target.startsWith('-') || !/^[^\s\p{Cc}]+$/u.test(target))
    throw new CliError(`"${target}" is not an SSH target. Give user@host, or a name from your SSH configuration`)
  return target
}

/** One word for `sh`, whatever it holds. */
export const quote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`

/** `cd` to the host's folder. A leading `~/` is left out: `ssh` starts in the home folder, and quotes keep `~` as is. */
const inFolder = (dir: string, command: string): string => `cd -- ${quote(dir.replace(/^~\//, ''))} && ${command}`

const tail = (text: string): string => text.trim().split('\n').slice(-5).join('\n')

/** The line a person runs to revoke a token when this checkout no longer knows the host. */
export const revokeOverSsh = (host: { ssh: string; dir: string }, token: string): string =>
  `ssh ${host.ssh} ${quote(inFolder(host.dir, `docker compose exec -T gate torq-sim token --revoke ${quote(token)}`))}`

/**
 * `ssh` with one command. The user's config may hold a `RemoteCommand`, with which `ssh` takes no other command, a
 * terminal, which mixes its errors into the answer, forwards, whose ports another `ssh` may hold, or
 * `ForkAfterAuthentication`, which hides how the command ended. `IgnoreUnknown` as in tunnel.ts.
 */
export const remoteArgs = (target: string, command: string): string[] => [
  ...['ssh', '-T', '-o', 'IgnoreUnknown=*', '-o', 'ForkAfterAuthentication=no'],
  ...['-o', 'RemoteCommand=none', '-o', 'ClearAllForwardings=yes', '--', checkTarget(target), command],
]

async function remote(deps: SshDeps, env: Env, target: string, command: string) {
  return deps.run(remoteArgs(target, command), env)
}

/**
 * Runs `torq-sim token` in the gate and gives the JSON line it prints. That line can hold a token, so no error repeats
 * what was printed there.
 */
export async function gateToken(
  deps: SshDeps,
  env: Env,
  host: { ssh: string; dir: string },
  args: string[],
  /** What to add when the gate refuses. */
  refused = '',
): Promise<Record<string, unknown>> {
  const command = `docker compose exec -T gate torq-sim token ${args.map(quote).join(' ')}`
  const { code, stdout, stderr } = await remote(deps, env, host.ssh, inFolder(host.dir, command))
  let answer: Record<string, unknown> | null = null
  try {
    answer = JSON.parse(stdout.trim().split('\n').at(-1) as string) as Record<string, unknown>
  } catch {
    // What was printed is no answer of the gate's.
  }
  if (code === 0 && typeof answer === 'object' && answer !== null) return answer
  if (typeof answer?.error === 'string')
    throw new CliError(`the gate on ${host.ssh} refused: ${answer.error}${refused}`)
  const why = tail(stderr)
  throw new CliError(
    `the gate on ${host.ssh} did not answer${why === '' ? '' : `: ${why}`}\nCheck that \`docker compose up -d\` ran in the folder "${host.dir}" there. When it is another folder, \`torq sim-host add <name> <target> --dir <dir>\` saves it`,
  )
}

/** The IPv4 addresses `ssh` connects to for a target, by the user's own configuration. */
export async function sshAddresses(deps: SshDeps, env: Env, target: string): Promise<string[]> {
  const config = await deps.run(['ssh', '-G', '--', checkTarget(target)], env)
  const name = /^hostname (.+)$/m.exec(config.stdout)?.[1]?.trim()
  if (config.code !== 0 || name === undefined) return []
  return deps.lookup(name).catch(() => [])
}

/**
 * Adds addresses to `SIM_BLOCK` in the server's `.env` and starts what changed. Only that line comes to this machine;
 * the secrets beside it stay on the server. False when the addresses were there already.
 */
export async function blockAddresses(
  deps: SshDeps,
  env: Env,
  host: { ssh: string; dir: string },
  addresses: string[],
): Promise<boolean> {
  const failed = (stderr: string) => new CliError(`could not change .env on ${host.ssh}: ${tail(stderr)}`)
  const read = await remote(deps, env, host.ssh, inFolder(host.dir, "sed -n 's/^SIM_BLOCK=//p' .env"))
  if (read.code !== 0) throw failed(read.stderr)
  const bad = blockEntries(read.stdout).find((entry) => !isBlockEntry(entry))
  if (bad !== undefined)
    throw new CliError(
      `SIM_BLOCK in .env on ${host.ssh} holds "${bad}", which is no IP address or range, so it was not changed. Fix it in the folder "${host.dir}" there, then run \`docker compose up -d\``,
    )
  const held = blockList(read.stdout, [])
  const value = blockList(held, addresses)
  if (value === held) return false
  const write = [
    'umask 077',
    // `grep` answers 1 when it keeps no line, which is not a failure.
    "{ grep -v '^SIM_BLOCK=' .env || [ $? = 1 ]; } > .env.new",
    `printf 'SIM_BLOCK=%s\\n' ${quote(value)} >> .env.new`,
    'mv .env.new .env',
    'docker compose up -d',
  ].join(' && ')
  const wrote = await remote(deps, env, host.ssh, inFolder(host.dir, write))
  if (wrote.code !== 0) throw failed(wrote.stderr)
  return true
}

/** The `SIM_BLOCK` of the server, for `torq sim doctor --host`. */
export async function readBlock(deps: SshDeps, env: Env, host: { ssh: string; dir: string }): Promise<string | null> {
  const read = await remote(deps, env, host.ssh, inFolder(host.dir, "sed -n 's/^SIM_BLOCK=//p' .env"))
  return read.code === 0 ? read.stdout.trim() : null
}
