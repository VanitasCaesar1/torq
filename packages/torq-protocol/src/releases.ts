/** What `pickPrevious` needs of a release: where it is, and where it sits in the order. */
export interface Positioned {
  seq: number
  app_id: string
  platform: string
  channel: string
  framework_id: string
  enabled: number
  /** The experiment this release is an arm of, or null. Optional until the column exists on every server. */
  experiment_id?: string | null
}

/**
 * The previous release (dashboard.md, Terms): among the candidates on the same app, platform, channel and framework id
 * that are enabled and have a lower `seq`, the one with the highest `seq`, or null.
 *
 * A stopped release is skipped, because a stopped release is usually a bad one and a bad baseline flatters. A paused
 * one is used. Another framework id is another binary, so it is no fair comparison. The embedded bundle is never a
 * candidate: it has no `releases` row. An arm of the same experiment is skipped too: the arms are compared with each
 * other, not with one another as a baseline. This is the pure rule; the server's `previousRelease` is the same rule as
 * a query.
 */
export function pickPrevious<C extends Positioned>(release: Positioned, candidates: readonly C[]): C | null {
  let best: C | null = null
  for (const candidate of candidates) {
    if (
      candidate.app_id === release.app_id &&
      candidate.platform === release.platform &&
      candidate.channel === release.channel &&
      candidate.framework_id === release.framework_id &&
      candidate.enabled === 1 &&
      candidate.seq < release.seq &&
      !(candidate.experiment_id != null && candidate.experiment_id === release.experiment_id) &&
      (best === null || candidate.seq > best.seq)
    ) {
      best = candidate
    }
  }
  return best
}
