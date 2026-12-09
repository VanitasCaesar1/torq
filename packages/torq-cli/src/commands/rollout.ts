import { intOption, platformOption, stringOption, type ParsedCommand } from '../args'
import type { Context } from '../context'
import { CliError } from '../errors'
import { labelNeedsPlatform, parseReleaseRef, resolveRelease } from '../releaseRef'
import { openSession } from '../session'

export async function runRollout(ctx: Context, parsed: ParsedCommand): Promise<void> {
  const ref = parsed.positionals[0] as string
  const percent = intOption(parsed.values.percent, 'percent', 1, 100)
  const pause = parsed.values.pause === true
  const unpause = parsed.values.unpause === true
  const stop = parsed.values.stop === true
  const resume = parsed.values.resume === true
  if ([percent !== undefined, pause, unpause, stop, resume].filter(Boolean).length !== 1) {
    throw new CliError('give exactly one of --percent <n>, --pause, --unpause, --stop or --resume')
  }
  // A label is counted per platform and channel, so it needs one platform. An id needs neither.
  const platform = platformOption(parsed.values.platform, 'all')
  if (parseReleaseRef(ref).kind === 'label' && platform === 'all') throw labelNeedsPlatform(ref)
  const { config, api } = await openSession(ctx)
  const id =
    platform === 'all'
      ? ref
      : await resolveRelease(api, {
          appId: config.appId,
          platform,
          channel: stringOption(parsed.values.channel) ?? config.channel,
          ref,
        })
  const patch = pause
    ? { paused: true }
    : unpause
      ? { paused: false }
      : stop
        ? { enabled: false }
        : resume
          ? { enabled: true }
          : { rolloutPercent: percent as number }
  const release = await api.patchRelease(id, patch)
  ctx.out(`Release ${release.id}: rollout ${release.rolloutPercent}%, ${releaseState(release)}.`)
}

/** live, paused or stopped, as `torq releases` shows it. A stopped release is stopped whatever `paused` says. */
export function releaseState(release: { enabled: boolean; paused?: boolean }): 'live' | 'paused' | 'stopped' {
  if (!release.enabled) return 'stopped'
  return release.paused ? 'paused' : 'live'
}
