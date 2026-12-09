import { useMemo, useRef, useState, type ReactNode } from 'react'
import type { Experiment, ReleaseListItem } from 'torq-protocol'
import { CommandChip } from '@/components/command-chip'
import { ActionLayer } from '@/components/release-actions/layer'
import { Checkbox } from '@/components/ui/checkbox'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { copy } from '@/copy'
import { ApiError, type ChannelKey } from '@/lib/api'
import {
  armBlock,
  canStart,
  endSentence,
  endedToast,
  evenSplit,
  MAX_ARMS,
  raiseProblem,
  startCandidates,
  startProblems,
  wholeNumber,
} from '@/lib/experiment-form'
import { armName, useExperimentWrites } from '@/lib/experiments'
import { idWithLabel, shortId } from '@/lib/format'
import { reason } from '@/lib/reason'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'

/** What every experiment dialog is given: the page owns the open state, as for the release actions. */
export interface ExperimentLayerProps {
  open: boolean
  /** Cancel, Escape, a click outside and the close button. Focus goes back to the opener. */
  onClose: () => void
  /** The server answered: the layer leaves, then `toast` shows as its exit ends. */
  onDone: (toast: () => void) => void
  /** A 409 `conflict`: the layer leaves, and the page has been told to reload. */
  onConflict: () => void
  onCloseAutoFocus: (event: Event) => void
}

/**
 * What a dialog does: busy while the request is out, a failure row after it. One request leaves per dialog; it is
 * cleared only by a failure the member can retry. A 409 `conflict` (the experiment changed under the member, or the
 * device Worker is older than the console) shows the server's words in a toast, fetches everything again and closes
 * the layer. The other refusals (`experiment_running`, `experiment_winner`) stay in the dialog so the member can change
 * what they asked for.
 */
function useWrite(props: ExperimentLayerProps, failed: string) {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const sent = useRef(false)
  /** `act` answers `'hold'` when the dialog stays open to say more (Start's warning), so the layer doesn't leave. */
  const run = async (act: () => Promise<void | 'hold'>, after: () => void, reload: () => void) => {
    if (sent.current) return
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      if ((await act()) === 'hold') {
        setBusy(false)
        return
      }
      props.onDone(after)
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.code === 'conflict') {
        reload()
        toast.error(copy.errors.serverSentence(error.message))
        props.onConflict()
        return
      }
      sent.current = false
      setBusy(false)
      setFailure(`${failed} ${reason(error)}`)
    }
  }
  return { busy, failure, run, clear: () => setFailure(null), setFailure }
}

const tryAgain = (failure: string | null, label: string) => (failure ? copy.actions.tryAgain : label)

// ---- Start --------------------------------------------------------------------------------------------------------

/**
 * Start experiment: the channel's stopped releases that no device has run, each with a checkbox; a picked one has a
 * weight field. Weights start as an even split (the remainder on the first) and are reset to one whenever the picks
 * change. Start stays off until two or three arms are picked, the weights add up to 100, the percent is 1 to 100 and
 * the name is valid. When the server returns a warning (a store build first seen between the arms), the same dialog
 * stays open to show it, with one button.
 */
