// `torq sim open` and `torq sim share` (docs/designs/sim-host.md, "Commands"): the live page of a sim on a host, for the
// person who runs this with control, and for others to watch.
import { intOption, stringOption, type ParsedCommand } from '../args'
import { findAppRoot } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { headCommit } from '../git'
import type { SimBuildDeps } from '../sim/build'
import { HostError, type HostClient } from '../sim/host/client'
import { findHost, findSession, readHosts, type SimHost } from '../sim/host/hosts'
import type { Session } from '../sim/host/protocol'
import { keepTunnel } from '../sim/host/tunnel'
import { at, noResult, onRunner, readProject, runOnHost, simBuildFor, startOrder } from './sim-check'
import { connect, type HostDeps } from './sim-host'

interface Shown {
  root: string
  name: string
  host: SimHost
  client: HostClient
  id: string
  /** Print the link and open no browser. */
  print: boolean
}

/** Prints the link that gives control, and opens it. It works once, so a printed one is still good on a phone. */
async function show(ctx: Context, { root, name, host, client, id, print }: Shown, deps: HostDeps): Promise<void> {
  let link: string
  try {
    link = await client.link(id, { kind: 'p', for: null })
  } catch (error) {
    if (!(error instanceof HostError) || error.code !== 'not_allowed') throw error
    throw new CliError(
      `the token for ${name} is an agent's, and only a person gets a page with control. \`torq sim share ${name}/${id}\` makes a link to watch`,
    )
  }
  // The page needs a tunnel that stays, and that one has another port than this command's own.
  if (host.ssh !== undefined) {
    const kept = { root, host: name, target: host.ssh, session: id, env: ctx.env }
    link = link.replace(client.url, await keepTunnel(kept, deps.tunnel))
  }
  ctx.out(link)
  // An SSH host's link goes to this machine's end of the tunnel.
  const works = `works once, within 10 minutes${host.ssh === undefined ? '' : ', on this computer only'}`
  if (print) {
    ctx.err(`The link ${works}`)
    return
  }
  await deps.open(link, root).catch(() => ctx.err(`No browser could be opened. Open the link yourself. It ${works}`))
}

/** `torq sim open <session>`, or `--host <name>` for a new session without a check. */
export async function simOpen(
  ctx: Context,
  parsed: ParsedCommand,
  deps: { build: SimBuildDeps; host: HostDeps },
): Promise<number> {
  const asked = parsed.positionals[0]
  const hostName = stringOption(parsed.values.host)
  const buildDir = stringOption(parsed.values.build)
  const wait = intOption(parsed.values.wait, 'wait', 1, 24 * 60)
  const print = parsed.values.print === true
  if ((asked === undefined) === (hostName === undefined))
    throw new CliError('say which sim: torq sim open <host>/<session>, or --host <name> for a new one')
  if (hostName === undefined && (buildDir !== undefined || wait !== undefined))
    throw new CliError(`--${buildDir === undefined ? 'wait' : 'build'} goes with --host`)
  if (onRunner(ctx)) throw new CliError('torq sim open does not work in GitHub Actions')

  if (asked !== undefined) {
    const root = findAppRoot(ctx.cwd)
    const { name, host, id } = await findSession(root, asked)
    const connection = await connect(ctx, host, deps.host)
    try {
      await show(ctx, { root, name, host, client: connection.client, id, print }, deps.host)
      return 0
    } finally {
      connection.close()
    }
  }

  const name = hostName as string
  const checkout = await readProject(ctx, { noAssets: false })
  const { root } = checkout
  const host = await findHost(root, name)
  // Before the build, which takes minutes: a host that can't be reached stops here.
  const connection = await connect(ctx, host, deps.host)
  try {
    // Before the build and the start, which would end the agent's own open session. An older host does not say.
    if ((await connection.client.host()).tokenKind === 'agent')
      throw new CliError(
        `the token for ${name} is an agent's, and only a person gets a page with control. \`torq sim check --host ${name} --keep\` gives you a sim, and \`torq sim share\` a link to watch`,
      )
    const target = { abi: 'x86_64', sim: "a host's sim" } as const
    const made = await simBuildFor(ctx, checkout, buildDir, target, deps.build)
    const git = (await headCommit(root)) ?? { commit: null, dirty: false }
    const { order, files } = await startOrder(
      checkout,
      { also: [], video: true, keep: true },
      { ...made, git, update: null, broken: null },
      ctx.env,
    )
    const session: Session = await runOnHost(
      ctx,
      {
        ...{ name, connection, order, files, wait },
        began: ({ id }) => show(ctx, { root, name, host, client: connection.client, id, print }, deps.host),
      },
      deps.host,
    )
    const ref = `${name}/${session.id}`
    if (session.state === 'ended') throw new CliError(noResult(name, session))
    const until = session.endsAt === null ? '' : ` until ${at(session.endsAt)} at the latest`
    ctx.err(`${ref} is open${until}. \`torq sim stop ${ref}\` ends it`)
    return 0
  } finally {
    connection.close()
  }
}

/** `30m` or `2h`, in minutes. */
function minutesOf(value: string | undefined): number | null {
  if (value === undefined) return null
  const [, count, unit] = /^(\d{1,4})(m|h)$/.exec(value) ?? []
  const minutes = Number(count) * (unit === 'h' ? 60 : 1)
  if (!(minutes >= 1 && minutes <= 24 * 60)) throw new CliError('--for takes a time such as 30m or 2h, 24h at most')
  return minutes
}

/** `torq sim share <session>`: a link to watch, or with `--revoke` an end to all of them. */
export async function simShare(ctx: Context, parsed: ParsedCommand, deps: HostDeps): Promise<number> {
  const asked = stringOption(parsed.values.for)
  const minutes = minutesOf(asked)
  const revoke = parsed.values.revoke === true
  if (revoke && minutes !== null) throw new CliError('pass --for or --revoke, not both')
  const root = findAppRoot(ctx.cwd)
  const { name, host, id } = await findSession(root, parsed.positionals[0] ?? '')
  if (host.ssh !== undefined && !revoke) {
    const other = [...(await readHosts(root))].find(([, one]) => one.url !== undefined)?.[0]
    throw new CliError(
      other === undefined
        ? `${name} has no address that others can open. Set one with \`torq sim-host init --domain <name>\` or \`--origin <url>\`, make a token with \`torq sim-host token ${name}\`, and save the address under another name: \`torq sim-host add web https://…\``
        : `${name} is reached over SSH, so nobody else can open a link of it. If ${other} is the same server, share it as \`${other}/${id}\``,
    )
  }
  const connection = await connect(ctx, host, deps)
  try {
    if (revoke) {
      await connection.client.unlink(id)
      ctx.out(`Nobody can watch ${name}/${id} by link any more`)
      return 0
    }
    ctx.out(await connection.client.link(id, { kind: 'w', for: minutes }))
    const until =
      asked === undefined ? 'until the session ends' : `for ${asked}, or until the session ends if that is sooner`
    ctx.err(`Anyone with this link can watch the sim ${until}. \`--revoke\` ends it sooner`)
    return 0
  } finally {
    connection.close()
  }
}
