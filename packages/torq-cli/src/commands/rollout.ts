import { rampSentence } from 'torq-protocol'
import { intOption, platformOption, stringOption, type ParsedCommand } from '../args'
import type { Context } from '../context'
import { CliError } from '../errors'
import { labelNeedsPlatform, parseReleaseRef, resolveRelease } from '../releaseRef'
import { openSession } from '../session'
import { statementBehind } from './publish'
import { openRampApi, putBody, putLines, rampOptions, requireRamps } from './ramp'
import { formatRampStatus, rampStatusJson, releaseName } from './ramp-status'

export async function runRollout(ctx: Context, parsed: ParsedCommand): Promise<void> {
  const ref = parsed.positionals[0] as string
  const percent = intOption(parsed.values.percent, 'percent', 1, 100)
  const pause = parsed.values.pause === true
  const unpause = parsed.values.unpause === true
  const stop = parsed.values.stop === true
  const resume = parsed.values.resume === true
  const ramp = rampOptions(parsed.values)
  const cancelRamp = parsed.values['cancel-ramp'] === true
  const resumeRamp = parsed.values['resume-ramp'] === true
  const status = parsed.values.status === true
  const json = parsed.values.json === true
  const actions = [percent !== undefined, pause, unpause, stop, resume, ramp !== null, cancelRamp, resumeRamp, status]
  if (actions.filter(Boolean).length !== 1) {
    throw new CliError(
      'give exactly one of --percent <n>, --pause, --unpause, --stop, --resume, --ramp <steps>, --cancel-ramp, --resume-ramp or --status',
    )
  }
  if (json && !status) throw new CliError('--json needs --status')
  // A label is counted per platform and channel, so it needs one platform. An id needs neither.
  const platform = platformOption(parsed.values.platform, 'all')
  if (parseReleaseRef(ref).kind === 'label' && platform === 'all') throw labelNeedsPlatform(ref)
  const { root, config, api } = await openSession(ctx)
  if (!status) {
    const behind = await statementBehind(api, config)
    if (behind) ctx.err(behind)
  }
  // Every ramp action asks the console and the server's schema first, and sends nothing if either is too old.
  const rampConsole = ramp !== null || cancelRamp || resumeRamp || status ? await requireRamps(ctx, config) : null
  const id =
    platform === 'all'
      ? ref
      : await resolveRelease(api, {
          appId: config.appId,
          platform,
          channel: stringOption(parsed.values.channel) ?? config.channel,
          ref,
        })
  if (rampConsole !== null) {
    const ramps = await openRampApi(ctx, root, rampConsole)
    if (ramp !== null) {
      const answer = await ramps.put(id, putBody(ramp))
      const r = answer.release
      ctx.out(`Ramp set on ${releaseName(r)} (${r.id}): rollout ${r.rolloutPercent}%, ${releaseState(r)}`)
      for (const line of putLines(answer)) ctx.out(line)
    } else if (cancelRamp) {
      const { ramp: ended } = await ramps.cancel(id)
      ctx.out(`${ref}: ${rampSentence(ended, { release: null })} The release keeps its percent and state.`)
    } else if (resumeRamp) {
      const answer = await ramps.resume(id)
      const r = answer.release
      ctx.out(
        `Ramp resumed on ${releaseName(r)} (${r.id}): rollout ${r.rolloutPercent}%, ${releaseState(r)}, step ${answer.ramp.step + 1} of ${answer.ramp.steps.length}. The step starts again.`,
      )
    } else {
      const { release } = await ramps.release(id)
      const current = release.ramp ?? null
      if (json) ctx.out(rampStatusJson(release, current, releaseState(release)))
      else for (const line of formatRampStatus(release, current, releaseState(release))) ctx.out(line)
    }
    return
  }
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
