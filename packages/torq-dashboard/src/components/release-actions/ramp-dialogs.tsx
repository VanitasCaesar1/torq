import { useState, type ReactNode } from 'react'
import { CHECK_DEFAULTS, rampSentence } from 'torq-protocol'
import { ActionLayer, Estimate } from '@/components/release-actions/layer'
import { Callout, confirmLabel, targetOf, useRunner, type LayerProps } from '@/components/release-actions/dialogs'
import { Button } from '@/components/ui/button'
import { Field, FieldGroup } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { copy } from '@/copy'
import { useCheckSettings, useMe, useRamps } from '@/lib/api'
import { releaseName } from '@/lib/format'
import {
  DWELL_PRESETS,
  STEP_PLANS,
  formModel,
  initialFields,
  isCurrent,
  parseHours,
  referenceDevices,
  requestOf,
  stepsText,
  type FormInput,
} from '@/lib/ramps'
import { useReleaseWrites } from '@/lib/release-writes'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'

/** The normal form of a steps field, so a chip can tell whether it is the plan that is typed. */
const flat = (text: string) => text.replace(/[\s%]+/g, '')

/** A row of preset chips, the Raise dialog's: secondary, small, the chosen one selected. */
function Chips({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1.5">
      {children}
    </div>
  )
}

function Chip({
  pressed,
  disabled,
  onClick,
  children,
}: {
  pressed: boolean
  disabled: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Button
      variant="secondary"
      size="sm"
      disabled={disabled}
      aria-pressed={pressed}
      className={cn(pressed && 'border-primary bg-selected')}
      onClick={onClick}
    >
      {children}
    </Button>
  )
}

/**
 * Set up ramp, Edit ramp and Replace ramp (guarded-rollouts.md, section 9). A dialog from 640 px and a sheet under it,
 * as wide as Raise, with the step plans and the dwell as Raise's preset chips. Under the fields it shows what the plan
 * does as the member types: the failure cap at the end of each dwell, the stall forecast's warnings, where the ramp
 * will stand, and the device estimate of any raise.
 */
