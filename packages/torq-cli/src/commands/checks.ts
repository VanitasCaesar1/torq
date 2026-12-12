import type { ChecksDryRunResponse, PlannedItem, PlannedRamp } from 'torq-protocol'
import { ConsoleApi } from '../api'
import type { ParsedCommand } from '../args'
import { readCredential } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { consoleUrl } from './console'

/** Where an item is: the app and channel, or "deployment" for the one item about the servers themselves. */
function where(item: { appId: string; platform: string | null; channel: string | null }): string {
  if (item.appId === '*') return 'deployment'
  return item.platform && item.channel ? `${item.appId} ${item.platform}/${item.channel}` : item.appId
}

function itemLine(item: PlannedItem): string {
  return `  ${item.number === null ? 'new' : `#${item.number}`}  ${where(item)}  ${item.title}`
}

/** One planned ramp change: `  ios v14: would move to 25%`. A refresh only updates a held ramp's numbers and is not shown. */
function rampLine(ramp: PlannedRamp): string {
  const name = `${ramp.platform} ${ramp.label === null ? ramp.releaseId : `v${ramp.label}`}`
  const at = ramp.toPercent ?? ramp.fromPercent
  const reason = ramp.reason === null ? '' : ` (${ramp.reason})`
  switch (ramp.change) {
    case 'advance':
      return `  ${name}: would move to ${at}%`
    case 'done':
      return `  ${name}: would move to ${at}% and finish the ramp`
    case 'hold':
      return `  ${name}: would hold at ${ramp.fromPercent}%${reason}`
    case 'move':
      return `  ${name}: would move to the step at ${at}% after a raise by hand`
    case 'end':
      return `  ${name}: would end the ramp${ramp.endReason === null ? '' : ` (${ramp.endReason})`}`
    case 'wait':
    case 'refresh':
      return `  ${name}: waits${reason}`
  }
}

function section(ctx: Context, heading: string, lines: string[]): void {
  if (lines.length === 0) ctx.out(`${heading}: none`)
  else ctx.out([`${heading} (${lines.length}):`, ...lines].join('\n'))
}

/** The dry run as text: five lists, then what was left out or went wrong. */
export function printDryRun(ctx: Context, result: ChecksDryRunResponse): void {
  ctx.out('Dry run: nothing was changed.')
  ctx.out('')
  section(ctx, 'Would open', result.opened.map(itemLine))
  section(ctx, 'Would update', result.updated.map(itemLine))
  section(ctx, 'Would resolve', result.resolved.map(itemLine))
  section(
    ctx,
    'Would pause',
    result.paused.map(
      (p) =>
        `  ${p.appId} ${p.platform}/${p.channel}  release ${p.releaseId}${p.number === null ? '' : `  (alert #${p.number})`}`,
    ),
  )
  section(ctx, 'Would send', result.send.map(itemLine))
  // A server older than ramps answers without the list.
  const ramps = (result.ramps ?? []).filter((r) => r.change !== 'refresh')
  if (ramps.length > 0) {
    section(ctx, 'Would change ramps', ramps.map(rampLine))
  }
  if (result.skipped > 0) {
    ctx.out('')
    ctx.out(
      `${result.skipped} release${result.skipped === 1 ? ' is' : 's are'} not checked, or not checked for regressions.`,
    )
  }
  if (result.error !== null) {
    ctx.out('')
    ctx.out(`Note: ${result.error}`)
  }
}

/** `torq checks run --dry-run`: the next run's plan, from the console. A run by hand is always a dry run. */
export async function runChecks(ctx: Context, parsed: ParsedCommand): Promise<void> {
  if (parsed.subcommand !== 'run') throw new CliError('expected a subcommand. Usage: torq checks run --dry-run')
  if (parsed.values['dry-run'] !== true) {
    throw new CliError(
      'torq checks run only does a dry run: add --dry-run. The checks run by themselves every 15 minutes on the console Worker',
    )
  }
  const { root, url } = await consoleUrl(ctx)
  const result = await new ConsoleApi(url, await readCredential(root, ctx), ctx.fetch).checksDryRun()
  if (parsed.values.json === true) ctx.out(JSON.stringify(result, null, 2))
  else printDryRun(ctx, result)
}