export function StartExperimentDialog({
  channel,
  releases,
  ...props
}: ExperimentLayerProps & { channel: ChannelKey; releases: ReleaseListItem[] }) {
  const words = copy.experiment.start
  const writes = useExperimentWrites(channel)
  const { busy, failure, run, clear } = useWrite(props, words.failed)
  const candidates = useMemo(() => startCandidates(releases), [releases])
  const [picked, setPicked] = useState<string[]>([])
  const [weights, setWeights] = useState<string[]>([])
  const [percent, setPercent] = useState('100')
  const [name, setName] = useState('')
  const [started, setStarted] = useState<{ name: string; warning: string } | null>(null)

  // Picks keep the list's order (oldest first), so the first arm is the control.
  const arms = candidates.filter((r) => picked.includes(r.id))
  const draft = { weights, percent, name }
  const problems = startProblems(draft)
  const ready = canStart(draft)
  const sum = weights.reduce((total, w) => total + (wholeNumber(w) ?? 0), 0)

  const toggle = (id: string, on: boolean) => {
    const next = on ? [...picked, id] : picked.filter((p) => p !== id)
    if (next.length > MAX_ARMS) return
    setPicked(next)
    setWeights(evenSplit(next.length).map(String))
    clear()
  }

  const go = () => {
    if (!ready) return
    void run(
      async () => {
        const answer = await writes.start({
          name,
          arms: arms.map((r) => r.id),
          split: weights.map(Number),
          percent: Number(percent),
        })
        // A warning keeps the dialog open to show it; the toast is the Done button's.
        if (!answer.warning) return
        setStarted({ name: answer.experiment.name, warning: answer.warning })
        return 'hold'
      },
      () => toast.show(copy.toast.experimentStarted(name)),
      () => writes.reload(),
    )
  }

  if (started) {
    return (
      <ActionLayer
        open={props.open}
        onOpenChange={(open) => !open && props.onDone(() => toast.show(copy.toast.experimentStarted(started.name)))}
        title={words.startedTitle}
        kind="dialog"
        hold
        hideCancel
        busy={false}
        described={false}
        confirm={{
          label: words.done,
          busyLabel: words.done,
          onClick: () => props.onDone(() => toast.show(copy.toast.experimentStarted(started.name))),
        }}
        onCloseAutoFocus={props.onCloseAutoFocus}
      >
        <p className="t-cell">{words.startedLine(started.name)}</p>
        <p
          data-slot="start-warning"
          className="t-cell mt-3 rounded-6 border border-warn-border bg-warn-tint px-3 py-2 text-warn-text"
        >
          {started.warning}
        </p>
      </ActionLayer>
    )
  }

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title}
      target={[`${channel.platform}/${channel.channel}`]}
      size="lg"
      kind="dialog"
      focus="first"
      busy={busy}
      typed={name !== '' || picked.length > 0}
      failure={failure}
      described={false}
      confirm={{
        label: tryAgain(failure, words.confirm),
        busyLabel: words.busy,
        disabled: !ready,
        tooltip: problems.arms ? words.chooseFirst : undefined,
        onClick: go,
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      {candidates.length === 0 ? (
        <div data-slot="start-none">
          <p className="t-body font-medium">{words.none.title}</p>
          <p className="t-secondary mt-1">{words.none.line}</p>
          <div className="mt-3">
            <CommandChip command={words.noneCommand} />
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          <div>
            <p className="t-secondary" id="start-intro">
              {words.intro}
            </p>
            <ul
              role="group"
              aria-label={words.armsGroup}
              className="mt-3 flex max-h-[34dvh] flex-col gap-2 overflow-y-auto"
            >
              {candidates.map((release) => {
                const index = arms.findIndex((a) => a.id === release.id)
                const on = index >= 0
                const full = !on && picked.length >= MAX_ARMS
                const text = idWithLabel(release.id, release.label)
                return (
                  <li
                    key={release.id}
                    data-arm={release.id}
                    className={cn(
                      'flex min-h-12 items-center gap-3 rounded-6 border px-3 py-2',
                      on ? 'border-primary bg-selected' : 'border-border',
                    )}
                  >
                    <label
                      htmlFor={`arm-${release.id}`}
                      className={cn(
                        'flex min-w-0 flex-1 items-center gap-3',
                        full ? 'cursor-not-allowed' : 'cursor-default',
                      )}
                    >
                      <Checkbox
                        id={`arm-${release.id}`}
                        checked={on}
                        disabled={busy || full}
                        onCheckedChange={(next) => toggle(release.id, next === true)}
                      />
                      <span className="min-w-0">
                        <span className="mono block">{text}</span>
                        {release.message ? (
                          <span className="t-secondary block truncate-1">{release.message}</span>
                        ) : null}
                      </span>
                    </label>
                    {on ? (
                      <span className="flex flex-none items-center gap-1.5">
                        <Input
                          value={weights[index] ?? ''}
                          inputMode="numeric"
                          aria-label={words.weight(armName({ releaseId: release.id, label: release.label }))}
                          aria-invalid={problems.weights ? true : undefined}
                          readOnly={busy}
                          onChange={(event) => {
                            setWeights(weights.map((w, i) => (i === index ? event.target.value : w)))
                            clear()
                          }}
                          autoComplete="off"
                          className="num w-16 text-right"
                        />
                        <span className="t-secondary" aria-hidden="true">
                          {words.weightUnit}
                        </span>
                      </span>
                    ) : null}
                  </li>
                )
              })}
            </ul>
            {arms.length >= 2 ? (
              <p
                data-slot="weights-note"
                role="status"
                className={cn('t-secondary mt-2', problems.weights && sum !== 100 && 'text-crit-text')}
              >
                {problems.weights ?? words.weightsOk}
              </p>
            ) : null}
          </div>
          <Field label={words.percent} htmlFor="experiment-percent" help={words.percentHelp} error={problems.percent}>
            <Input
              id="experiment-percent"
              value={percent}
              inputMode="numeric"
              readOnly={busy}
              aria-invalid={problems.percent ? true : undefined}
              aria-describedby={['experiment-percent-help', problems.percent ? 'experiment-percent-error' : null]
                .filter(Boolean)
                .join(' ')}
              onChange={(event) => {
                setPercent(event.target.value)
                clear()
              }}
              autoComplete="off"
              className="num w-24"
            />
          </Field>
          <Field label={words.name} htmlFor="experiment-name" help={words.nameHelp} error={problems.name || null}>
            <Input
              id="experiment-name"
              value={name}
              readOnly={busy}
              aria-invalid={problems.name ? true : undefined}
              aria-describedby={['experiment-name-help', problems.name ? 'experiment-name-error' : null]
                .filter(Boolean)
                .join(' ')}
              onChange={(event) => {
                setName(event.target.value)
                clear()
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  go()
                }
              }}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              className="mono"
            />
          </Field>
        </div>
      )}
    </ActionLayer>
  )
}

// ---- Raise --------------------------------------------------------------------------------------------------------

