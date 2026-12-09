import {
  MIN_SAMPLE,
  armCounts,
  compareReleases,
  pickPrevious,
  wilson,
  type ArmCounts,
  type CompareResult,
  type InsightsRow,
  type Positioned,
  type Release,
} from 'torq-protocol'
import { intOption, platformOption, stringOption, type ParsedCommand } from '../args'
import type { Context } from '../context'
import { CliError } from '../errors'
import { RELEASE_LIST_LIMIT, parseReleaseRef, resolveRelease } from '../releaseRef'
import { openSession } from '../session'
import { formatTable } from '../table'

/** The UTC day, `YYYY-MM-DD`, `back` days before `now`'s. */
function utcDay(now: Date, back: number): string {
  return new Date(now.getTime() - back * 86_400_000).toISOString().slice(0, 10)
}

const positioned = (r: Release): Positioned => ({
  seq: r.seq,
  app_id: r.appId,
  platform: r.platform,
  channel: r.channel,
  framework_id: r.frameworkId,
  enabled: r.enabled ? 1 : 0,
  experiment_id: r.experimentId ?? null,
})

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`

function rateText(c: ArmCounts): string {
  const band = wilson(c.f, c.n)
  if (band === null) return 'n/a'
  return `${percent(c.f / c.n)} (${percent(band.lower)} to ${percent(band.upper)})`
}

/** The verdict as a sentence, worded as the design's "Verdict lines". */
export function verdictLine(
  result: CompareResult,
  a: string,
  b: string,
  counts: { a: ArmCounts; b: ArmCounts },
): string {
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

/** Runs `torq insights --compare <a> [<b>]`. Always returns 0: the verdict is for reading, `--fail-if` is the gate. */
export async function runCompare(ctx: Context, parsed: ParsedCommand, now: Date): Promise<number> {
  const aArg = stringOption(parsed.values.compare) ?? ''
  const bArg = parsed.positionals[0]
  if (parsed.values.release !== undefined) throw new CliError('--compare and --release cannot be used together')
  if (parsed.values['fail-if'] !== undefined || parsed.values['min-launches'] !== undefined)
    throw new CliError('--compare and --fail-if cannot be used together; --fail-if is the CI gate')
  if (aArg === '' || (bArg !== undefined && bArg === '')) throw new CliError('--compare needs a release id or a label')
  const choice = platformOption(parsed.values.platform, 'all')
  if (choice === 'all') throw new CliError('--compare needs --platform ios or --platform android')
  const days = intOption(parsed.values.days, 'days', 1, 90) ?? 14
  for (const arg of [aArg, bArg])
    if (arg?.startsWith('embedded:')) throw new CliError('--compare names releases, not the embedded bundle')

  const { config, api } = await openSession(ctx)
  const channel = stringOption(parsed.values.channel) ?? config.channel
  const target = { appId: config.appId, platform: choice, channel }
  const releases = await api.listReleases({ ...target, limit: RELEASE_LIST_LIMIT })
  const until = utcDay(now, 0)
  const since = utcDay(now, days - 1)
  const rows: InsightsRow[] = await api.insights({ ...target, days })

  // A release the list does not hold may still be an id with events in the window; it is not on another platform then.
  const find = async (arg: string): Promise<{ id: string; label: number | null; release: Release | null }> => {
    const ref = parseReleaseRef(arg)
    const id = ref.kind === 'id' ? ref.id : await resolveRelease(api, { ...target, ref: arg })
    const release = releases.find((r) => r.id === id) ?? null
    if (release === null && !rows.some((r) => r.releaseId === id))
      throw new CliError(`${arg} is not a release on ${choice}/${channel} among the newest ${RELEASE_LIST_LIMIT}`)
    const fromRows = rows.find((r) => r.releaseId === id && typeof r.label === 'number')?.label
    const label = typeof release?.label === 'number' ? release.label : typeof fromRows === 'number' ? fromRows : null
    return { id, label, release }
  }
  const named = (side: { id: string; label: number | null }): string =>
    side.label === null ? side.id : `v${side.label}`

  const a = await find(aArg)
  let b: { id: string; label: number | null; release: Release | null }
  if (bArg !== undefined) {
    b = await find(bArg)
  } else {
    const candidates = releases.map((release) => ({ ...positioned(release), release }))
    const previous = a.release === null ? null : pickPrevious(positioned(a.release), candidates)
    if (previous === null)
      throw new CliError(
        `${named(a)} has no earlier release among the newest ${RELEASE_LIST_LIMIT} on ${channel}. Name one: torq insights --compare ${named(a)} <other>.`,
      )
    b = { id: previous.release.id, label: previous.release.label, release: previous.release }
  }

  const counts = { a: armCounts(rows, a.id, since, until), b: armCounts(rows, b.id, since, until) }
  const result = compareReleases(counts.a, counts.b, MIN_SAMPLE)
  if (parsed.values.json === true) {
    ctx.out(
      JSON.stringify(
        {
          since,
          until,
          a: { id: a.id, label: a.label, counts: counts.a },
          b: { id: b.id, label: b.label, counts: counts.b },
          result,
        },
        null,
        2,
      ),
    )
    return 0
  }
  const nameA = named(a)
  const nameB = named(b)
  const errors = (c: ArmCounts): string =>
    c.activeDeviceDays === 0 ? '—' : ((c.jsErrors * 1000) / c.activeDeviceDays).toFixed(1)
  const table = formatTable(
    ['', nameA, nameB],
    [
      ['launches', String(counts.a.n), String(counts.b.n)],
      ['failures', String(counts.a.f), String(counts.b.f)],
      ['failure rate (95%)', rateText(counts.a), rateText(counts.b)],
      ['JS errors per 1,000 active device-days', errors(counts.a), errors(counts.b)],
      ['not_marked', String(counts.a.notMarked), String(counts.b.notMarked)],
    ],
  )
  ctx.out(`${choice} ${channel}, ${since} to ${until} (UTC)\n${table}\n\n${verdictLine(result, nameA, nameB, counts)}`)
  return 0
}
