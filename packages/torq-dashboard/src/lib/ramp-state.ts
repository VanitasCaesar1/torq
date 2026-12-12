import type { DashRelease, Ramp } from 'torq-protocol'
import { copy } from '@/copy'

/*
 * The small part of the ramp view models that pages load at once: whether a ramp is current, whether the next check
 * ends it, and the channel table's tag. It imports no protocol maths, so the channel page and the release actions stay
 * inside the first-screen budget; the panel and the dialogs use `@/lib/ramps`, which re-exports these.
 */

/** A current ramp is `active` or `held`: the only two states a person can still act on. */
export const isCurrent = (ramp: Pick<Ramp, 'state'> | null | undefined): boolean =>
  ramp?.state === 'active' || ramp?.state === 'held'

/**
 * The ramp the next check would end, because a person already did what ends it: the release was stopped, or a held
 * ramp's release was unpaused (section 3, rules 1 and 3). The server ends such a ramp at the next run, and ends it at
 * once in any ramp route.
 */
export function endsAtNextCheck(ramp: Pick<Ramp, 'state'>, release: Pick<DashRelease, 'enabled' | 'paused'>): boolean {
  if (!isCurrent(ramp)) return false
  if (!release.enabled) return true
  return ramp.state === 'held' && !release.paused
}

/** The ramp that actions apply to: current, and not already on its way out. Null otherwise. */
export function livingRamp(
  ramp: Ramp | null | undefined,
  release: Pick<DashRelease, 'enabled' | 'paused'>,
): Ramp | null {
  return ramp && isCurrent(ramp) && !endsAtNextCheck(ramp, release) ? ramp : null
}

/** The channel table's tag: "ramp 2/4" or "ramp held", and nothing for a ramp that is done or ended. */
export function rampTag(ramp: Pick<Ramp, 'state' | 'step' | 'steps'> | null | undefined): string | null {
  if (!ramp) return null
  if (ramp.state === 'held') return copy.channel.rampHeldTag
  if (ramp.state === 'active') return copy.channel.rampTag(ramp.step + 1, ramp.steps.length)
  return null
}
