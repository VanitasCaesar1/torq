import {
  MIN_SAMPLE,
  experimentData,
  experimentView,
  wilson,
  type ArmCounts,
  type CompareResult,
  type EndExperimentResponse,
  type Experiment,
  type ExperimentRelease,
  type ExperimentView,
  type Platform,
  type Release,
} from 'torq-protocol'
import type { AdminApi } from '../api'
import { intOption, platformOption, stringOption, type ParsedCommand } from '../args'
import type { Context } from '../context'
import { CliError } from '../errors'
import { requireExperimentServer } from '../health'
import { openSession } from '../session'
import { formatTable } from '../table'
import { RELEASE_LIST_LIMIT } from '../releaseRef'

const DAY_MS = 86_400_000

/** `v21`, or the release id when the release has no label. */
const armName = (label: number | null, releaseId: string): string => (label === null ? releaseId : `v${label}`)

/** `v21`, `v21 and v22`, `v21, v22 and v23`. */
function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** What the arms are called in one experiment, by release id. */
function names(experiment: Experiment): Map<string, string> {
  return new Map(experiment.arms.map((arm) => [arm.releaseId, armName(arm.label, arm.releaseId)]))
}

/** The sentence for what an End did. A rollback that ended an experiment prints it too. */
export function endSentence(answer: EndExperimentResponse): string {
  const { experiment, stopped, next } = answer
  const nextName = next === 'embedded' ? 'the embedded bundle' : armName(next.label, next.id)
  if (experiment.outcome === 'winner' && next !== 'embedded') {
    const losers = experiment.arms.filter((arm) => arm.releaseId !== next.id).map((a) => armName(a.label, a.releaseId))
    const devices = losers.length === 1 ? `${losers[0]}'s devices` : `the devices of ${joinNames(losers)}`
    return `${nextName} takes over ${devices} and stays at ${experiment.percent}%. Raise it with torq rollout ${nextName} --percent <n>.`
  }
  const stops =
    stopped.length === 0 ? 'Ends' : `Stops ${joinNames(stopped.map((s) => armName(s.label, s.id)))} and ends`
  return `${stops} experiment ${experiment.name}. Their devices go back to ${nextName}.`
}

function percentOf(counts: ArmCounts): { rate: string; interval: string } {
  const band = wilson(counts.f, counts.n)
  if (band === null) return { rate: '—', interval: '' }
  return {
    rate: `${((counts.f / counts.n) * 100).toFixed(1)}%`,
    interval: ` (${(band.lower * 100).toFixed(1)}–${(band.upper * 100).toFixed(1)}%)`,
  }
}

/** The verdict of `a` against `b`, as a line. */
function verdictLine(a: string, b: string, result: CompareResult, counts: { a: ArmCounts; b: ArmCounts }): string {
  const size = result.tiny ? 'less than 0.1 points' : `${(result.points ?? 0).toFixed(1)} points`
  switch (result.verdict) {
    case 'higher':
      return `${a} fails more often than ${b}: ${size} higher.`
    case 'lower':
      return `${a} fails less often than ${b}: ${size} lower.`
    case 'same':
      return `No clear difference between ${a} and ${b}.`
    case 'too_few_a':
      return `Too few launches on ${a} to compare (${counts.a.n} of ${MIN_SAMPLE}).`
    case 'too_few_b':
      return `Too few launches on ${b} to compare (${counts.b.n} of ${MIN_SAMPLE}).`
  }
}

