// `torq sim setup` and `torq sim doctor` (docs/designs/simulators.md, "Commands").
import { stringOption, type ParsedCommand } from '../args'
import { findAppRoot } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { doctorChecks, doctorLines, readFacts, type Check, type DoctorFacts } from '../sim/doctor'
import { installSdk, realInstallDeps, sdkDir, type InstallDeps } from '../sim/sdk/install'
import { SIM_IMAGES, type SimImage } from '../sim/sdk/pins'
import { blockEntries, namesPublic } from '../sim/host/compose'
import { findHost, readBlock } from '../sim/host/hosts'
import type { HostInfo } from '../sim/host/protocol'
import { connect, type HostDeps } from './sim-host'

export interface SimSetupDeps {
  facts: (env: Record<string, string | undefined>) => Promise<DoctorFacts>
  install: InstallDeps
}

const realDeps: SimSetupDeps = { facts: (env) => readFacts(env), install: realInstallDeps }

function imageOption(value: string | undefined): SimImage {
  if (value === undefined) return 'google_apis'
  if ((SIM_IMAGES as readonly string[]).includes(value)) return value as SimImage
  throw new CliError(`--image must be ${SIM_IMAGES.join(' or ')}`)
}

/** `torq sim doctor`: 0 when a sim can run here, 1 when not. */
export async function simDoctor(ctx: Context, deps: SimSetupDeps = realDeps): Promise<number> {
  const checks = doctorChecks(await deps.facts(ctx.env), { pins: deps.install.pins })
  for (const line of doctorLines(checks)) ctx.out(line)
  const ok = checks.every((check) => check.ok)
  ctx.out(ok ? 'A sim can run on this machine.' : 'A sim can not run on this machine yet.')
  return ok ? 0 : 1
}

/** What the host needs ("A session"): 4 CPUs, 10 GB of memory, and 2 GB of free disk before it takes a session. */
const HOST_CPUS = 4
const HOST_MEMORY = 10e9
const HOST_DISK = 2 * 1024 ** 3

const gb = (bytes: number): string => `${(bytes / 1e9).toFixed(1)} GB`

function hostChecks(host: HostInfo): Check[] {
  const check = (ok: boolean, text: string, fix: string): Check => ({ ok, about: 'machine', text, fix })
  const fixes = {
    no_sdk: 'on the server, in the folder of the host: docker compose run --rm sdk',
    no_answer: 'on the server, look at why: docker compose logs sim-1',
    broken: 'it ended four times while it started. On the server: docker compose logs sim-1',
  }
  return [
    ...host.slots.map(({ name, state, reason, android }) =>
      check(
        state !== 'off',
        `${name} is ${state}${reason === null ? '' : ` (${reason})`}${android === null ? '' : `, Android ${android}`}`,
        fixes[reason ?? 'no_answer'],
      ),
    ),
    check(
      host.cpus >= HOST_CPUS,
      `${host.cpus} CPUs`,
      `the host needs ${HOST_CPUS}. Docker refuses to start the sim with fewer`,
    ),
    check(host.memoryBytes >= HOST_MEMORY, `${gb(host.memoryBytes)} of memory`, 'the host needs 10 GB'),
    check(
      host.diskFreeBytes >= HOST_DISK,
      `${gb(host.diskFreeBytes)} of disk free`,
      'under 2 GB no session starts. Free some, or lower SIM_KEEP_GB',
    ),
  ]
}

/** `torq sim doctor --host <name>`: 0 when the host can run a sim, 1 when not. */
export async function hostDoctor(ctx: Context, name: string, deps: HostDeps): Promise<number> {
  const host = await findHost(findAppRoot(ctx.cwd), name)
  const connection = await connect(ctx, host, deps)
  const info = await connection.client.host().finally(connection.close)
  const checks = hostChecks(info)
  ctx.out(`${name}: torq ${info.version}, emulator ${info.emulator}, ${info.origin ?? 'reached over SSH only'}`)
  for (const line of doctorLines(checks)) ctx.out(line)
  // What a slot that does not work said last.
  for (const slot of info.slots)
    if (slot.state === 'off') for (const line of slot.lines) ctx.out(`    ${slot.name}: ${line}`)
  const block = host.ssh === undefined ? null : await readBlock(deps.ssh, ctx.env, host)
  if (block !== null && !namesPublic(blockEntries(block)))
    ctx.out(
      "Warning: SIM_BLOCK holds no public address, so apps on the sim may reach the server itself. Add the server's public address to its .env and run `docker compose up -d`",
    )
  const ok = checks.every((one) => one.ok)
  ctx.out(ok ? 'A sim can run on this host.' : 'A sim can not run on this host yet.')
  return ok ? 0 : 1
}

/** `torq sim setup [--image google_apis|plain] [--accept-android-licenses]`. */
export async function simSetup(ctx: Context, parsed: ParsedCommand, deps: SimSetupDeps = realDeps): Promise<number> {
  const image = imageOption(stringOption(parsed.values.image))
  const accept = parsed.values['accept-android-licenses'] === true
  const pins = deps.install.pins
  const failures = async (skip: Check['about']) =>
    doctorChecks(await deps.facts(ctx.env), { image, pins }).filter((check) => !check.ok && check.about !== skip)

  // Nothing is downloaded to a machine that can't run it.
  const before = await failures('install')
  if (before.length > 0) {
    for (const line of doctorLines(before)) ctx.err(line)
    throw new CliError('a sim can not run on this machine, so nothing was downloaded')
  }
  const installed = await installSdk(ctx, { image, accept }, deps.install)
  ctx.out(
    installed.length === 0
      ? `Already installed in ${sdkDir(ctx.env)}: nothing to download`
      : `Installed ${installed.join(', ')} in ${sdkDir(ctx.env)}`,
  )
  // Only the installed emulator can tell all the libraries it lacks. The machine itself was looked at above.
  const after = await failures('machine')
  for (const line of doctorLines(after)) ctx.out(line)
  return after.length === 0 ? 0 : 1
}
