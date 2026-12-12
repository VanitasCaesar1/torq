import { Check, Clock, TriangleAlert, X } from 'lucide-react'
import type { RampGateState } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { Panel } from '@/components/panel'
import { copy } from '@/copy'
import type { GateRow, PanelModel, TrackStep } from '@/lib/ramps'
import { cn } from '@/lib/utils'

const MARKS: Record<RampGateState, { icon: typeof Check; tone: string }> = {
  passed: { icon: Check, tone: 'text-good-icon' },
  waiting: { icon: Clock, tone: 'text-muted-foreground' },
  failed: { icon: X, tone: 'text-crit-icon' },
}

/**
 * The step track: one chip per step. The passed ones are filled, the current one is selected (the Raise presets'
 * selected look; critical while the ramp is held) and the rest are muted.
 */
function Track({ steps, held }: { steps: TrackStep[]; held: boolean }) {
  const words = copy.ramp.stepState
  return (
    <ol aria-label={copy.ramp.trackLabel} className="flex flex-wrap gap-1.5" data-slot="ramp-track">
      {steps.map((step, i) => (
        <li
          key={i}
          data-mark={step.mark}
          aria-current={step.mark === 'current' ? 'step' : undefined}
          className={cn(
            't-label num inline-flex h-[22px] items-center rounded-4 border px-2',
            step.mark === 'passed' && 'border-primary bg-primary text-primary-foreground',
            step.mark === 'current' &&
              (held ? 'border-crit-border bg-crit-tint text-crit-text' : 'border-primary bg-selected text-foreground'),
            step.mark === 'next' && 'border-border text-muted-foreground',
          )}
        >
          {step.percent}%<span className="sr-only">, {words[step.mark]}</span>
        </li>
      ))}
    </ol>
  )
}

function Gate({ row }: { row: GateRow }) {
  const mark = MARKS[row.state]
  return (
    <li
      data-gate={row.gate}
      data-state={row.state}
      className="grid min-h-9 grid-cols-[16px_96px_minmax(0,1fr)] items-baseline gap-x-3 py-1.5 sm:grid-cols-[16px_120px_minmax(0,1fr)]"
    >
      <span className={cn('self-center', mark.tone)}>
        <Icon icon={mark.icon} size={14} />
        <span className="sr-only">{copy.ramp.gateMark[row.state]}: </span>
      </span>
      <span className="t-cell font-medium">{row.label}</span>
      <span className="t-cell num min-w-0 text-muted-foreground">{row.numbers}</span>
    </li>
  )
}

/**
 * The Ramp panel of the release page (docs/designs/guarded-rollouts.md, section 9): the step track, one sentence from
 * the reason, the six gates with their numbers, and the next step's estimate. A held ramp is critical-tinted; a ramp
 * that is done, ended or about to end is one line.
 */
export function RampPanel({ model }: { model: PanelModel }) {
  const held = model.kind === 'held'
  if (!model.track) {
    return (
      <Panel className="px-4 py-3" data-ramp={model.kind}>
        <p className="t-body">{model.sentence}</p>
      </Panel>
    )
  }
  return (
    <Panel className={cn('p-4', held && 'border-crit-border bg-crit-tint')} data-ramp={model.kind}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <Track steps={model.track.steps} held={held} />
        <span className="t-cell num text-muted-foreground">{model.track.text}</span>
      </div>
      <p className={cn('t-body mt-3 flex items-start gap-2', held && 'text-crit-text')} data-slot="ramp-sentence">
        {held ? (
          <span className="mt-0.5 flex-none text-crit-icon">
            <Icon icon={TriangleAlert} />
          </span>
        ) : null}
        <span className="min-w-0">
          {model.sentence}
          {model.checkedClock ? <span className="t-secondary"> {copy.ramp.asOf(model.checkedClock)}</span> : null}
        </span>
      </p>
      {model.gates.length > 0 ? (
        <ul
          aria-label={copy.ramp.gatesLabel}
          className={cn('mt-3 divide-y', held ? 'divide-crit-border' : 'divide-border')}
          data-slot="ramp-gates"
        >
          {model.gates.map((row) => (
            <Gate key={row.gate} row={row} />
          ))}
        </ul>
      ) : null}
      {model.next ? (
        <p className="t-cell mt-3 text-muted-foreground" data-slot="ramp-next">
          {copy.ramp.next(model.next.percent, model.next.devices)}
        </p>
      ) : null}
    </Panel>
  )
}
