import { ChevronDown, ChevronRight, FlaskConical } from 'lucide-react'
import { useState } from 'react'
import type { Experiment } from 'torq-protocol'
import { dayLabel } from '@/components/chart/events'
import { ExperimentBadge } from '@/components/experiment-badge'
import { Icon } from '@/components/icon'
import { Link } from '@/components/link'
import { Panel } from '@/components/panel'
import { copy } from '@/copy'
import { armName, armsLine, runningOf } from '@/lib/experiments'
import { cn } from '@/lib/utils'

const Dot = () => (
  <span aria-hidden="true" className="text-subtle">
    ·
  </span>
)

/**
 * Above the release table while an experiment runs: "Experiment checkout · Running · 20% · v21 50% / v22 50%". The
 * whole row links to the Experiment screen. A channel has one running experiment for each framework id.
 */
export function RunningExperiments({ experiments }: { experiments: Experiment[] }) {
  const running = runningOf(experiments)
  if (running.length === 0) return null
  return (
    <div className="mb-4 flex flex-col gap-2" data-slot="running-experiments">
      {running.map((e) => (
        <Panel key={e.id} className="overflow-clip">
          <Link
            href={`/x/${e.id}`}
            data-experiment={e.id}
            className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 hover:bg-accent hover:no-underline"
          >
            <span className="text-muted-foreground">
              <Icon icon={FlaskConical} />
            </span>
            <span className="t-body font-medium">{copy.experiment.row(e.name)}</span>
            <Dot />
            <ExperimentBadge experiment={e} />
            <Dot />
            <span className="t-cell num">{e.percent}%</span>
            <Dot />
            <span className="t-cell num mono-12 min-w-0 text-muted-foreground">{armsLine(e)}</span>
            <span className="ml-auto text-muted-foreground">
              <Icon icon={ChevronRight} />
            </span>
          </Link>
        </Panel>
      ))}
    </div>
  )
}

/** "3 Dec to 5 Dec", or "From 3 Dec" for one that has not ended. */
const dates = (e: Experiment) =>
  copy.experiment.dates(dayLabel(e.startedAt.slice(0, 10)), e.endedAt ? dayLabel(e.endedAt.slice(0, 10)) : null)

const outcomeOf = (e: Experiment): string => {
  const winner = e.arms.find((a) => a.releaseId === e.winnerReleaseId)
  return e.outcome === 'winner' && winner
    ? copy.experiment.outcome.winner(armName(winner))
    : copy.experiment.outcome.none
}

/** Ended experiments, collapsed: name, dates and outcome. Left out when there are none. */
export function PastExperiments({ experiments }: { experiments: Experiment[] }) {
  const [open, setOpen] = useState(false)
  const past = experiments.filter((e) => e.state === 'ended')
  if (past.length === 0) return null
  return (
    <section className="mt-4" data-slot="past-experiments">
      <button
        type="button"
        aria-expanded={open}
        aria-controls="past-experiments-list"
        onClick={() => setOpen((v) => !v)}
        className="t-cell -ml-1 inline-flex h-8 items-center gap-1 rounded-4 px-1 text-muted-foreground hover:text-foreground coarse:h-11"
      >
        <Icon icon={open ? ChevronDown : ChevronRight} size={14} />
        {copy.experiment.past}
        <span className="num text-subtle">{past.length}</span>
      </button>
      {open ? (
        <Panel id="past-experiments-list" className="mt-2 overflow-clip">
          <ul className="flex flex-col divide-y divide-border">
            {past.map((e) => (
              <li key={e.id}>
                <Link
                  href={`/x/${e.id}`}
                  className={cn(
                    't-cell flex min-h-11 flex-wrap items-center gap-x-4 gap-y-0.5 px-4 py-2 hover:bg-accent hover:no-underline',
                  )}
                >
                  <span className="mono min-w-0 font-medium">{e.name}</span>
                  <span className="num text-muted-foreground">{dates(e)}</span>
                  <span className="num ml-auto">{outcomeOf(e)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
    </section>
  )
}
