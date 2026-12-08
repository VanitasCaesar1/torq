import { groupByRelease, summarize, type InsightsRow, type Platform, type ReleaseSummary } from 'torq-protocol'
import { intOption, platformOption, platformsOf, stringOption, stringsOption, type ParsedCommand } from '../args'
import type { Context } from '../context'
import { CliError } from '../errors'
import { openSession } from '../session'
import { formatTable } from '../table'
import {
  DEFAULT_MIN_LAUNCHES,
  GATE_EXIT_CODE,
  evaluateRelease,
  gateLines,
  parseConditions,
  type GateResult,
} from './insights-gate'

const COUNTED = ['downloaded', 'applied', 'active', 'failed', 'js_error'] as const

const percent = (value: number | null, digits = 1): string => (value === null ? 'n/a' : `${value.toFixed(digits)}%`)

function summaryLines(s: ReleaseSummary): string[] {
  const lines: string[] = []
  if (!s.embedded) {
    lines.push(
      `failure rate: ${percent(s.failureRate === null ? null : s.failureRate * 100)} (failed excluding incompatible / (applied + failed excluding incompatible))`,
    )
    lines.push(`incompatible: ${s.incompatible}`)
    lines.push(`not yet run (approx., upper bound): ${s.notYetRun}`)
  }
  lines.push(`adoption on ${s.adoptionDay} (latest complete UTC day): ${percent(s.adoptionPercent)}`)
  lines.push(`active: ${s.activeDeviceDays} device-days`)
  for (const warning of s.warnings) lines.push(`warning: ${warning}`)
  return lines
}

/**
 * One table per release; one row per day, then the derived fields. `only` keeps one release's table: the fields are
 * still worked out from every row, because adoption is a share of all the releases.
 */
export function formatInsights(rows: InsightsRow[], now: Date = new Date(), days?: number, only?: string): string {
  const summaries = new Map(summarize(rows, now).map((s) => [s.releaseId, s]))
  const byRelease = groupByRelease(rows)
  const blocks: string[] = []
  for (const [releaseId, releaseRows] of byRelease) {
    if (only !== undefined && releaseId !== only) continue
    const dayList = [...new Set(releaseRows.map((r) => r.day))].sort().reverse()
    // Answers a device ignored (protocol v2). Their own list: its share has another denominator than the failures'.
    const hasRejected = releaseRows.some((r) => r.event === 'answer_rejected')
    const table = dayList.map((day) => {
      const dayRows = releaseRows.filter((r) => r.day === day)
      const total = (event: string): number => dayRows.filter((r) => r.event === event).reduce((n, r) => n + r.count, 0)
      const reasons = dayRows
        .filter((r) => r.event === 'failed' && r.reason !== '')
        .map((r) => `${r.reason}:${r.count}`)
        .join(' ')
      const rejected = dayRows
        .filter((r) => r.event === 'answer_rejected' && r.reason !== '')
        .map((r) => `${r.reason}:${r.count}`)
        .join(' ')
      return [day, ...COUNTED.map((e) => String(total(e))), reasons, ...(hasRejected ? [rejected] : [])]
    })
    const summary = summaries.get(releaseId) as ReleaseSummary
    blocks.push(
      `${releaseId}\n${formatTable(['day', ...COUNTED, 'failure reasons', ...(hasRejected ? ['rejected reasons'] : [])], table)}\n${summaryLines(summary).join('\n')}`,
    )
  }
  if (days === 1) {
    blocks.push(
      'Note: --days 1 covers only today, so adoption (measured on yesterday, the latest complete UTC day) is n/a. Use --days 2 or more.',
    )
  }
  return blocks.join('\n\n')
}

/** Runs `torq insights`. Returns the exit code: 0, or `GATE_EXIT_CODE` when a `--fail-if` condition was met. */
export async function runInsights(ctx: Context, parsed: ParsedCommand, now: Date = new Date()): Promise<number> {
  const platforms = platformsOf(platformOption(parsed.values.platform, 'all'))
  const days = intOption(parsed.values.days, 'days', 1, 90) ?? 14
  const release = stringOption(parsed.values.release)
  const failIf = stringsOption(parsed.values['fail-if'])
  const conditions = parseConditions(failIf)
  const minLaunchesFlag = intOption(parsed.values['min-launches'], 'min-launches', 0, 1_000_000)
  if (minLaunchesFlag !== undefined && conditions.length === 0) throw new CliError('--min-launches needs --fail-if')
  const minLaunches = minLaunchesFlag ?? DEFAULT_MIN_LAUNCHES
  if (release?.startsWith('embedded:')) throw new CliError('--release names a release, not the embedded bundle')
  const { config, api } = await openSession(ctx)
  const channel = stringOption(parsed.values.channel) ?? config.channel
  // Per platform: the adoption denominator is that platform's releases plus its embedded id.
  const byPlatform = new Map<Platform, InsightsRow[]>()
  for (const platform of platforms)
    byPlatform.set(platform, await api.insights({ appId: config.appId, platform, channel, days }))
  const keep = (row: InsightsRow): boolean => release === undefined || row.releaseId === release

  // Every release the output reports, apart from the embedded bundle, which is not an update.
  const results: GateResult[] = []
  if (conditions.length > 0) {
    for (const platform of platforms) {
      for (const summary of summarize(byPlatform.get(platform) ?? [], now)) {
        if (summary.embedded || (release !== undefined && summary.releaseId !== release)) continue
        results.push(evaluateRelease(conditions, minLaunches, platform, summary.releaseId, summary))
      }
    }
    // A release that was just published has no events yet. That is too few launches, not an error.
    if (release !== undefined && results.length === 0) {
      results.push(
        evaluateRelease(conditions, minLaunches, platforms.length === 1 ? (platforms[0] ?? null) : null, release, null),
      )
    }
  }
  const exitCode = results.some((r) => r.status === 'tripped') ? GATE_EXIT_CODE : 0

  if (parsed.values.json === true) {
    const result = platforms.map((platform) => {
      const rows = (byPlatform.get(platform) ?? []).filter(keep)
      const releases = summarize(byPlatform.get(platform) ?? [], now).filter(
        (s) => release === undefined || s.releaseId === release,
      )
      return { platform, channel, days, rows, releases }
    })
    const gate =
      conditions.length === 0
        ? {}
        : {
            gate: {
              conditions: conditions.map((c) => c.text),
              minLaunches,
              tripped: exitCode !== 0,
              releases: results,
            },
          }
    ctx.out(JSON.stringify({ appId: config.appId, platforms: result, ...gate }, null, 2))
    return exitCode
  }
  const blocks: string[] = []
  for (const platform of platforms) {
    const rows = byPlatform.get(platform) ?? []
    if (!rows.some(keep)) continue
    const text = formatInsights(rows, now, days, release)
    blocks.push(platforms.length > 1 ? `== ${platform} ==\n${text}` : text)
  }
  const none = release === undefined ? '' : ` for release ${release}`
  ctx.out(
    blocks.length === 0 ? `No events${none} in the last ${days} days on channel ${channel}.` : blocks.join('\n\n'),
  )
  for (const line of gateLines(results, minLaunches)) ctx.out(line)
  return exitCode
}
