// `torq sim-host` (docs/designs/sim-host.md, "Commands"): writes a sim host's folder, saves hosts and their tokens in the
// checkout, and makes tokens over SSH. Also how every command reaches a host, and `torq sim files`.
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { intOption, stringOption, type ParsedCommand } from '../args'
import { ensureGitignored, findAppRoot } from '../config'
import type { Context } from '../context'
import { openLink } from './open-link'
import { cliVersion, parseServerUrl } from '../docker'
import { CliError } from '../errors'
import { realClock, type Clock } from '../sim/check'
import {
  downloadEvidence,
  evidenceFileName,
  HostClient,
  hostEvidence,
  isReport,
  sessionResult,
  sessionEvidence,
} from '../sim/host/client'
import { namesPublic, SIM_HOST_DIR, simCaddyfile, simCompose, simEnv } from '../sim/host/compose'
import {
  blockAddresses,
  checkHostName,
  checkTarget,
  findHost,
  findSession,
  gateToken,
  readHosts,
  realSshDeps,
  removeHost,
  revokeOverSsh,
  saveHost,
  sshAddresses,
  TOKEN,
  writePrivate,
  type SimHost,
  type SshDeps,
} from '../sim/host/hosts'
import { writeReports, writeSessionReport } from '../sim/report/write'
import { endTunnel, openTunnel, realTunnelDeps, type TunnelDeps } from '../sim/host/tunnel'

export interface HostDeps {
  tunnel: TunnelDeps
  ssh: SshDeps
  clock: Clock
  /** Opens a link that holds a secret in the default browser. */
  open: (link: string, root: string) => Promise<void>
  /** Calls `handler` at the first Ctrl+C instead of ending Torq, until the returned function is called. */
  onInterrupt: (handler: () => void) => () => void
}

export const realHostDeps: HostDeps = {
  tunnel: realTunnelDeps,
  ssh: realSshDeps,
  clock: realClock,
  open: openLink,
  onInterrupt: (handler) => {
    process.once('SIGINT', handler)
    return () => void process.off('SIGINT', handler)
  },
}

export interface Connection {
  client: HostClient
  /** Opens the tunnel of an SSH host again when it has ended. */
  ensure: () => Promise<void>
  close: () => void
}

/** A client of the host, through a tunnel of its own for an SSH host. The caller closes it. */
export async function connect(ctx: Context, host: SimHost, deps: HostDeps): Promise<Connection> {
  ctx.registerSecret?.(host.token)
  const tunnel = host.url === undefined ? await openTunnel(host.ssh, ctx.env, deps.tunnel) : null
  const client = new HostClient(tunnel?.url ?? (host.url as string), host.token, ctx.fetch)
  const close = () => tunnel?.close()
  try {
    await client.health()
  } catch (error) {
    close()
    throw error
  }
  return { client, ensure: async () => tunnel?.ensure(), close }
}

// ---- init ---------------------------------------------------------------------------------------------------------

function domainOption(value: string): string {
  const domain = value.toLowerCase()
  const bad = new CliError(`--domain takes a host name, for example sims.example.com, not "${value}"`)
  try {
    if (parseServerUrl(`https://${domain}`).domain !== domain) throw bad
  } catch {
    throw bad
  }
  return domain
}

/** An `https:` origin, which may have a port. */
function originOption(what: string, value: string): string {
  const url = URL.canParse(value) ? new URL(value) : null
  if (url === null || url.protocol !== 'https:')
    throw new CliError(`${what} must start with https://, for example https://sims.example.com`)
  if (url.username || url.password || url.search || url.hash)
    throw new CliError(`${what} must have no user name, query or #`)
  if (url.pathname !== '/') throw new CliError(`${what} must have no path`)
  return url.origin
}

