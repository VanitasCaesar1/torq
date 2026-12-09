import { FlaskConical, Square } from 'lucide-react'
import type { Experiment } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { Link } from '@/components/link'
import { RolloutRing } from '@/components/state-badge'
import { Badge } from '@/components/ui/badge'
import { copy } from '@/copy'

/** An experiment's state: "Running" with the rollout ring at its percent, or "Ended". Always an icon and a word. */
export function ExperimentBadge({
  experiment,
  className,
}: {
  experiment: Pick<Experiment, 'state' | 'percent'>
  className?: string
}) {
  if (experiment.state === 'running') {
    return (
      <Badge tone="info" className={className}>
        <RolloutRing percent={experiment.percent} />
        {copy.experiment.running}
      </Badge>
    )
  }
  return (
    <Badge tone="neutral" className={className}>
      <Icon icon={Square} size={12} />
      {copy.experiment.ended}
    </Badge>
  )
}

/** "Arm of checkout": on every release row of an experiment's arm, linking to the experiment. */
export function ArmTag({
  experimentId,
  name,
  className,
  link = true,
}: {
  experimentId: string | null | undefined
  name: string | null | undefined
  className?: string
  /** False inside a row that is a link already: an anchor can't hold another. */
  link?: boolean
}) {
  if (!experimentId || !name) return null
  const badge = (
    <Badge tone="neutral" className={className} data-slot={link ? undefined : 'arm-tag'}>
      <Icon icon={FlaskConical} size={12} />
      {copy.experiment.armOf(name)}
    </Badge>
  )
  return link ? (
    <Link href={`/x/${experimentId}`} className="inline-flex rounded-4 hover:no-underline" data-slot="arm-tag">
      {badge}
    </Link>
  ) : (
    badge
  )
}