/** The text of an experiment's status: the arms, who runs what outside, the split check and the verdicts. */
export function formatStatus(view: ExperimentView): string[] {
  const { experiment } = view
  const label = names(experiment)
  const lines = [
    `Experiment ${experiment.name} on ${experiment.platform}/${experiment.channel}: ${experiment.state}, ${experiment.percent}%`,
  ]
  if (experiment.state === 'ended') {
    const winner = experiment.winnerReleaseId === null ? undefined : label.get(experiment.winnerReleaseId)
    const day = experiment.endedAt?.slice(0, 10) ?? ''
    lines.push(
      `Ended ${day}: ${experiment.outcome === 'winner' ? `winner ${winner ?? experiment.winnerReleaseId}` : 'no winner'}.`,
    )
  }
  lines.push(`Numbers from ${view.since} to ${view.until} (UTC).`, '')
  const rows = experiment.arms.map((arm, i) => {
    const counts = (view.arms[i] as (typeof view.arms)[number]).counts
    const { rate, interval } = percentOf(counts)
    const active = counts.activeDeviceDays
    const errors = active === 0 ? '—' : ((counts.jsErrors * 1000) / active).toFixed(1)
    const state = !arm.enabled ? 'stopped' : arm.paused ? 'paused' : 'live'
    return [
      armName(arm.label, arm.releaseId),
      `${arm.weight}%`,
      state,
      String(counts.n),
      `${rate}${interval}`,
      errors,
      String(counts.notMarked),
    ]
  })
  lines.push(
    formatTable(
      ['arm', 'split', 'state', 'launches', 'failure rate', 'js errors per 1,000 active device-days', 'not_marked'],
      rows,
    ),
    '',
  )
  const outside =
    view.outside.releaseId === 'embedded' ? 'the embedded bundle' : armName(view.outside.label, view.outside.releaseId)
  if (experiment.state === 'running') lines.push(`Devices outside the experiment run ${outside}.`)

  const { split } = view
  if (!split.ran) {
    const reason = split.reason
    if (reason.kind === 'arm_paused') lines.push(`Split check not run: ${reason.label} is paused.`)
    else if (reason.kind === 'arm_stopped') lines.push(`Split check not run: ${reason.label} is stopped.`)
    else if (reason.kind === 'too_few') lines.push('Split check not run: too few downloads yet.')
  } else if (split.even) {
    lines.push('Split check: downloads match the weights.')
  } else {
    // The arm furthest from its weight.
    let worst = 0
    experiment.arms.forEach((arm, i) => {
      const far = Math.abs((split.shares[i] ?? 0) * 100 - arm.weight)
      const worstArm = experiment.arms[worst]
      if (far > Math.abs((split.shares[worst] ?? 0) * 100 - (worstArm?.weight ?? 0))) worst = i
    })
    const arm = experiment.arms[worst] as Experiment['arms'][number]
    lines.push(
      `The split looks uneven: ${armName(arm.label, arm.releaseId)} has ${Math.round((split.shares[worst] ?? 0) * 100)}% of downloads for a ${arm.weight}% weight. A store build first seen during the experiment can cause this.`,
    )
  }
  // An uneven split means the arms did not get alike devices, so no verdict is stated.
  if (!split.ran || split.even) {
    for (const verdict of view.verdicts) {
      const a = view.arms.find((arm) => arm.releaseId === verdict.a)?.counts
      const b = view.arms.find((arm) => arm.releaseId === verdict.b)?.counts
      if (a && b) {
        lines.push(
          verdictLine(label.get(verdict.a) ?? verdict.a, label.get(verdict.b) ?? verdict.b, verdict.result, { a, b }),
        )
      }
    }
  }
  return lines
}

/** Whole UTC days from `since` to `today`, counting both, at most 90. */
function windowDays(since: string, today: string): number {
  const days = Math.floor((Date.parse(today) - Date.parse(since)) / DAY_MS) + 1
  return Math.min(90, Math.max(1, days))
}

/** The `Positioned` shape `experimentData` reads, from the admin's rows. */
function positioned(release: Release): ExperimentRelease {
  return {
    id: release.id,
    label: typeof release.label === 'number' ? release.label : null,
    seq: release.seq,
    app_id: release.appId,
    platform: release.platform,
    channel: release.channel,
    framework_id: release.frameworkId,
    enabled: release.enabled ? 1 : 0,
    experiment_id: release.experimentId ?? null,
  }
}

const NAME_OR_ID = (ref: string, where: string): CliError => new CliError(`no experiment ${ref} on ${where}`)

/**
 * An experiment by name or id. A name is looked up on the channel (newest first, and a running one before an ended one
 * of the same name); anything that finds no name is tried as an id.
 */
async function findExperiment(
  api: AdminApi,
  target: { appId: string; platform: Platform; channel: string },
  ref: string,
): Promise<Experiment> {
  const named = await api.listExperiments({ ...target, name: ref })
  const found = named.find((e) => e.state === 'running') ?? named[0]
  if (found) return found
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(ref)) {
    const byId = await api.getExperiment(ref).catch(() => null)
    if (byId && byId.platform === target.platform && byId.channel === target.channel && byId.appId === target.appId) {
      return byId
    }
  }
  throw NAME_OR_ID(ref, `${target.platform}/${target.channel}`)
}

function platformRequired(parsed: ParsedCommand): Platform {
  const platform = platformOption(parsed.values.platform, 'all')
  if (platform === 'all') throw new CliError('--platform ios or --platform android is required')
  return platform
}

/** `50,50` as numbers. */
function splitOption(value: string | undefined): number[] | undefined {
  if (value === undefined) return undefined
  const parts = value.split(',').map((part) => part.trim())
  const numbers = parts.map((part) => (/^[0-9]+$/.test(part) ? Number(part) : NaN))
  if (numbers.some((n) => !Number.isInteger(n))) {
    throw new CliError('--split must be whole numbers separated by commas, such as 50,50')
  }
  return numbers
}

const outcomeText = (e: Experiment): string => {
  if (e.outcome === 'none') return 'no winner'
  const winner = e.arms.find((arm) => arm.releaseId === e.winnerReleaseId)
  return e.outcome === 'winner' ? `winner ${winner ? armName(winner.label, winner.releaseId) : '?'}` : ''
}

