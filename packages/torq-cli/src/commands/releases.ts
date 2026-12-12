import type { Platform, Ramp } from 'torq-protocol'
import { RampApi } from '../api'
import { intOption, platformOption, platformsOf, stringOption, type ParsedCommand } from '../args'
import { readCredential } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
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
  let unreadable = false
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
        unreadable = true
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
  if (unreadable) ctx.out('ramps: not shown (console unreachable)')
}