/** Raise experiment: one percent field that must be above the current one. An experiment only goes up. */
export function RaiseExperimentDialog({
  channel,
  experiment,
  ...props
}: ExperimentLayerProps & { channel: ChannelKey; experiment: Experiment }) {
  const words = copy.experiment.raise
  const writes = useExperimentWrites(channel)
  const { busy, failure, run, clear } = useWrite(props, words.failed)
  const [text, setText] = useState('')
  const problem = raiseProblem(text, experiment.percent)
  const value = problem === null ? wholeNumber(text) : null
  // An empty field is not an error yet, only a disabled button.
  const shown = text === '' ? null : problem

  const go = () => {
    if (value === null) return
    void run(
      async () => void (await writes.raise(experiment.id, value)),
      () => toast.show(copy.toast.experimentRaised(value)),
      () => writes.reload(),
    )
  }

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title}
      target={[experiment.name, `${channel.platform}/${channel.channel}`]}
      kind="dialog"
      focus="first"
      busy={busy}
      typed={text !== ''}
      failure={failure}
      described={false}
      confirm={{
        label: tryAgain(failure, words.confirm(value)),
        busyLabel: words.busy,
        disabled: value === null,
        className: 'min-w-[7.5rem]',
        onClick: go,
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Field label={words.field} htmlFor="experiment-raise" help={words.help(experiment.percent)} error={shown}>
        <Input
          id="experiment-raise"
          value={text}
          inputMode="numeric"
          readOnly={busy}
          aria-invalid={shown ? true : undefined}
          aria-describedby={['experiment-raise-help', shown ? 'experiment-raise-error' : null]
            .filter(Boolean)
            .join(' ')}
          onChange={(event) => {
            setText(event.target.value)
            clear()
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              go()
            }
          }}
          autoComplete="off"
          className="num w-24"
        />
      </Field>
    </ActionLayer>
  )
}

// ---- End ----------------------------------------------------------------------------------------------------------

/** A release id (the winner), or `'none'`. */
type EndChoice = string

/**
 * End experiment: a radio list of the arms and "No winner". A paused or stopped arm is disabled with the reason. Nothing
 * is chosen at first; the sentence under the list says what the choice does, and the button names it.
 */
export function EndExperimentDialog({
  channel,
  experiment,
  outside,
  ...props
}: ExperimentLayerProps & { channel: ChannelKey; experiment: Experiment; outside: string }) {
  const words = copy.experiment.end
  const writes = useExperimentWrites(channel)
  const { busy, failure, run, clear } = useWrite(props, words.failed)
  const [choice, setChoice] = useState<EndChoice | null>(null)
  const ended = useRef<Experiment | null>(null)

  const winner = choice === null || choice === 'none' ? null : choice
  const sentence = choice === null ? null : endSentence(experiment, winner, outside)
  const arm = winner ? experiment.arms.find((a) => a.releaseId === winner) : undefined

  const go = () => {
    if (choice === null) return
    void run(
      async () => {
        const answer = await writes.end(experiment.id, winner ? { winner } : { none: true })
        ended.current = answer.experiment
      },
      () => toast.show(endedToast(ended.current ?? experiment)),
      () => writes.reload(),
    )
  }

  const row = (value: EndChoice, title: ReactNode, line: string, block: string | null) => (
    <label
      key={value}
      htmlFor={`end-${value}`}
      data-state={choice === value ? 'checked' : 'unchecked'}
      className={cn(
        'flex min-h-14 cursor-default items-start gap-3 rounded-6 border px-3 py-2.5',
        choice === value ? 'border-primary bg-selected' : 'border-border hover:bg-hover-raised',
        block && 'cursor-not-allowed',
      )}
    >
      <RadioGroupItem id={`end-${value}`} value={value} disabled={busy || block !== null} className="mt-0.5" />
      <span className="min-w-0 flex-1">
        <span className="t-body block font-medium">{title}</span>
        <span className="t-secondary block">{block ?? line}</span>
      </span>
    </label>
  )

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title}
      target={[experiment.name, `${channel.platform}/${channel.channel}`]}
      size="lg"
      kind="dialog"
      busy={busy}
      failure={failure}
      described={false}
      confirm={{
        label: tryAgain(failure, arm ? words.confirmWinner(armName(arm)) : words.confirmNone),
        busyLabel: words.busy,
        disabled: choice === null,
        tooltip: choice === null ? words.chooseFirst : undefined,
        onClick: go,
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <RadioGroup
        value={choice ?? ''}
        onValueChange={(next) => {
          setChoice(next)
          clear()
        }}
        aria-label={words.group}
        className="gap-2"
      >
        {experiment.arms.map((a) =>
          row(
            a.releaseId,
            <span className="mono">{`${armName(a)} · ${shortId(a.releaseId)}`}</span>,
            words.winnerLine,
            armBlock(a),
          ),
        )}
        {row('none', words.none, words.noneLine, null)}
      </RadioGroup>
      {sentence ? (
        <p data-slot="end-sentence" role="status" className="t-cell mt-4">
          {sentence}
        </p>
      ) : null}
    </ActionLayer>
  )
}
