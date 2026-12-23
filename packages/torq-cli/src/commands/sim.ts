// `torq sim` (docs/designs/simulators.md, "Commands"), only with TORQ_EXPERIMENTAL_SIM=1.
import { resolve } from 'node:path'
import { stringOption, type ParsedCommand } from '../args'
import type { BuildDeps } from '../bundle/build'
import type { RnBuildDeps } from '../bundle/rn/build'
import { detectFramework, findAppRoot, readTorqConfig } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { checkoutFrameworkId, makeSimBuild, SIM_ABIS, simBuildKey, type SimAbi, type SimBuildDeps } from '../sim/build'
import type { ShipBuildDeps } from './build'
import { simAgent } from './sim-agent'
import { runSimCheck, type SimCheckDeps } from './sim-check'
import { simFiles, type HostDeps } from './sim-host'
import { simList, simStop } from './sim-list'
import { simOpen, simShare } from './sim-open'
import { hostDoctor, simDoctor, simSetup } from './sim-setup'

export interface SimDeps {
  build: BuildDeps
  rnBuild: RnBuildDeps
  ship: ShipBuildDeps
  check: SimCheckDeps
  host: HostDeps
}

function abiOption(value: string | undefined): SimAbi {
  if (value === undefined) return 'x86_64'
  if ((SIM_ABIS as readonly string[]).includes(value)) return value as SimAbi
  throw new CliError(`--abi must be ${SIM_ABIS.join(' or ')}`)
}

const buildDeps = ({ build, rnBuild, ship }: SimDeps): SimBuildDeps => ({
  build,
  rnBuild,
  run: ship.run,
  tool: ship.tool,
})

const KEYSTORES = {
  'torq.json': "torq.json's sim.keystore",
  debug: "the project's debug keystore",
  new: 'a key made for this build',
} as const

/** `torq sim build [--abi x86_64|arm64-v8a] [--out <dir>] [--key-only]`. */
async function build(ctx: Context, parsed: ParsedCommand, deps: SimDeps): Promise<number> {
  const abi = abiOption(stringOption(parsed.values.abi))
  const out = stringOption(parsed.values.out)
  const root = findAppRoot(ctx.cwd)
  const config = await readTorqConfig(root)
  const checkout = { root, config, ...detectFramework(root) }
  const simDeps = buildDeps(deps)

  if (parsed.values['key-only'] === true) {
    ctx.out(simBuildKey(await checkoutFrameworkId(checkout, simDeps), abi))
    return 0
  }

  // Progress and Gradle's output go to standard error, so standard output says only where the build is.
  const options = { abi, ...(out === undefined ? {} : { out: resolve(ctx.cwd, out) }) }
  const made = await makeSimBuild(ctx, checkout, options, simDeps, ctx.err)
  const { info, dir } = made.build
  ctx.out(
    made.built
      ? `Built the sim build in ${dir}`
      : `A sim build for this native code already exists, so nothing was built: ${dir}`,
  )
  ctx.out(
    `  ${info.applicationId} ${info.versionName} (${info.versionCode}), ${info.abi}, framework id ${info.frameworkId.slice(0, 6)}…`,
  )
  if (made.keystore !== null) ctx.out(`  signed with ${KEYSTORES[made.keystore]}`)
  return 0
}

export async function runSim(ctx: Context, parsed: ParsedCommand, deps: SimDeps): Promise<number> {
  if (parsed.subcommand === 'build') return build(ctx, parsed, deps)
  if (parsed.subcommand === 'check') {
    const { check, host } = deps
    return runSimCheck(ctx, parsed, { build: buildDeps(deps), check, host })
  }
  if (parsed.subcommand === 'open') return simOpen(ctx, parsed, { build: buildDeps(deps), host: deps.host })
  if (parsed.subcommand === 'share') return simShare(ctx, parsed, deps.host)
  if (parsed.subcommand === 'setup') return simSetup(ctx, parsed)
  if (parsed.subcommand === 'doctor') {
    const host = stringOption(parsed.values.host)
    return host === undefined ? simDoctor(ctx) : hostDoctor(ctx, host, deps.host)
  }
  if (parsed.subcommand === 'list') return simList(ctx, undefined, deps.host)
  if (parsed.subcommand === 'stop') return simStop(ctx, parsed, undefined, deps.host)
  if (parsed.subcommand === 'files') return simFiles(ctx, parsed, deps.host)
  if (parsed.subcommand === 'agent') return simAgent(ctx, parsed, deps.host)
  throw new CliError(
    'expected a subcommand. Usage: torq sim <build|check|open|share|setup|doctor|list|stop|files|agent>',
  )
}
