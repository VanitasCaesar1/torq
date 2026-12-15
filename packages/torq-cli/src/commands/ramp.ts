import {
  RAMP_LIMITS,
  formatDwell,
  parseDwell,
  parseSteps,
  rampCap,
  type PutRampRequest,
  type PutRampResponse,
  type Ramp,
  type RampWarning,
} from 'torq-protocol'
import { RampApi } from '../api'
import { intOption, stringOption, type ParsedCommand } from '../args'
import { readCredential, type TorqConfig } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { requireRampServer } from '../health'

/** What `--ramp` and its companions ask for, as the API takes it. A field left out is not sent. */
export interface RampOptions {
  steps: number[]
  dwellMinutes?: number
  minSample?: number
  replace: boolean
}

/** The ramp flags of `publish` and `rollout`. Null without `--ramp`; the companions then are usage errors. */
export function rampOptions(values: ParsedCommand['values']): RampOptions | null {
  const ramp = stringOption(values.ramp)
  if (ramp === undefined) {
    for (const flag of ['dwell', 'min-launches', 'replace-ramp']) {
      if (values[flag] !== undefined) throw new CliError(`--${flag} needs --ramp`)
    }
    return null
  }
  const steps = parseSteps(ramp)
  if (!steps.ok) throw new CliError(steps.message)
  const options: RampOptions = { steps: steps.steps, replace: values['replace-ramp'] === true }
  const dwell = stringOption(values.dwell)
  if (dwell !== undefined) {
    const parsed = parseDwell(dwell)
    if (!parsed.ok) throw new CliError(parsed.message)
    options.dwellMinutes = parsed.minutes
  }
  const minSample = intOption(values['min-launches'], 'min-launches', RAMP_LIMITS.minLaunches, RAMP_LIMITS.maxLaunches)
  if (minSample !== undefined) options.minSample = minSample
  return options
}

/** The body of `PUT .../ramp` for these options: only what the person typed. */
export function putBody(options: RampOptions): PutRampRequest {
  return {
    steps: options.steps,
    ...(options.dwellMinutes === undefined ? {} : { dwellMinutes: options.dwellMinutes }),
    ...(options.minSample === undefined ? {} : { minSample: options.minSample }),
    ...(options.replace ? { replace: true } : {}),
  }
}

/** The flags that set this ramp again, for the line printed when a publish could not set it. */
export function rampFlags(options: RampOptions): string {
  const parts = [`--ramp ${options.steps.join(',')}`]
  if (options.dwellMinutes !== undefined) parts.push(`--dwell ${formatDwell(options.dwellMinutes)}`)
  if (options.minSample !== undefined) parts.push(`--min-launches ${options.minSample}`)
  if (options.replace) parts.push('--replace-ramp')
  return parts.join(' ')
}

export const NEEDS_CONSOLE = 'Ramps need the console. Run `torq deploy` first.'

/**
 * Before a build or a request: the console's address from torq.json, and a server whose schema has ramps. Throws a
 * `CliError` otherwise, and has sent nothing but the health read.
 */
export async function requireRamps(ctx: Context, config: TorqConfig): Promise<string> {
  if (!config.console) throw new CliError(NEEDS_CONSOLE)
  if (!config.server) throw new CliError('torq.json has no server yet. Run `torq deploy` first')
  await requireRampServer(ctx, config.server)
  return config.console
}

/** The ramp routes with the person's own credential. */
export async function openRampApi(ctx: Context, root: string, url: string): Promise<RampApi> {
  return new RampApi(url, await readCredential(root, ctx), ctx.fetch)
}

const arrows = (steps: readonly number[], current: number | null): string =>
  steps.map((s, i) => (i === current ? `[${s}%]` : `${s}%`)).join(' → ')

/** `1% → 5% → 25% → 100%, at least 2h a step; the checks move it on while it is healthy`. */
export function rampLine(ramp: Ramp): string {
  return `ramp ${arrows(ramp.steps, null)}, at least ${formatDwell(ramp.dwellMinutes)} a step; the checks move it on while it is healthy`
}

/** The failure cap at the end of the dwell of each step still to come, before the last one (which ends the ramp). */
export function capsAtDwell(ramp: Ramp): number[] {
  const caps: number[] = []
  for (let i = ramp.step; i < ramp.steps.length - 1; i++) {
    caps.push(
      rampCap({
        referenceDevices: ramp.referenceDevices,
        fromPercent: i === ramp.step ? ramp.stepFrom : (ramp.steps[i - 1] as number),
        percent: ramp.steps[i] as number,
        threshold: ramp.threshold,
        elapsedMinutes: ramp.dwellMinutes,
      }),
    )
  }
  return caps
}

const launches = (n: number): string => `${n} ${n === 1 ? 'launch' : 'launches'}`

/** The lines under a ramp that was just set: the caps and the stall forecast. Each starts with two spaces. */
export function rampDetailLines(ramp: Ramp, warnings: readonly RampWarning[]): string[] {
  const lines: string[] = []
  const caps = capsAtDwell(ramp)
  if (caps.length > 0) {
    const from =
      ramp.referenceDevices > 0
        ? `from about ${ramp.referenceDevices.toLocaleString('en-US')} active devices on this build`
        : 'no active devices counted on this build yet'
    lines.push(`  failure caps at the end of each dwell: ${caps.join(', ')} (${from})`)
  }
  for (const w of warnings) {
    if (w.addsNoDevices) {
      lines.push(`  warning: step ${w.percent}% adds no devices: the release is already at ${w.percent}% or above`)
    } else if (w.expectedLaunches < w.minSample) {
      const expected = Math.round(w.expectedLaunches)
      lines.push(
        `  warning: step ${w.percent}% may wait: about ${launches(expected)} expected within ${formatDwell(w.withinMinutes)}, it needs ${w.minSample}`,
      )
    }
  }
  const late = warnings.filter((w) => w.capTooLate).map((w) => `${w.percent}%`)
  if (late.length === 1) {
    lines.push(
      `  warning: step ${late[0]} expects fewer than 5 launches within its dwell, so the failure cap can't act before it may move on`,
    )
  } else if (late.length > 1) {
    const names = `${late.slice(0, -1).join(', ')} and ${late[late.length - 1]}`
    lines.push(
      `  warning: steps ${names} expect fewer than 5 launches within their dwell, so the failure cap can't act before they may move on`,
    )
  }
  return lines
}

/** What the response of a start or an edit prints under its first line. */
export function putLines(response: PutRampResponse): string[] {
  const lines = [`  ${rampLine(response.ramp)}`, ...rampDetailLines(response.ramp, response.warnings)]
  const { replaced } = response
  if (replaced !== null) {
    lines.splice(1, 0, `  ended the ramp of ${replaced.label === null ? replaced.releaseId : `v${replaced.label}`}`)
  }
  return lines
}