async function init(ctx: Context, parsed: ParsedCommand, deps: HostDeps): Promise<void> {
  const asked = {
    domain: stringOption(parsed.values.domain),
    origin: stringOption(parsed.values.origin),
    out: stringOption(parsed.values.out),
  }
  if (asked.domain !== undefined && asked.origin !== undefined)
    throw new CliError('pass --domain to have Torq add Caddy, or --origin for a proxy the server has, not both')
  const domain = asked.domain === undefined ? undefined : domainOption(asked.domain)
  const origin = asked.origin === undefined ? undefined : originOption('--origin', asked.origin)
  const root = findAppRoot(ctx.cwd)
  const dir = asked.out === undefined ? join(root, SIM_HOST_DIR) : resolve(ctx.cwd, asked.out)

  // Apps on the sim must not reach the machine by its public address.
  const named = domain ?? (origin === undefined ? undefined : new URL(origin).hostname)
  const addresses = named === undefined ? [] : await deps.ssh.lookup(named).catch(() => [] as string[])
  const previous = await readFile(join(dir, '.env'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  const env = simEnv({ version: cliVersion(), previous, domain, addresses, origin })
  await ensureGitignored(root)
  await writePrivate(join(dir, '.env'), env.text)
  const withCaddy = env.domain !== ''
  await Bun.write(join(dir, 'compose.yaml'), simCompose(withCaddy))
  if (withCaddy) await Bun.write(join(dir, 'Caddyfile'), simCaddyfile())

  const shown = relative(ctx.cwd, dir) || '.'
  const files = ['compose.yaml', ...(withCaddy ? ['Caddyfile'] : []), '.env'].map((file) => `${shown}/${file}`)
  ctx.out(`Wrote ${files.join(', ')}. .env holds secrets, so keep it private.`)
  if (named !== undefined && addresses.length === 0)
    ctx.err(
      `${named} has no address yet. Once it has one, run this again, so SIM_BLOCK in .env keeps apps on the sim away from the server itself.`,
    )
  else if (named !== undefined && !namesPublic(addresses))
    ctx.err(
      `${named} has no public address. Add the server's public address to SIM_BLOCK in .env yourself, so apps on the sim can not reach the server itself.`,
    )
  ctx.out('')
  ctx.out(
    'Put the host on a Linux machine of its own, with KVM and Docker: not on the one that runs your Torq server, its database or anything else that matters.',
  )
  // `add` writes the server's address into the server's .env only, so a copy from here must not replace it.
  if (previous !== null) {
    const again = Object.entries(asked).flatMap(([flag, value]) => (value === undefined ? [] : [`--${flag}`, value]))
    ctx.out('If the folder is on the server already, first fetch its .env, which holds what was added there:')
    ctx.out(
      `  mkdir -p ${shown} && scp user@server:torq-sim/.env ${shown}/.env && ${['torq sim-host init', ...again].join(' ')}`,
    )
  }
  ctx.out('Next:')
  ctx.out(`  ssh user@server 'mkdir -p torq-sim' && scp ${files.join(' ')} user@server:torq-sim/`)
  ctx.out("  ssh -t user@server 'cd torq-sim && docker compose run --rm sdk'   # Google's licence, then the emulator")
  ctx.out("  ssh user@server 'cd torq-sim && docker compose up -d'")
  ctx.out('  torq sim-host add vps user@server')
  ctx.out('  torq sim doctor --host vps')
}

// ---- Hosts and tokens ----------------------------------------------------------------------------------------------

/** What a person gave for an HTTPS host's token. It is never printed. */
async function givenToken(ctx: Context): Promise<string> {
  const given =
    ctx.env.TORQ_SIM_TOKEN?.trim() ||
    (await ctx.readSecret('Token of the sim host: ', 'Set TORQ_SIM_TOKEN to the token instead'))
  const token = given.trim()
  ctx.registerSecret?.(token)
  if (!TOKEN.test(token))
    throw new CliError('that is not a sim host token: `torq sim-host token` prints one that starts with torq_sim_')
  return token
}

async function add(ctx: Context, parsed: ParsedCommand, deps: HostDeps): Promise<void> {
  const [name = '', target = ''] = parsed.positionals
  checkHostName(name)
  const root = findAppRoot(ctx.cwd)
  const dir = stringOption(parsed.values.dir)

  if (target.includes('://')) {
    if (dir !== undefined) throw new CliError('--dir goes with an SSH target')
    const host: SimHost = {
      url: originOption("the host's address", target),
      token: await givenToken(ctx),
      tokenName: null,
    }
    // Saved only when the host takes the token. The sessions are a route an agent's token may use too.
    const connection = await connect(ctx, host, deps)
    await connection.client.sessions().finally(connection.close)
    await saveHost(root, name, host)
    ctx.out(`Saved ${name}: ${host.url}. Check it with \`torq sim doctor --host ${name}\``)
    return
  }

  const ssh = { ssh: checkTarget(target), dir: dir ?? 'torq-sim' }
  const { user, machine } = deps.ssh.who()
  // The gate takes letters, digits and . _ @ + - in a name, and a machine may be called anything.
  const asked = `${user}@${machine}`.replace(/[^\p{L}\p{N}._@+-]/gu, '-').slice(0, 100)
  const answer = await gateToken(deps.ssh, ctx.env, ssh, ['--kind', 'person', '--name', asked])
  if (typeof answer.token !== 'string' || !TOKEN.test(answer.token))
    throw new CliError(`the gate on ${ssh.ssh} gave no token Torq can read`)
  ctx.registerSecret?.(answer.token)
  const tokenName = typeof answer.name === 'string' ? answer.name : null
  await saveHost(root, name, { ...ssh, token: answer.token, tokenName })
  ctx.out(`Saved ${name}: ${ssh.ssh}, folder ${ssh.dir}, with the token ${tokenName ?? ''}`)

  try {
    const addresses = await sshAddresses(deps.ssh, ctx.env, ssh.ssh)
    const found = namesPublic(addresses)
    const none = `No public address found for ${ssh.ssh}.`
    const byHand = `${none} Add the server's public address to SIM_BLOCK in its .env yourself`
    const added =
      addresses.length > 0 &&
      (await blockAddresses(deps.ssh, ctx.env, ssh, addresses).catch((error: unknown) => {
        if (!found) ctx.err(byHand)
        throw error
      }))
    const did = `Added ${addresses.join(', ')} to SIM_BLOCK on the server and started it again`
    if (!added) {
      if (!found) ctx.err(byHand)
    } else if (found)
      ctx.out(`${did}, so apps on the sim can not reach it. If it has another public address, add that too`)
    else {
      ctx.err(none)
      ctx.out(`${did}. Apps on the sim can still reach the server's public address until it is added there`)
    }
  } catch (error) {
    ctx.err(`The host is saved, but ${error instanceof Error ? error.message : String(error)}`)
  }
  ctx.out(`Check it with \`torq sim doctor --host ${name}\``)
}

const where = (host: SimHost): string => host.url ?? `${host.ssh}, folder ${host.dir}`

async function list(ctx: Context): Promise<void> {
  const hosts = await readHosts(findAppRoot(ctx.cwd))
  if (hosts.size === 0) ctx.out('This checkout knows no sim host. `torq sim-host add` saves one.')
  for (const [name, host] of hosts) ctx.out(`${name}  ${where(host)}`)
}

async function remove(ctx: Context, parsed: ParsedCommand, deps: HostDeps): Promise<void> {
  const [name = ''] = parsed.positionals
  const root = findAppRoot(ctx.cwd)
  const host = await findHost(root, name)
  await endTunnel(root, name, deps.tunnel)
  await removeHost(root, name)
  ctx.out(`Removed ${name} from this checkout`)
  // This checkout can no longer name the host, so what is printed here must work without it.
  const token = host.tokenName ?? '<token name>'
  const how =
    host.ssh === undefined
      ? `Do that through a host saved over SSH: \`torq sim-host token <ssh host> --revoke ${token}\` (\`--list\` shows the names)`
      : `To revoke it: ${revokeOverSsh(host, token)}`
  ctx.out(
    `Unless you revoked it, its token${host.tokenName === null ? '' : ` ${host.tokenName}`} still works on the host until it expires. ${how}`,
  )
}

/** `2027-01-05`, or `-` for a time the gate did not give. */
function day(value: unknown): string {
  const date = new Date(value as string | number)
  return value === null || value === undefined || Number.isNaN(date.getTime()) ? '-' : date.toISOString().slice(0, 10)
}

async function token(ctx: Context, parsed: ParsedCommand, deps: HostDeps): Promise<void> {
  const [name = ''] = parsed.positionals
  const agent = parsed.values.agent === true
  const listed = parsed.values.list === true
  const revoke = stringOption(parsed.values.revoke)
  const expires = intOption(parsed.values.expires, 'expires', 1, 3650)
  if ((listed || revoke !== undefined) && (agent || expires !== undefined || (listed && revoke !== undefined)))
    throw new CliError('--list and --revoke go alone; --agent and --expires are for a new token')
  const host = await findHost(findAppRoot(ctx.cwd), name)
  if (host.ssh === undefined)
    throw new CliError(
      `tokens are made on the host, over SSH. ${name} is saved with an https address: add it with its SSH target`,
    )

  if (listed) {
    const { tokens } = await gateToken(deps.ssh, ctx.env, host, ['--list'])
    for (const one of Array.isArray(tokens) ? (tokens as Record<string, unknown>[]) : [])
      ctx.out(
        `${one.name}  ${one.kind}  expires ${day(one.expiresAt)}, last used ${day(one.lastUsedAt)}${
          one.revokedAt ? `, revoked ${day(one.revokedAt)}` : ''
        }`,
      )
    return
  }
  if (revoke !== undefined) {
    const names = `. \`torq sim-host token ${name} --list\` shows the names`
    await gateToken(deps.ssh, ctx.env, host, ['--revoke', revoke], names)
    ctx.out(`Revoked ${revoke}. Its sessions have ended`)
    return
  }
  const kind = agent ? 'agent' : 'person'
  const days = expires === undefined ? [] : ['--expires', String(expires)]
  const answer = await gateToken(deps.ssh, ctx.env, host, ['--kind', kind, ...days])
  if (typeof answer.token !== 'string' || !TOKEN.test(answer.token))
    throw new CliError(`the gate on ${host.ssh} gave no token Torq can read`)
  ctx.registerSecret?.(answer.token)
  // The note goes to standard error, so standard output holds the token alone.
  ctx.err(`The ${kind} token ${answer.name}, which works until ${day(answer.expiresAt)}. It is shown once:`)
  const show = ctx.outSecret ?? ctx.out
  show(answer.token)
}

export async function runSimHost(ctx: Context, parsed: ParsedCommand, deps: HostDeps): Promise<void> {
  if (parsed.subcommand === 'init') return init(ctx, parsed, deps)
  if (parsed.subcommand === 'add') return add(ctx, parsed, deps)
  if (parsed.subcommand === 'remove') return remove(ctx, parsed, deps)
  if (parsed.subcommand === 'list') return list(ctx)
  if (parsed.subcommand === 'token') return token(ctx, parsed, deps)
  throw new CliError('expected a subcommand. Usage: torq sim-host <init|add|remove|list|token>')
}

// ---- torq sim files ------------------------------------------------------------------------------------------------

export async function simFiles(ctx: Context, parsed: ParsedCommand, deps: HostDeps): Promise<number> {
  const root = findAppRoot(ctx.cwd)
  const { name, host, id } = await findSession(root, parsed.positionals[0] ?? '')
  const asked = stringOption(parsed.values.out)
  const out = asked === undefined ? join(root, '.torq', 'sim', 'runs', `${name}-${id}`) : resolve(ctx.cwd, asked)
  const connection = await connect(ctx, host, deps)
  try {
    if (asked === undefined) await ensureGitignored(root)
    // Under the name this checkout knows the host by, which the other commands take.
    const session = { ...(await connection.client.session(id)), host: name }
    const result = session.result === null ? null : sessionResult(session)
    const place = (file: string) => (isReport(file) ? null : evidenceFileName(file))
    // A folder of a person's own keeps its files. Torq's own folder is written again.
    if (asked !== undefined) {
      const made = [
        ...(result === null ? [] : ['check/result.json', 'check/report.html', 'check/summary.md', 'check/crash.txt']),
        ...(session.state === 'ended' ? ['session/report.html'] : []),
      ]
      const there = [...(await connection.client.files(id)).map((file) => place(file.name)), ...made].find(
        (file) => file !== null && existsSync(join(out, file)),
      )
      if (there !== undefined)
        throw new CliError(`--out: ${join(out, there as string)} exists. Name an empty or a new folder`)
    }
    const written = await downloadEvidence(connection.client, id, out, place, ctx.err)
    if (written.length > 0)
      ctx.out(
        `Downloaded ${written.length} ${written.length === 1 ? 'file' : 'files'} to ${relative(ctx.cwd, out) || '.'}`,
      )
    if (result !== null && written.length > 0) {
      const check = join(out, 'check')
      await mkdir(check, { recursive: true })
      // In place of the host's file, which names the session by the host's own name. Its list of files stays.
      await writeFile(join(check, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
      const evidence = await hostEvidence(result, check, out, written)
      await writeReports(check, { result, ...evidence }, {})
      ctx.out(`  ${relative(ctx.cwd, check) || '.'}/report.html`)
    }
    const whole = written.length === 0 ? null : await sessionEvidence(session, result, out, written)
    if (whole !== null) {
      await writeSessionReport(out, whole)
      ctx.out(`  ${relative(ctx.cwd, join(out, 'session', 'report.html'))}`)
    }
    return 0
  } finally {
    connection.close()
  }
}