/** Runs `torq experiment <subcommand>`. */
export async function runExperiment(ctx: Context, parsed: ParsedCommand, now: Date = new Date()): Promise<void> {
  const sub = parsed.subcommand as string
  const ref = parsed.positionals[0] as string | undefined

  // Arguments first, so a usage error never waits on the network.
  const platform = sub === 'list' ? platformOption(parsed.values.platform, 'all') : platformRequired(parsed)
  let startArms: string[] = []
  let startSplit: number[] | undefined
  let percent: number | undefined
  let end: { winner: string } | { none: true } | undefined
  if (sub === 'start') {
    const arms = stringOption(parsed.values.arms)
    startArms = (arms ?? '').split(',').map((a) => a.trim())
    if (arms === undefined || startArms.length < 2 || startArms.length > 3 || startArms.some((a) => a === '')) {
      throw new CliError('--arms needs two or three releases separated by commas, such as --arms v21,v22')
    }
    startSplit = splitOption(stringOption(parsed.values.split))
    if (startSplit !== undefined && startSplit.length !== startArms.length) {
      throw new CliError(`--split needs one number for each of the ${startArms.length} arms`)
    }
    percent = intOption(parsed.values.percent, 'percent', 1, 100)
  } else if (sub === 'raise') {
    percent = intOption(parsed.values.percent, 'percent', 1, 100)
    if (percent === undefined) throw new CliError('--percent <1-100> is required')
  } else if (sub === 'end') {
    const winner = stringOption(parsed.values.winner)
    const none = parsed.values.none === true
    if ((winner === undefined) === !none) throw new CliError('give exactly one of --winner <vN|id> or --none')
    if (winner === '') throw new CliError('--winner needs a release label such as v22, or a release id')
    end = winner === undefined ? { none: true } : { winner }
  }

  const { config, api } = await openSession(ctx)
  await requireExperimentServer(ctx, config.server as string)
  const channel = stringOption(parsed.values.channel) ?? config.channel
  const appId = config.appId

  if (sub === 'list') {
    const platforms: Platform[] = platform === 'all' ? ['ios', 'android'] : [platform]
    const experiments: Experiment[] = []
    for (const p of platforms) experiments.push(...(await api.listExperiments({ appId, channel, platform: p })))
    if (parsed.values.json === true) return ctx.out(JSON.stringify({ appId, channel, experiments }, null, 2))
    if (experiments.length === 0) return ctx.out(`No experiments on channel ${channel}.`)
    ctx.out(
      formatTable(
        ['name', 'platform', 'state', 'percent', 'arms', 'started', 'outcome'],
        experiments.map((e) => [
          e.name,
          e.platform,
          e.state,
          `${e.percent}%`,
          e.arms.map((arm) => `${armName(arm.label, arm.releaseId)} ${arm.weight}%`).join(', '),
          e.startedAt.slice(0, 10),
          outcomeText(e),
        ]),
      ),
    )
    return
  }

  const target = { appId, platform: platform as Platform, channel }

  if (sub === 'start') {
    const result = await api.startExperiment({
      ...target,
      name: ref as string,
      arms: startArms,
      ...(startSplit === undefined ? {} : { split: startSplit }),
      ...(percent === undefined ? {} : { percent }),
    })
    const e = result.experiment
    const arms = e.arms.map((arm) => `${armName(arm.label, arm.releaseId)} ${arm.weight}%`).join(' / ')
    ctx.out(`Started experiment ${e.name} on ${e.platform}/${e.channel} at ${e.percent}% of devices: ${arms}.`)
    if (result.warning) ctx.out(`warning: ${result.warning}`)
    return
  }

  const experiment = await findExperiment(api, target, ref as string)

  if (sub === 'raise') {
    const raised = await api.raiseExperiment(experiment.id, percent as number)
    ctx.out(`Experiment ${raised.name} is now at ${raised.percent}% of devices.`)
    return
  }

  if (sub === 'end') {
    ctx.out(endSentence(await api.endExperiment(experiment.id, end as { winner: string } | { none: true })))
    return
  }

  // status
  const today = now.toISOString().slice(0, 10)
  const since = experiment.startedAt.slice(0, 10)
  const days = windowDays(since, today)
  const [releases, rows] = await Promise.all([
    api.listReleases({ ...target, limit: RELEASE_LIST_LIMIT }),
    api.insights({ ...target, days }),
  ])
  const view = experimentView(experimentData(experiment, releases.map(positioned), rows, today), MIN_SAMPLE)
  if (parsed.values.json === true) return ctx.out(JSON.stringify(view, null, 2))
  for (const line of formatStatus(view)) ctx.out(line)
  if (view.since > since) ctx.out('The experiment ran more than 90 days; these numbers cover the last 90.')
}