export function SetupRampDialog(props: LayerProps & { mode: 'start' | 'edit' }) {
  const { snap, mode } = props
  const release = snap.item!
  const ramp = mode === 'edit' && isCurrent(release.ramp) ? (release.ramp ?? null) : null
  const writes = useReleaseWrites(snap.channel)
  const edit = ramp !== null
  const { busy, failure, run, clear } = useRunner(
    props,
    edit ? copy.ramp.setup.failedSave : copy.ramp.setup.failedStart,
  )
  const me = useMe()
  const owner = (me.data?.member?.role ?? 'owner') === 'owner'
  // Only an owner can read Settings → Checks. For the others the default is a guess the field says it is.
  const settings = useCheckSettings(owner && !edit)
  const failureRate = settings.data?.find((s) => s.kind === 'failure_rate')
  const knownDefault = failureRate?.minSample ?? null
  const fraction =
    me.data?.thresholds.find((t) => t.kind === 'failure_rate')?.threshold ??
    CHECK_DEFAULTS.failure_rate.threshold ??
    0.05
  const others = useRamps(snap.channel, release.frameworkId, !edit)
  const other = edit ? undefined : others.data?.current.find((r) => r.releaseId !== release.id && isCurrent(r))
  const otherRelease = other ? snap.basis.releases.find((r) => r.id === other.releaseId) : undefined

  const [fields, setFields] = useState<FormInput>(() => initialFields(ramp))
  const [advanced, setAdvanced] = useState(
    () => ramp !== null && ramp.minSample !== CHECK_DEFAULTS.failure_rate.minSample,
  )
  const change = (next: Partial<FormInput>) => {
    setFields((old) => ({ ...old, ...next }))
    clear()
  }

  const reference = ramp
    ? { devices: ramp.referenceDevices, threshold: ramp.threshold, minSample: ramp.minSample }
    : {
        devices: referenceDevices(snap.basis, release),
        threshold: fraction,
        minSample: knownDefault ?? CHECK_DEFAULTS.failure_rate.minSample ?? 50,
      }
  const model = formModel({ fields, release, reference, basis: snap.basis })
  const name = releaseName(release)
  const replacing = other !== undefined
  const words = copy.ramp.setup

  const go = () => {
    const body = requestOf(model, fields, replacing)
    if (body === null) return
    void run(
      async () => void (await writes.putRamp(release.id, body)),
      () =>
        toast.show(
          replacing && other
            ? copy.toast.rampReplaced(releaseName(otherRelease ?? { id: other.releaseId }))
            : edit
              ? copy.toast.rampSaved
              : copy.toast.rampStarted,
        ),
      () => writes.reload(release.id),
    )
  }

  const warnings = model.warnings
  const late = warnings.filter((w) => w.capTooLate).map((w) => w.percent)
  const caps = model.caps.slice(0, -1)
  const dwellChoice = parseHours(fields.dwellText)
  // An edit that changes nothing has nothing to save.
  const unchanged =
    ramp !== null &&
    model.steps?.join(',') === ramp.steps.join(',') &&
    model.dwellMinutes === ramp.dwellMinutes &&
    model.minSample === ramp.minSample
  const typed = fields.stepsText !== initialFields(ramp).stepsText || fields.dwellText !== initialFields(ramp).dwellText

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onCancel()}
      title={edit ? words.editTitle : words.title}
      target={targetOf(release, snap.name)}
      size="lg"
      kind="dialog"
      focus="first"
      described={false}
      busy={busy}
      typed={typed}
      failure={failure}
      confirm={{
        label: confirmLabel(failure, replacing ? words.replace : edit ? words.save : words.start),
        busyLabel: edit ? words.busySave : words.busyStart,
        disabled: !model.valid || unchanged,
        className: 'min-w-[7.5rem]',
        onClick: go,
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <FieldGroup>
        <Field label={words.steps} htmlFor="ramp-steps" help={words.stepsHelp} error={model.problems.steps}>
          <Input
            id="ramp-steps"
            value={fields.stepsText}
            inputMode="numeric"
            readOnly={busy}
            aria-invalid={model.problems.steps ? true : undefined}
            aria-describedby={['ramp-steps-help', model.problems.steps ? 'ramp-steps-error' : null]
              .filter(Boolean)
              .join(' ')}
            onChange={(event) => change({ stepsText: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                go()
              }
            }}
            autoComplete="off"
            spellCheck={false}
            className="num"
          />
          <Chips label={words.stepsPresets}>
            {STEP_PLANS.map((plan) => (
              <Chip
                key={plan.join(',')}
                pressed={flat(fields.stepsText) === plan.join(',')}
                disabled={busy}
                onClick={() => change({ stepsText: stepsText(plan) })}
              >
                {plan.map((step) => `${step}%`).join(' → ')}
              </Chip>
            ))}
          </Chips>
        </Field>

        <Field label={words.dwell} htmlFor="ramp-dwell" help={words.dwellHelp} error={model.problems.dwell}>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <Chips label={words.dwellPresets}>
              {DWELL_PRESETS.map((hours) => (
                <Chip
                  key={hours}
                  pressed={dwellChoice === hours}
                  disabled={busy}
                  onClick={() => change({ dwellText: String(hours) })}
                >
                  {words.dwellPreset(hours)}
                </Chip>
              ))}
            </Chips>
            <div className="flex items-center gap-2">
              <Input
                id="ramp-dwell"
                value={fields.dwellText}
                inputMode="numeric"
                readOnly={busy}
                aria-label={words.dwellCustom}
                aria-invalid={model.problems.dwell ? true : undefined}
                aria-describedby={['ramp-dwell-help', model.problems.dwell ? 'ramp-dwell-error' : null]
                  .filter(Boolean)
                  .join(' ')}
                onChange={(event) => change({ dwellText: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    go()
                  }
                }}
                autoComplete="off"
                className="num w-20"
              />
              <span className="t-cell text-muted-foreground">h</span>
            </div>
          </div>
        </Field>

        <div>
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={advanced}
            aria-controls="ramp-advanced"
            className="-ml-2"
            onClick={() => setAdvanced((open) => !open)}
          >
            {words.advanced}
          </Button>
          {advanced ? (
            <div id="ramp-advanced" className="mt-2">
              <Field
                label={words.minLaunches}
                htmlFor="ramp-min"
                help={
                  edit || knownDefault !== null
                    ? words.minHelp(edit ? reference.minSample : (knownDefault as number))
                    : words.minHelpUnknown
                }
                error={model.problems.minSample}
              >
                <Input
                  id="ramp-min"
                  value={fields.minText}
                  inputMode="numeric"
                  readOnly={busy}
                  placeholder={String(reference.minSample)}
                  aria-invalid={model.problems.minSample ? true : undefined}
                  aria-describedby={['ramp-min-help', model.problems.minSample ? 'ramp-min-error' : null]
                    .filter(Boolean)
                    .join(' ')}
                  onChange={(event) => change({ minText: event.target.value })}
                  autoComplete="off"
                  className="num w-28"
                />
              </Field>
            </div>
          ) : null}
        </div>
      </FieldGroup>

      {other ? (
        <Callout tone="warn">
          {words.replacing(
            releaseName(otherRelease ?? { id: other.releaseId }),
            otherRelease?.rolloutPercent ?? other.steps[other.step] ?? 0,
          )}
        </Callout>
      ) : null}

      {model.valid ? (
        <>
          {caps.length > 0 ? (
            <div className="mt-5" data-slot="ramp-caps">
              <p className="t-label">{words.capsTitle}</p>
              <p className="t-cell num mt-1">{caps.map((c) => words.cap(c.percent, c.cap)).join(' · ')}</p>
              <p className="t-secondary mt-1">
                {reference.devices > 0 ? words.capsFrom(reference.devices) : words.capsNoDevices}
              </p>
            </div>
          ) : null}
          {warnings
            .filter((w) => w.addsNoDevices)
            .map((w) => (
              <Callout key={`no-${w.step}`} tone="warn">
                {words.warnNoDevices(w.percent)}
              </Callout>
            ))}
          {warnings
            .filter((w) => !w.addsNoDevices && w.expectedLaunches < w.minSample)
            .map((w) => (
              <Callout key={`wait-${w.step}`} tone="warn">
                {words.warnWait(
                  w.percent,
                  Math.round(w.expectedLaunches),
                  copy.ramp.hours(w.withinMinutes),
                  w.minSample,
                )}
              </Callout>
            ))}
          {late.length > 0 ? <Callout tone="warn">{words.warnLate(late)}</Callout> : null}
          <div className="mt-5">
            <Estimate>
              {model.placement
                ? model.placement.raiseTo !== null
                  ? words.goesTo(name, model.placement.raiseTo)
                  : words.staysAt(name, release.rolloutPercent, model.placement.step + 1)
                : null}
              {model.raise && model.raise.devices !== null ? ` ${copy.act.sentence.raise(model.raise.devices)}` : null}
            </Estimate>
          </div>
        </>
      ) : null}
    </ActionLayer>
  )
}

