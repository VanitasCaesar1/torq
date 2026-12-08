import { intOption, platformOption, platformsOf, stringOption, type ParsedCommand } from '../args'
import type { Context } from '../context'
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

export async function runReleases(ctx: Context, parsed: ParsedCommand): Promise<void> {
  const platforms = platformsOf(platformOption(parsed.values.platform, 'all'))
  const limit = intOption(parsed.values.limit, 'limit', 1, 100) ?? 20
  const { config, api } = await openSession(ctx)
  const channel = stringOption(parsed.values.channel) ?? config.channel
  const rows: string[][] = []
  for (const platform of platforms) {
    for (const r of await api.listReleases({ appId: config.appId, platform, channel, limit })) {
      rows.push([
        r.id,
        r.platform,
        r.createdAt,
        `${r.rolloutPercent}%`,
        isCritical(r.manifest) ? `${releaseState(r)}, critical` : releaseState(r),
        r.message ?? '',
      ])
    }
  }
  if (rows.length === 0) {
    ctx.out(`No releases on channel ${channel}.`)
    return
  }
  ctx.out(formatTable(['id', 'platform', 'created', 'rollout', 'state', 'message'], rows))
}
