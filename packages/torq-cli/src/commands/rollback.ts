import { platformOption, stringOption, type ParsedCommand } from '../args'
import type { Context } from '../context'
import { CliError } from '../errors'
import { RELEASE_LIST_LIMIT, resolveRelease } from '../releaseRef'
import { openSession } from '../session'
import { endSentence } from './experiment'
import { statementBehind } from './publish'

/** The experiments a rollback to a point ended; a server older than 0.4.1 sends none. */
function printEnded(ctx: Context, ended: { name: string }[] | undefined): void {
  for (const experiment of ended ?? []) ctx.out(`Ended experiment ${experiment.name}.`)
}

export async function runRollback(ctx: Context, parsed: ParsedCommand): Promise<void> {
  const platform = platformOption(parsed.values.platform, 'all')
  if (platform === 'all') throw new CliError('--platform ios or --platform android is required')
  const to = stringOption(parsed.values.to)
  const embedded = parsed.values.embedded === true
  if (to !== undefined && embedded) throw new CliError('use either --to or --embedded, not both')
  const { config, api } = await openSession(ctx)
  const channel = stringOption(parsed.values.channel) ?? config.channel
  const target = { appId: config.appId, platform, channel }
  const behind = await statementBehind(api, config)
  if (behind) ctx.err(behind)

  if (embedded) {
    const result = await api.rollback(target)
    ctx.out(`Disabled ${result.disabled} release(s). Devices go to the embedded bundle.`)
    printEnded(ctx, result.endedExperiments)
    return
  }
  if (to !== undefined) {
    const result = await api.rollback({ ...target, to: await resolveRelease(api, { ...target, ref: to }) })
    ctx.out(`Release ${to} is now the newest enabled release; disabled ${result.disabled} newer release(s).`)
    printEnded(ctx, result.endedExperiments)
    return
  }
  // A current server returns only enabled releases. An older one ignores `enabled` and returns the newest 100 of all.
  const releases = await api.listReleases({ ...target, enabled: true, limit: RELEASE_LIST_LIMIT })
  const newest = releases.find((r) => r.enabled)
  if (!newest) {
    if (releases.length >= RELEASE_LIST_LIMIT) {
      throw new CliError(
        `No enabled release is among the newest ${RELEASE_LIST_LIMIT}, and this server cannot list only enabled ones. Run \`torq deploy\` to update it, then try again.`,
      )
    }
    ctx.out('No enabled release to roll back.')
    return
  }
  // The newest release is an arm of a running experiment: stop every arm in one request, so no arm stays live.
  if (typeof newest.experimentId === 'string') {
    const experiment = await api.getExperiment(newest.experimentId)
    if (experiment.state === 'running') {
      ctx.out(endSentence(await api.endExperiment(experiment.id, { none: true, rollback: true })))
      return
    }
  }
  await api.patchRelease(newest.id, { enabled: false })
  ctx.out(`Disabled release ${newest.id}. Devices go to the next eligible release, or to the embedded bundle.`)
}
