// `torq sim agent` (docs/designs/sim-host.md, "Agents"): a token for one session's agent-device routes, and what to run
// with it. The token is printed once, and only here.
import type { ParsedCommand } from '../args'
import { findAppRoot } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { findSession } from '../sim/host/hosts'
import { keepTunnel } from '../sim/host/tunnel'
import { connect, type HostDeps } from './sim-host'

const clock = (moment: string): string => {
  const date = new Date(moment)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** `torq sim agent <session> [--json]`. */
export async function simAgent(ctx: Context, parsed: ParsedCommand, deps: HostDeps): Promise<number> {
  const asked = parsed.positionals[0]
  if (asked === undefined) throw new CliError('which session? `torq sim list` shows them')
  const root = findAppRoot(ctx.cwd)
  const { name, host, id } = await findSession(root, asked)
  const connection = await connect(ctx, host, deps)
  let access, endsAt
  try {
    access = await connection.client.agent(id)
    endsAt = (await connection.client.session(id)).endsAt
  } finally {
    connection.close()
  }
  ctx.registerSecret?.(access.token)
  // An SSH host is reached through a tunnel that stays until the session has ended.
  const url =
    host.url ?? (await keepTunnel({ root, host: name, target: host.ssh, session: id, env: ctx.env }, deps.tunnel))
  // The host's own idea of its address is not used: this machine reaches it its own way.
  const baseUrl = `${url}/v1/sessions/${id}/agent-device`
  const { token, session, applicationId, version } = access
  const environment = { AGENT_DEVICE_DAEMON_AUTH_TOKEN: token, AGENT_DEVICE_SESSION: session }
  const tool = `npx agent-device@${version}`
  // The agent's own commands may move the end, unless it is the latest one already. These words hold for both.
  const until =
    endsAt === null
      ? ''
      : ` As things stand it ends at ${clock(endsAt)}. Using it moves that later, up to the host's limit for one session.`
  const lines = [
    `The agent can use sim ${name}/${id}.${until}`,
    '',
    ...Object.entries(environment).map(([key, value]) => `  export ${key}=${value}`),
    `  ${tool} connect proxy --daemon-base-url ${baseUrl}`,
    `  ${tool} open ${applicationId} --platform android`,
    `  ${tool} snapshot -i`,
    '',
    'When a command says person_in_control, a person is driving. Reading still works. Wait 30 seconds and try again; then',
    'open the app again and take a new snapshot before you go on.',
  ]
  const fields = {
    ...{ host: name, id, endsAt, token, baseUrl, session, applicationId, version },
    mcp: {
      command: 'npx',
      args: [`agent-device@${version}`, 'mcp'],
      env: { ...environment, AGENT_DEVICE_DAEMON_BASE_URL: baseUrl },
    },
  }
  const show = ctx.outSecret ?? ctx.out
  show(parsed.values.json === true ? JSON.stringify(fields, null, 2) : lines.join('\n'))
  return 0
}
