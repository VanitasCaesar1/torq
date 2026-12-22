// `torq sim setup` and `torq sim doctor` (docs/designs/simulators.md, "Commands").
import { stringOption, type ParsedCommand } from '../args'
import type { Context } from '../context'
import { CliError } from '../errors'
import { doctorChecks, doctorLines, readFacts, type Check, type DoctorFacts } from '../sim/doctor'
import { installSdk, realInstallDeps, sdkDir, type InstallDeps } from '../sim/sdk/install'
import { SIM_IMAGES, type SimImage } from '../sim/sdk/pins'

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
