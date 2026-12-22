// `torq sim list` and `torq sim stop`, for the emulators on this machine and the sessions on the hosts this checkout
// knows (docs/designs/simulators.md, "Commands").
import type { ParsedCommand } from '../args'
import { findAppRoot } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { listEmulators, realEmulatorDeps, stopEmulator, type EmulatorDeps } from '../sim/emulator'
import { HostError } from '../sim/host/client'
import { findSession, readHosts, SESSION_ID, type SimHost } from '../sim/host/hosts'
import { dropSession, listTunnels } from '../sim/host/tunnel'
import { connect, realHostDeps, type HostDeps } from './sim-host'

const ago = (ms: number): string => {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return 'less than a minute ago'
  if (minutes < 60) return `${minutes} min ago`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min ago`
}

/** The app's folder and its hosts. A command outside an app has none. */
async function hostsHere(ctx: Context): Promise<{ root: string; hosts: Map<string, SimHost> } | null> {
  let root: string
  try {
    root = findAppRoot(ctx.cwd)
  } catch {
    return null
  }
  return { root, hosts: await readHosts(root) }
}

async function listHost(ctx: Context, name: string, host: SimHost, deps: HostDeps): Promise<void> {
  try {
    const connection = await connect(ctx, host, deps)
    const sessions = await connection.client.sessions().finally(connection.close)
    const open = sessions.filter((session) => session.state !== 'ended')
    if (open.length === 0) ctx.out(`${name}  no open session`)
    for (const { id, state, app, startedBy, createdAt } of open)
      ctx.out(
        `${name}/${id}  ${state}, ${app.name}, started ${ago(deps.clock.now() - Date.parse(createdAt))} by ${startedBy}`,
      )
  } catch (error) {
    // One host that is down hides none of the others.
    ctx.out(`${name}  ${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function simList(
  ctx: Context,
  deps: EmulatorDeps = realEmulatorDeps,
  hostDeps: HostDeps = realHostDeps,
): Promise<number> {
  const all = await listEmulators(ctx.env, deps)
  if (all.length === 0) ctx.out('No emulator of Torq runs on this machine.')
  for (const { id, startedAt, keep, elsewhere } of all) {
    const state = keep ? 'kept by a check that ended' : 'a check is using it'
    const unseen = `${elsewhere}. Whether it still runs can't be seen from here`
    ctx.out(`${id}  started ${ago(deps.now() - startedAt)}${elsewhere === null ? `, ${state}` : ` ${unseen}`}`)
  }
  const here = await hostsHere(ctx)
  if (here === null) return 0
  for (const [name, host] of here.hosts) await listHost(ctx, name, host, hostDeps)
  for (const { host, port, sessions } of await listTunnels(here.root, hostDeps.tunnel))
    ctx.out(`Tunnel to ${host} on 127.0.0.1:${port}, kept for ${sessions.join(', ')}`)
  return 0
}

async function stopSession(
  ctx: Context,
  asked: string,
  options: { evidence: boolean; force: boolean },
  deps: HostDeps,
): Promise<number> {
  const root = findAppRoot(ctx.cwd)
  const { name, host, id } = await findSession(root, asked)
  const connection = await connect(ctx, host, deps)
  await connection.client
    .end(id, options)
    .catch((error: unknown) => {
      if (!(error instanceof HostError) || error.code !== 'person_in_control') throw error
      throw new CliError(`a person is driving ${name}/${id}. \`torq sim stop ${name}/${id} --force\` ends it anyway`)
    })
    .finally(connection.close)
  await dropSession(root, name, id, deps.tunnel)
  ctx.out(`Stopped ${name}/${id}${options.evidence ? ' and deleted its evidence' : ''}`)
  return 0
}

export async function simStop(
  ctx: Context,
  parsed: ParsedCommand,
  deps: EmulatorDeps = realEmulatorDeps,
  hostDeps: HostDeps = realHostDeps,
): Promise<number> {
  const [asked] = parsed.positionals
  if (asked === undefined) throw new CliError('say which one: torq sim stop <serial|local|session>')
  const evidence = parsed.values.delete === true
  const force = parsed.values.force === true
  const local = asked === 'local' || asked.startsWith('emulator-')
  // `vps/7f3k` or `7f3k`. Anything else is an emulator's name.
  const [first = '', second] = asked.split('/', 2)
  const session = !local && asked.split('/').length <= 2 && SESSION_ID.test(second ?? first)
  // With no host known, a session's id gets the answer `torq sim files` gives.
  if (session) return stopSession(ctx, asked, { evidence, force }, hostDeps)
  if (evidence || force) throw new CliError(`--${evidence ? 'delete' : 'force'} is for a session on a host`)
  if (asked !== 'local') {
    if (!(await stopEmulator(ctx.env, asked, deps)))
      throw new CliError(`Torq runs no emulator "${asked}" on this machine. \`torq sim list\` shows them`)
    ctx.out(`Stopped ${asked}`)
    return 0
  }
  // One that a check is using is left alone: its own command stops it.
  const kept = (await listEmulators(ctx.env, deps)).filter((one) => one.keep)
  for (const { id, elsewhere } of kept) {
    if (elsewhere !== null) {
      ctx.out(`Left ${id} alone: it was started ${elsewhere}, and only a \`torq sim stop\` there can stop it`)
      continue
    }
    await stopEmulator(ctx.env, id, deps)
    ctx.out(`Stopped ${id}`)
  }
  if (kept.length === 0) ctx.out('No kept emulator runs on this machine.')
  return 0
}
