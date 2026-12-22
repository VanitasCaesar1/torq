// `torq sim list` and `torq sim stop` for the emulators on this machine (docs/designs/simulators.md, "Commands").
import type { ParsedCommand } from '../args'
import type { Context } from '../context'
import { CliError } from '../errors'
import { listEmulators, realEmulatorDeps, stopEmulator, type EmulatorDeps } from '../sim/emulator'

const ago = (ms: number): string => {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return 'less than a minute ago'
  if (minutes < 60) return `${minutes} min ago`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min ago`
}

export async function simList(ctx: Context, deps: EmulatorDeps = realEmulatorDeps): Promise<number> {
  const all = await listEmulators(ctx.env, deps)
  if (all.length === 0) ctx.out('No emulator of Torq runs on this machine.')
  for (const { id, startedAt, keep } of all)
    ctx.out(
      `${id}  started ${ago(deps.now() - startedAt)}, ${keep ? 'kept by a check that ended' : 'a check is using it'}`,
    )
  return 0
}

export async function simStop(
  ctx: Context,
  parsed: ParsedCommand,
  deps: EmulatorDeps = realEmulatorDeps,
): Promise<number> {
  const [asked] = parsed.positionals
  if (asked === undefined) throw new CliError('say which one: torq sim stop <serial|local>')
  if (asked !== 'local') {
    if (!(await stopEmulator(ctx.env, asked, deps)))
      throw new CliError(`Torq runs no emulator "${asked}" on this machine. \`torq sim list\` shows them`)
    ctx.out(`Stopped ${asked}`)
    return 0
  }
  // One that a check is using is left alone: its own command stops it.
  const kept = (await listEmulators(ctx.env, deps)).filter((one) => one.keep)
  for (const { id } of kept) {
    await stopEmulator(ctx.env, id, deps)
    ctx.out(`Stopped ${id}`)
  }
  if (kept.length === 0) ctx.out('No kept emulator runs on this machine.')
  return 0
}