/** Cancel ramp: the release keeps its percent and state, so this is a calm alert dialog. */
export function CancelRampDialog(props: LayerProps) {
  const { snap } = props
  const release = snap.item!
  const writes = useReleaseWrites(snap.channel)
  const { busy, failure, run } = useRunner(props, copy.ramp.cancel.failed)
  const words = copy.ramp.cancel
  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onCancel()}
      title={words.title}
      target={targetOf(release, snap.name)}
      busy={busy}
      failure={failure}
      cancelLabel={words.keep}
      confirm={{
        label: confirmLabel(failure, words.confirm),
        busyLabel: words.busy,
        onClick: () =>
          void run(
            async () => void (await writes.cancelRamp(release.id)),
            () => toast.show(copy.toast.rampCancelled),
            () => writes.reload(release.id),
          ),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Estimate>{words.line(releaseName(release), release.rolloutPercent)}</Estimate>
    </ActionLayer>
  )
}

/**
 * Resume ramp: the hold's sentence, then what resuming does. It unpauses the release only when it is paused, and the
 * step starts again, so the dwell and the minimum launches count what happens after a person looked.
 */
export function ResumeRampDialog(props: LayerProps) {
  const { snap } = props
  const release = snap.item!
  const ramp = release.ramp!
  const writes = useReleaseWrites(snap.channel)
  const { busy, failure, run } = useRunner(props, copy.ramp.resume.failed)
  const words = copy.ramp.resume
  const percent = ramp.steps[ramp.step] ?? release.rolloutPercent
  const hold = rampSentence(ramp, { release: release.label ?? null })
  const line = words.line({
    paused: release.paused,
    release: releaseName(release),
    percent,
    dwell: copy.ramp.hours(ramp.dwellMinutes),
    launches: ramp.minSample,
    next: ramp.steps[ramp.step + 1] ?? null,
  })
  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onCancel()}
      title={words.title(percent)}
      target={targetOf(release, snap.name)}
      busy={busy}
      failure={failure}
      confirm={{
        label: confirmLabel(failure, words.confirm),
        busyLabel: words.busy,
        onClick: () =>
          void run(
            async () => void (await writes.resumeRamp(release.id)),
            () => toast.show(copy.toast.rampResumed),
            () => writes.reload(release.id),
          ),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Estimate>{`${hold} ${line}`}</Estimate>
    </ActionLayer>
  )
}
