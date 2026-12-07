import { groupByRelease, summarize, type InsightsRow, type Platform, type ReleaseSummary } from 'torq-protocol'
import { intOption, platformOption, platformsOf, stringOption, type ParsedCommand } from '../args'
import type { Context } from '../context'
import { openSession } from '../session'
import { formatTable } from '../table'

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

/** One table per release; one row per day, then the derived fields. */
export function formatInsights(rows: InsightsRow[], now: Date = new Date(), days?: number): string {
  const summaries = new Map(summarize(rows, now).map((s) => [s.releaseId, s]))
  const byRelease = groupByRelease(rows)
  const blocks: string[] = []
  for (const [releaseId, releaseRows] of byRelease) {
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

export async function runInsights(ctx: Context, parsed: ParsedCommand, now: Date = new Date()): Promise<void> {
  const platforms = platformsOf(platformOption(parsed.values.platform, 'all'))
  const days = intOption(parsed.values.days, 'days', 1, 90) ?? 14
  const { config, api } = await openSession(ctx)
  const channel = stringOption(parsed.values.channel) ?? config.channel
  // Per platform: the adoption denominator is that platform's releases plus its embedded id.
  const byPlatform = new Map<Platform, InsightsRow[]>()
  for (const platform of platforms)
    byPlatform.set(platform, await api.insights({ appId: config.appId, platform, channel, days }))

  if (parsed.values.json === true) {
    const result = platforms.map((platform) => {
      const rows = byPlatform.get(platform) ?? []
      return { platform, channel, days, rows, releases: summarize(rows, now) }
    })
    ctx.out(JSON.stringify({ appId: config.appId, platforms: result }, null, 2))
    return
  }
  const blocks: string[] = []
  for (const platform of platforms) {
    const rows = byPlatform.get(platform) ?? []
    if (rows.length === 0) continue
    const text = formatInsights(rows, now, days)
    blocks.push(platforms.length > 1 ? `== ${platform} ==\n${text}` : text)
  }
  ctx.out(blocks.length === 0 ? `No events in the last ${days} days on channel ${channel}.` : blocks.join('\n\n'))
}
