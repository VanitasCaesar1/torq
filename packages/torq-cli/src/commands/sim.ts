// `torq sim` (docs/designs/simulators.md, "Commands"). Only `build` so far, and only with TORQ_EXPERIMENTAL_SIM=1.
import { resolve } from 'node:path'
import { stringOption, type ParsedCommand } from '../args'
import type { BuildDeps } from '../bundle/build'
import type { RnBuildDeps } from '../bundle/rn/build'
import { detectFramework, findAppRoot, readTorqConfig } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { checkoutFrameworkId, makeSimBuild, SIM_ABIS, simBuildKey, type SimAbi } from '../sim/build'
import type { ShipBuildDeps } from './build'

export interface SimDeps {
  build: BuildDeps
  rnBuild: RnBuildDeps
  ship: ShipBuildDeps
}

function abiOption(value: string | undefined): SimAbi {
  if (value === undefined) return 'x86_64'
  if ((SIM_ABIS as readonly string[]).includes(value)) return value as SimAbi
  throw new CliError(`--abi must be ${SIM_ABIS.join(' or ')}`)
}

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
  const simDeps = { build: deps.build, rnBuild: deps.rnBuild, run: deps.ship.run, tool: deps.ship.tool }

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
  throw new CliError('expected a subcommand. Usage: torq sim <build>')
}
