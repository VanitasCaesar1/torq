import type { Platform, Ramp } from 'torq-protocol'
import { RampApi } from '../api'
import { intOption, platformOption, platformsOf, stringOption, type ParsedCommand } from '../args'
import { readCredential } from '../config'
import type { Context } from '../context'
import { CliError, HttpError, RampsTooOldError } from '../errors'
import { openSession } from '../session'
import { formatTable } from '../table'
import { releaseState } from './rollout'

/** Reads the manifest loosely: a release the strict parser would refuse still lists, just without the mark. */
function isCritical(manifest: string): boolean {
  try {
    return (JSON.parse(manifest) as { critical?: unknown } | null)?.critical === true
  } catch {
    return false
  }
}

/** `ramp 2/4`, `ramp held` or `ramp done` for a current or finished ramp; null for none and for an ended one. */
function rampMark(ramp: Ramp | undefined): string | null {
  if (!ramp) return null
  if (ramp.state === 'active') return `ramp ${ramp.step + 1}/${ramp.steps.length}`
  if (ramp.state === 'held') return 'ramp held'
  if (ramp.state === 'done') return 'ramp done'
  return null
}

/** What to tell the person when the ramps could not be read: an old server and a refused token are not an outage. */
function whyRampsMissing(error: CliError): string {
  if (error instanceof RampsTooOldError) return 'this server is too old for ramps; run `torq deploy`'
  if (error instanceof HttpError) {
    if (error.status === 401 || error.status === 403) return `the console refused this token: ${error.status}`
    // The console answered, so it is not an outage; a 5xx is, and ConsoleUnreadableError covers it.
    if (error.status < 500) return `the console answered ${error.status}`
  }
  return 'console unreachable'
}

export async function runReleases(ctx: Context, parsed: ParsedCommand): Promise<void> {
  const platforms = platformsOf(platformOption(parsed.values.platform, 'all'))
  const limit = intOption(parsed.values.limit, 'limit', 1, 100) ?? 20
  const { root, config, api } = await openSession(ctx)
  const channel = stringOption(parsed.values.channel) ?? config.channel
  const listed: { platform: Platform; releases: Awaited<ReturnType<typeof api.listReleases>> }[] = []
  for (const platform of platforms) {
    listed.push({ platform, releases: await api.listReleases({ appId: config.appId, platform, channel, limit }) })
  }
  // The ramps come from the console, one read per platform. Without a console the column is what it always was.
  const marks = new Map<string, string>()
  // Why the ramps are missing, when they are: the first reason a read gave.
  let missing: string | null = null
  if (config.console) {
    const ramps = new RampApi(config.console, await readCredential(root, ctx), ctx.fetch)
    for (const { platform, releases } of listed) {
      if (releases.length === 0) continue
      try {
        const answer = await ramps.ramps({
          appId: config.appId,
          platform,
          channel,
          releases: releases.map((r) => r.id),
        })
        for (const ramp of answer.ramps) {
          const mark = rampMark(ramp)
          if (mark !== null) marks.set(ramp.releaseId, mark)
        }
      } catch (error) {
        if (!(error instanceof CliError)) throw error
        missing ??= whyRampsMissing(error)
      }
    }
  }
  const rows: string[][] = []
  for (const { releases } of listed) {
    for (const r of releases) {
      // A server older than 0.4 sends no label; the column stays empty.
      const label = (r as { label?: unknown }).label
      const mark = marks.get(r.id)
      const state = [releaseState(r), ...(isCritical(r.manifest) ? ['critical'] : []), ...(mark ? [mark] : [])]
      rows.push([
        typeof label === 'number' ? `v${label}` : '',
        r.id,
        r.platform,
        r.createdAt,
        `${r.rolloutPercent}%`,
        state.join(', '),
        r.message ?? '',
      ])
    }
  }
  if (rows.length === 0) {
    ctx.out(`No releases on channel ${channel}.`)
    return
  }
  ctx.out(formatTable(['label', 'id', 'platform', 'created', 'rollout', 'state', 'message'], rows))
  if (missing !== null) ctx.out(`ramps: not shown (${missing})`)
}
