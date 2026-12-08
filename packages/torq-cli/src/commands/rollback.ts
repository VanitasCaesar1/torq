import { platformOption, stringOption, type ParsedCommand } from '../args'
import type { Context } from '../context'
import { CliError } from '../errors'
import { resolveRelease } from '../releaseRef'
import { openSession } from '../session'

export async function runRollback(ctx: Context, parsed: ParsedCommand): Promise<void> {
  const platform = platformOption(parsed.values.platform, 'all')
  if (platform === 'all') throw new CliError('--platform ios or --platform android is required')
  const to = stringOption(parsed.values.to)
  const embedded = parsed.values.embedded === true
  if (to !== undefined && embedded) throw new CliError('use either --to or --embedded, not both')
  const { config, api } = await openSession(ctx)
  const channel = stringOption(parsed.values.channel) ?? config.channel
  const target = { appId: config.appId, platform, channel }

  if (embedded) {
    const result = await api.rollback(target)
    ctx.out(`Disabled ${result.disabled} release(s). Devices go to the embedded bundle.`)
    return
  }
  if (to !== undefined) {
    const result = await api.rollback({ ...target, to: await resolveRelease(api, { ...target, ref: to }) })
    ctx.out(`Release ${to} is now the newest enabled release; disabled ${result.disabled} newer release(s).`)
    return
  }
  const releases = await api.listReleases({ ...target, limit: 100 })
  const newest = releases.find((r) => r.enabled)
  if (!newest) {
    ctx.out('No enabled release to roll back.')
    return
  }
  await api.patchRelease(newest.id, { enabled: false })
  ctx.out(`Disabled release ${newest.id}. Devices go to the next eligible release, or to the embedded bundle.`)
}
