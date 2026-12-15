import { Check, Info, TriangleAlert } from 'lucide-react'
import { useMemo, useRef, useState, type ReactNode } from 'react'
import type { Experiment, ReleaseListItem } from 'torq-protocol'
import { dayLabel } from '@/components/chart/events'
import { Icon } from '@/components/icon'
import { ActionLayer, Estimate, type Confirm } from '@/components/release-actions/layer'
import { NativeSelect } from '@/components/ui/native-select'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Button } from '@/components/ui/button'
import { Slider } from '@/components/ui/slider'
import { copy } from '@/copy'
import { ApiError, useExperiments, type ChannelKey } from '@/lib/api'
import {
  needsTyping,
  newerEnabled,
  newestEnabled,
  pauseEstimate,
  raiseEstimate,
  rollbackToEstimate,
  rollbackToStoreEstimate,
  stopEstimate,
  sumDevices,
  stopTarget,
  unpauseEstimate,
  enableEstimate,
  type Basis,
  type Estimate as Count,
} from '@/lib/estimates'
import { counts, rateOf } from '@/lib/compare'
import {
  armName,
  endedByRollbackTo,
  nameList,
  outsideName,
  outsideOf,
  runningOf,
  useExperimentWrites,
} from '@/lib/experiments'
import { formatInt, formatInterval, formatRate, idWithLabel, releaseName, shortId } from '@/lib/format'
import { isCurrent } from '@/lib/ramp-state'
import { isConflict, useReleaseWrites } from '@/lib/release-writes'
import { formatRelative } from '@/lib/time'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'

/** What a dialog reads. It is taken when the dialog opens and stays put while it is open and while it leaves. */
export interface Snapshot {
  channel: ChannelKey
  /** `ios/production`. */
  name: string
  basis: Basis
  /** The release the dialog is about. The rollback dialog is about the channel and has none. */
  item: ReleaseListItem | null
  alert: { number: number; autoPausedAt?: string | null } | null
}

export interface LayerProps {
  snap: Snapshot
  open: boolean
  /** Cancel, Escape, a click outside and the close button. Focus goes back to the opener. */
  onCancel: () => void
  /** The server answered: the layer leaves, then `toast` shows as its exit ends. */
  onDone: (toast: () => void) => void
  /** A 409: the layer leaves with no toast of its own. */
  onConflict: () => void
  onCloseAutoFocus: (event: Event) => void
  /** `Unpause…` on the Paused toast opens the Unpause dialog for the release that was paused. */
  onUnpause: (snap: Snapshot) => void
  /** A toast that belongs to the page the layer is on: the page dismisses it when the member leaves. */
  track: (toast: string | number) => void
}

const day = (basis: Basis) => dayLabel(basis.day)
const when = (iso: string) => formatRelative(new Date(iso), new Date())
export const targetOf = (item: ReleaseListItem, name: string) => [idWithLabel(item.id, item.label), name]

/** The sentence with its number in 600, found by its text. */
function Sentence({ text, bold }: { text: string; bold: string }) {
  const at = text.indexOf(bold)
  if (at < 0) return <>{text}</>
  return (
    <>
      {text.slice(0, at)}
      <strong className="num font-semibold">{bold}</strong>
      {text.slice(at + bold.length)}
    </>
  )
}

/** A short code chip for a release id inside a sentence. */
const IdChip = ({ id, label }: { id: string; label?: number | null }) => (
  <code className="mono rounded-4 bg-muted px-[5px] py-px text-[0.86em] text-foreground" title={id}>
    {shortId(id)}
    {label === undefined || label === null ? null : <span className="text-muted-foreground"> v{label}</span>}
  </code>
)

/**
 * The tinted row above an estimate: critical for "Alert #12 is open: failure rate 6.1% (4.3–8.5).", info for a note,
 * and warning for something the member should read before confirming (a ramp that will wait, or end another).
 */
export function Callout({
  tone,
  children,
  className,
}: {
  tone: 'crit' | 'info' | 'warn'
  children: ReactNode
  className?: string
}) {
  const tones = {
    crit: ['border-crit-border bg-crit-tint text-crit-text', 'text-crit-icon'],
    info: ['border-info-border bg-info-tint text-info-text', 'text-info-icon'],
    warn: ['border-warn-border bg-warn-tint text-warn-text', 'text-warn-icon'],
  } as const
  return (
    <p
      data-tone={tone}
      className={cn('t-cell mt-4 flex items-start gap-2 rounded-6 border px-3 py-2', tones[tone][0], className)}
    >
      <span className={cn('mt-0.5 flex-none', tones[tone][1])}>
        <Icon icon={tone === 'info' ? Info : TriangleAlert} />
      </span>
      <span className="min-w-0">{children}</span>
    </p>
  )
}

function AlertRow({ item, alert }: { item: ReleaseListItem; alert: NonNullable<Snapshot['alert']> }) {
  const { f, n } = counts(item.summary)
  const band = rateOf(f, n)
  return (
    <Callout tone="crit">
      {band
        ? copy.act.alertRow(alert.number, formatRate(band.rate), formatInterval(band.lower, band.upper))
        : copy.act.alertOpen(alert.number)}
    </Callout>
  )
}

/**
 * What a dialog does: busy while the request is out, a failure row after it, and the 409 rule.
 *
 * One request leaves per dialog. `sent` is set when it leaves and cleared only by a failure the member can retry, so
 * a double click, or a click while the layer is leaving after an answer or a 409, sends nothing. `busy` stays on in
 * those cases for the same reason: the button must not look free again while the layer is still on screen.
 */
export function useRunner(props: LayerProps, failed: string) {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const sent = useRef(false)
  const run = async (act: () => Promise<void>, after: () => void, reload: () => void) => {
    if (sent.current) return
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      await act()
      props.onDone(after)
    } catch (error) {
      if (isConflict(error)) {
        reload()
        toast.error(
          error.code === 'rollout_decrease' ? copy.act.raise.stale : copy.errors.serverSentence(error.message),
        )
        props.onConflict()
        return
      }
      sent.current = false
      setBusy(false)
      setFailure(
        `${failed} ${error instanceof ApiError && error.code !== 'offline' ? error.message : copy.errors.networkLine}`,
      )
    }
  }
  /** The member changed what the button would do, so a failure about the old choice no longer applies. */
  const clear = () => setFailure(null)
  return { busy, failure, run, clear }
}

export const confirmLabel = (failure: string | null, label: string) => (failure ? copy.actions.tryAgain : label)

// ---- Raise --------------------------------------------------------------------------------------------------------

const PRESETS = [25, 50, 100] as const

/** Raise rollout: the value, presets, a slider that can't go below the current value, and the estimate. */
export function RaiseDialog(props: LayerProps) {
  const { snap } = props
  const release = snap.item!
  const writes = useReleaseWrites(snap.channel)
  const current = release.rolloutPercent
  const [value, setPicked] = useState(() => PRESETS.find((p) => p > current) ?? current)
  const { busy, failure, run, clear } = useRunner(props, copy.act.raise.failed)
  const setValue = (next: number) => {
    setPicked(next)
    clear()
  }
  const estimate = raiseEstimate(snap.basis, current, value)
  const more = copy.act.raise.moreDevices(estimate.n ?? 0)
  const text = copy.act.sentence.raise(estimate.n ?? 0)

  // The thumb's centre is not at `current%` of the track: it stays inside it, which shifts it by up to half its width.
  const tickAt = `calc(${current}% + ${(50 - current) / 5}px)`

  const confirm: Confirm = {
    label: confirmLabel(failure, copy.act.raise.confirm(value)),
    busyLabel: copy.act.raise.busy,
    disabled: value === current,
    // The primary has a fixed width that fits "Raise to 100%", so it never jumps.
    className: 'min-w-[7.5rem]',
    onClick: () =>
      void run(
        () => writes.patch(release.id, { rolloutPercent: value }).then(() => undefined),
        () => toast.show(copy.toast.raisedTo(value)),
        () => writes.reload(release.id),
      ),
  }

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onCancel()}
      title={copy.act.raise.title}
      target={targetOf(release, snap.name)}
      size="lg"
      kind="dialog"
      busy={busy}
      failure={failure}
      confirm={confirm}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <div className="mt-0 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <output className="t-stat num block" aria-live="off" data-slot="raise-value">
          {value}%
        </output>
        <div role="group" aria-label={copy.act.raise.presets} className="flex gap-1.5">
          {PRESETS.map((preset) => (
            <Button
              key={preset}
              variant="secondary"
              size="sm"
              disabled={preset <= current || busy}
              aria-pressed={value === preset}
              className={cn(value === preset && 'border-primary bg-selected')}
              onClick={() => setValue(preset)}
            >
              {copy.act.raise.preset(preset)}
            </Button>
          ))}
        </div>
      </div>
      <div className="relative mt-4 pb-5">
        <Slider
          floor={current}
          value={value}
          onValueChange={setValue}
          disabled={busy}
          aria-label={copy.act.raise.slider}
          valueText={copy.act.raise.valueText(value, estimate.n === null || value === current ? null : more)}
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1 h-3 w-px bg-rule-strong"
          style={{ left: tickAt }}
        />
        <span
          aria-hidden="true"
          className="num absolute top-[26px] text-[11px] leading-4 whitespace-nowrap text-muted-foreground"
          style={{ left: tickAt, transform: current > 80 ? 'translateX(-100%)' : 'translateX(-8px)' }}
        >
          {copy.act.raise.current(current)}
        </span>
      </div>
      {snap.alert ? <AlertRow item={release} alert={snap.alert} /> : null}
      {release.state === 'paused' ? <Callout tone="info">{copy.act.raise.paused}</Callout> : null}
      {isCurrent(release.ramp) ? (
        <Callout tone="info">
          {release.ramp?.state === 'held' ? copy.act.ramp.raiseHeld : copy.act.ramp.raiseActive(releaseName(release))}
        </Callout>
      ) : null}
      <div className="mt-5">
        <Estimate footnote={copy.act.footnote(day(snap.basis))}>
          <Sentence text={text} bold={formatInt(estimate.n ?? 0)} />
        </Estimate>
      </div>
    </ActionLayer>
  )
}

// ---- Pause --------------------------------------------------------------------------------------------------------

/** Pause rollout: blue and calm, focus on its confirm button so Enter confirms, and a toast with `Unpause…`. */
export function PauseDialog(props: LayerProps) {
  const { snap } = props
  const release = snap.item!
  const writes = useReleaseWrites(snap.channel)
  const { busy, failure, run } = useRunner(props, copy.act.pause.failed)
  const estimate = pauseEstimate(snap.basis, release)
  const percent = release.rolloutPercent

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onCancel()}
      title={copy.act.pause.title(percent)}
      target={targetOf(release, snap.name)}
      focus="confirm"
      busy={busy}
      failure={failure}
      confirm={{
        label: confirmLabel(failure, copy.act.pause.confirm),
        busyLabel: copy.act.pause.busy,
        onClick: () =>
          void run(
            () => writes.patch(release.id, { paused: true }).then(() => undefined),
            () =>
              props.track(
                toast.withAction(copy.toast.pausedAt(percent), {
                  label: copy.toast.unpause,
                  // The dialog is about this release, whatever the page shows by then.
                  onAction: () => props.onUnpause({ ...snap, item: { ...release, paused: true, state: 'paused' } }),
                }),
              ),
            () => writes.reload(release.id),
          ),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      {estimate.n === null ? (
        <Estimate>{copy.act.noCount(day(snap.basis)) + copy.act.pause.noNew}</Estimate>
      ) : (
        <Estimate footnote={copy.act.footnote(day(snap.basis))}>
          <Sentence text={copy.act.sentence.pause(estimate.n)} bold={formatInt(estimate.n)} />
        </Estimate>
      )}
      {isCurrent(release.ramp) ? <p className="t-secondary mt-2">{copy.act.ramp.pause}</p> : null}
    </ActionLayer>
  )
}

// ---- Unpause ------------------------------------------------------------------------------------------------------

/** Unpause rollout: more devices get a release, so focus starts on `Cancel`. */
export function UnpauseDialog(props: LayerProps) {
  const { snap } = props
  const release = snap.item!
  const writes = useReleaseWrites(snap.channel)
  const { busy, failure, run } = useRunner(props, copy.act.unpause.failed)
  const estimate = unpauseEstimate(snap.basis, release)
  const percent = release.rolloutPercent
  const paused = snap.alert?.autoPausedAt

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onCancel()}
      title={copy.act.unpause.title(percent)}
      target={targetOf(release, snap.name)}
      busy={busy}
      failure={failure}
      confirm={{
        label: confirmLabel(failure, copy.act.unpause.confirm),
        busyLabel: copy.act.unpause.busy,
        onClick: () =>
          void run(
            () => writes.patch(release.id, { paused: false }).then(() => undefined),
            () => toast.show(copy.toast.unpausedAt(percent)),
            () => writes.reload(release.id),
          ),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      {snap.alert ? <AlertRow item={release} alert={snap.alert} /> : null}
      {snap.alert && paused ? <p className="t-secondary mt-2">{copy.act.autoPaused(when(paused))}</p> : null}
      {release.ramp?.state === 'held' ? (
        <Callout tone="info">{copy.act.ramp.unpauseHeld(releaseName(release), percent)}</Callout>
      ) : null}
      <div className="mt-4">
        {estimate.n === null ? (
          <Estimate>{copy.act.noCount(day(snap.basis)) + copy.act.unpause.noCountTail}</Estimate>
        ) : estimate.n === 0 ? (
          <Estimate footnote={copy.act.footnote(day(snap.basis))}>{copy.act.unpause.none}</Estimate>
        ) : (
          <Estimate footnote={copy.act.footnote(day(snap.basis))}>
            <Sentence text={copy.act.sentence.raise(estimate.n)} bold={formatInt(estimate.n)} />
          </Estimate>
        )}
      </div>
    </ActionLayer>
  )
}

// ---- Re-enable ----------------------------------------------------------------------------------------------------

/** Re-enable release: it goes live at its percentage, and a paused one is unpaused with it. */
export function EnableDialog(props: LayerProps) {
  const { snap } = props
  const release = snap.item!
  const writes = useReleaseWrites(snap.channel)
  const { busy, failure, run } = useRunner(props, copy.act.enable.failed)
  const estimate = enableEstimate(snap.basis, release)
  const percent = release.rolloutPercent
  // A newer release that is live on the same framework id takes the devices in its own rollout.
  const newer = snap.basis.releases.find(
    (r) => r.seq > release.seq && r.enabled && !r.paused && r.frameworkId === release.frameworkId,
  )

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onCancel()}
      title={copy.act.enable.title}
      target={targetOf(release, snap.name)}
      busy={busy}
      failure={failure}
      confirm={{
        label: confirmLabel(failure, copy.act.enable.confirm),
        busyLabel: copy.act.enable.busy,
        onClick: () =>
          void run(
            () => writes.patch(release.id, { enabled: true }).then(() => undefined),
            () => toast.show(copy.toast.reenabledAt(percent)),
            () => writes.reload(release.id),
          ),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <p className="t-cell text-muted-foreground">{copy.act.enable.goesLive(percent, release.paused)}</p>
      <div className="mt-3">
        <Estimate footnote={copy.act.footnote(day(snap.basis))}>
          <Sentence text={copy.act.sentence.enable(estimate.n ?? 0)} bold={formatInt(estimate.n ?? 0)} />
        </Estimate>
      </div>
      {newer ? (
        <p className="t-secondary mt-2">
          {copy.act.enable.instead} <IdChip id={newer.id} label={newer.label} />
          {copy.act.enable.insteadAfter}
        </p>
      ) : null}
    </ActionLayer>
  )
}

// ---- Type to confirm ----------------------------------------------------------------------------------------------

/**
 * "Type `ios/production` to confirm": an exact match after trimming, with a check inside the input once it matches.
 * While the request is out the input is read-only, not disabled, so focus stays where it is.
 */
function TypeToConfirm({
  name,
  value,
  onChange,
  onEnter,
  disabled,
}: {
  name: string
  value: string
  onChange: (value: string) => void
  onEnter: () => void
  disabled: boolean
}) {
  const matches = value.trim() === name
  return (
    <div className="mt-5" data-slot="type-to-confirm">
      <label htmlFor="type-to-confirm" className="t-label mb-1.5 block">
        {copy.act.typeLabel}{' '}
        <code className="mono rounded-4 bg-muted px-[5px] py-px text-[0.86em] font-normal">{name}</code>{' '}
        {copy.act.typeLabelAfter}
      </label>
      <div className="relative">
        <Input
          id="type-to-confirm"
          value={value}
          readOnly={disabled}
          aria-disabled={disabled || undefined}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && matches) onEnter()
          }}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          className="mono pr-8 text-[13px] leading-5 aria-disabled:opacity-50"
        />
        {matches ? (
          <span className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-good-icon">
            <Icon icon={Check} size={12} />
            <span className="sr-only">{copy.act.typeMatches}</span>
          </span>
        ) : null}
      </div>
    </div>
  )
}

// ---- Stop ---------------------------------------------------------------------------------------------------------

function stopSentence(snap: Snapshot, release: ReleaseListItem, estimate: Count) {
  if (estimate.n === null) return <>{copy.act.noCount(day(snap.basis))}</>
  const target = stopTarget(snap.basis, release)
  const n = formatInt(estimate.n)
  const words = copy.act.sentence.stop
  const head = words.before(estimate.n)
  const at = head.indexOf(n)
  return (
    <>
      {head.slice(0, at)}
      <strong className="num font-semibold">{n}</strong>
      {head.slice(at + n.length)}
      {target ? (
        <>
          <IdChip id={target.id} label={target.label} />
          {words.mid}
        </>
      ) : (
        words.store
      )}
    </>
  )
}

/** Stop release: red on its confirm button only, and typing when the number is big, over half, or unknown. */
export function StopDialog(props: LayerProps) {
  const { snap } = props
  const release = snap.item!
  const writes = useReleaseWrites(snap.channel)
  const { busy, failure, run } = useRunner(props, copy.act.stop.failed)
  const estimate = stopEstimate(snap.basis, release)
  const typing = needsTyping(snap.basis, estimate)
  const [typed, setTyped] = useState('')
  const ready = !typing || typed.trim() === snap.name

  const go = () =>
    void run(
      () => writes.patch(release.id, { enabled: false }).then(() => undefined),
      () => toast.show(copy.toast.stopped),
      () => writes.reload(release.id),
    )

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onCancel()}
      title={copy.act.stop.title}
      target={targetOf(release, snap.name)}
      size="lg"
      kind="dialog"
      cancelBottom
      busy={busy}
      typed={typed !== ''}
      failure={failure}
      confirm={{
        label: confirmLabel(failure, copy.act.stop.confirm),
        busyLabel: copy.act.stop.busy,
        variant: 'danger-solid',
        disabled: !ready,
        tooltip: ready ? undefined : copy.act.typeFirst(snap.name),
        onClick: go,
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Estimate footnote={estimate.n === null ? undefined : copy.act.footnote(day(snap.basis))}>
        {stopSentence(snap, release, estimate)}
      </Estimate>
      {isCurrent(release.ramp) ? <p className="t-secondary mt-2">{copy.act.ramp.ends(releaseName(release))}</p> : null}
      {typing ? (
        <TypeToConfirm name={snap.name} value={typed} onChange={setTyped} onEnter={go} disabled={busy} />
      ) : null}
    </ActionLayer>
  )
}

// ---- Roll back ----------------------------------------------------------------------------------------------------

type Choice = 'newest' | 'specific' | 'store'

/**
 * Roll back: nothing is chosen at first, the button names the choice, and typing works as for Stop. While the newest
 * enabled release is an arm of a running experiment, the first option stops the experiment (every arm, in one request)
 * instead of that one release, and the other two options name the experiments they will end.
 */
export function RollbackDialog(props: LayerProps) {
  const { snap } = props
  const { basis } = snap
  const writes = useReleaseWrites(snap.channel)
  const experimentWrites = useExperimentWrites(snap.channel)
  const experiments = useExperiments(snap.channel)
  const running = useMemo(() => runningOf(experiments.data?.experiments), [experiments.data])
  const { busy, failure, run, clear } = useRunner(props, copy.act.rollback.failed)
  const newest = newestEnabled(basis)
  const older = useMemo(
    () => (newest ? basis.releases.filter((r) => r.enabled && r.seq < newest.seq) : []),
    [basis, newest],
  )
  // The newest release is one arm of a running experiment: stopping "it" means ending the experiment.
  const armOf = (newest?.experimentId ? running.find((e) => e.id === newest.experimentId) : null) ?? null
  const armNames = armOf ? armOf.arms.map(armName) : []
  const outside = armOf ? outsideOf(basis.releases, armOf) : null
  const [choice, setChoice] = useState<Choice | null>(null)
  const [pick, setPick] = useState('')
  const [typed, setTyped] = useState('')

  const picked = older.find((r) => r.id === pick) ?? null
  // The experiments the other two options end, from the running ones the channel has.
  const endsTo = picked ? endedByRollbackTo(basis.releases, running, picked) : []
  const endsStore = running
  const estimates: { newest: Count | null; specific: Count | null; store: Count } = {
    newest: newest
      ? armOf
        ? sumDevices(
            basis,
            basis.releases.filter((r) => r.enabled && armOf.arms.some((a) => a.releaseId === r.id)),
          )
        : stopEstimate(basis, newest)
      : null,
    specific: picked ? rollbackToEstimate(basis, picked) : null,
    store: rollbackToStoreEstimate(basis),
  }
  const chosen = choice === null ? null : estimates[choice]
  const complete = choice !== null && (choice !== 'specific' || picked !== null)
  const typing = complete && chosen !== null && needsTyping(basis, chosen)
  const ready = complete && (!typing || typed.trim() === snap.name)
  const unknown = complete && chosen !== null && chosen.n === null

  const label =
    choice === 'newest' && newest
      ? armOf
        ? copy.act.rollback.confirmStopExperiment(armOf.name)
        : copy.act.rollback.confirmNewest(releaseName(newest))
      : choice === 'specific' && picked
        ? copy.act.rollback.confirmTo(releaseName(picked))
        : choice === 'store'
          ? copy.act.rollback.confirmStore
          : copy.act.rollback.title

  const go = () => {
    if (!ready || choice === null) return
    // The experiments the server ended, for the toast (`to` and `embedded` answer with them).
    let ended: string[] = []
    // Stopping the newest names its release: a release published while the dialog is open is not the one stopped. An
    // experiment's arm goes through End, which stops every arm whatever its state, so it needs no such check.
    const request =
      choice === 'newest'
        ? armOf
          ? () => experimentWrites.end(armOf.id, { none: true, rollback: true }).then(() => undefined)
          : () => writes.patch(newest!.id, { enabled: false }).then(() => undefined)
        : async () => {
            const answer = await writes.rollback(choice === 'store' ? { embedded: true } : { to: picked!.id })
            ended = answer.endedExperiments.map((e) => e.name)
          }
    const after = () => {
      const base =
        choice === 'newest'
          ? armOf
            ? copy.toast.experimentRolledBack(armOf.name)
            : copy.toast.stoppedId(releaseName(newest!))
          : choice === 'store'
            ? copy.toast.rolledBackToStore
            : copy.toast.rolledBackTo(releaseName(picked!))
      toast.show(ended.length > 0 ? `${base} ${copy.toast.endedExperiments(ended)}` : base)
    }
    void run(request, after, () => writes.reload(choice === 'newest' && !armOf ? newest!.id : undefined))
  }

  const row = (value: Choice, title: ReactNode, lines: ReactNode[], extra?: ReactNode, disabled?: boolean) => (
    <label
      key={value}
      htmlFor={`rollback-${value}`}
      data-state={choice === value ? 'checked' : 'unchecked'}
      className={cn(
        'flex min-h-14 cursor-default items-start gap-3 rounded-6 border px-3 py-2.5',
        choice === value ? 'border-primary bg-selected' : 'border-border hover:bg-hover-raised',
        disabled && 'cursor-not-allowed',
      )}
    >
      <RadioGroupItem id={`rollback-${value}`} value={value} disabled={disabled || busy} className="mt-0.5" />
      <span className="min-w-0 flex-1">
        <span className="t-body block font-medium">{title}</span>
        {lines.map((line, index) => (
          <span key={index} className="t-secondary block">
            {line}
          </span>
        ))}
        {extra}
      </span>
    </label>
  )

  const newestLines =
    estimates.newest?.n === null
      ? [copy.act.noCount(day(basis))]
      : [copy.act.rollback.aboutDevices(estimates.newest?.n ?? 0)]
  // The releases this choice stops that are on a ramp: each ramp ends at the next check.
  const stopped =
    choice === 'newest' && newest && !armOf
      ? [newest]
      : choice === 'newest' && armOf
        ? basis.releases.filter((r) => r.enabled && armOf.arms.some((a) => a.releaseId === r.id))
        : choice === 'specific' && picked
          ? newerEnabled(basis, picked)
          : choice === 'store'
            ? basis.releases.filter((r) => r.enabled)
            : []
  const ramped = stopped.filter((r) => isCurrent(r.ramp)).map((r) => releaseName(r))
  const endsLine = (names: Experiment[]) =>
    names.length > 0 ? [copy.act.rollback.endsExperiments(names.map((e) => e.name))] : []
  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onCancel()}
      title={copy.act.rollback.title}
      target={[
        snap.name,
        <span key="now">{`${copy.act.rollback.nowLabel} ${newest ? idWithLabel(newest.id, newest.label) : ''}`}</span>,
      ]}
      size="lg"
      kind="dialog"
      cancelBottom
      busy={busy}
      typed={typed !== ''}
      failure={failure}
      described={false}
      confirm={{
        label: confirmLabel(failure, label),
        busyLabel: copy.act.rollback.busy,
        variant: 'danger-solid',
        disabled: !ready,
        tooltip: !complete ? copy.act.rollback.chooseFirst : ready ? undefined : copy.act.typeFirst(snap.name),
        onClick: go,
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <RadioGroup
        value={choice ?? ''}
        onValueChange={(next) => {
          setChoice(next as Choice)
          setTyped('')
          clear()
        }}
        aria-label={copy.act.rollback.group}
        className="gap-2"
      >
        {newest
          ? row(
              'newest',
              armOf ? (
                <span data-slot="stop-experiment">
                  {copy.act.rollback.stopExperiment(armOf.name, armNames.join(', '))}
                </span>
              ) : (
                <>
                  {copy.act.rollback.newest} (<span className="mono">{idWithLabel(newest.id, newest.label)}</span>)
                </>
              ),
              armOf
                ? [
                    ...newestLines,
                    copy.act.rollback.stopExperimentLine(
                      nameList(armNames),
                      armOf.name,
                      outsideName(outside ? { releaseId: outside.id, label: outside.label } : null),
                    ),
                  ]
                : [...newestLines, copy.act.rollback.newestLine],
            )
          : null}
        {row(
          'specific',
          copy.act.rollback.specific,
          [
            picked
              ? estimates.specific?.n === null
                ? copy.act.noCountMany(day(basis))
                : copy.act.rollback.aboutDevicesTo(estimates.specific?.n ?? 0)
              : copy.act.rollback.specificLine,
            ...endsLine(endsTo),
          ],
          choice === 'specific' ? (
            <NativeSelect
              aria-label={copy.act.rollback.specificPicked}
              value={pick}
              disabled={busy}
              onChange={(event) => {
                setPick(event.target.value)
                setTyped('')
                clear()
              }}
              className="mt-2"
            >
              <option value="">{copy.act.rollback.choose}</option>
              {older.map((r) => (
                <option key={r.id} value={r.id}>
                  {idWithLabel(r.id, r.label)}
                  {r.message ? ` · ${r.message}` : ''}
                </option>
              ))}
            </NativeSelect>
          ) : undefined,
          older.length === 0,
        )}
        {row('store', copy.act.rollback.store, [
          estimates.store.n === null
            ? copy.act.noCountMany(day(basis))
            : copy.act.rollback.storeLine(estimates.store.n),
          ...endsLine(endsStore),
        ])}
      </RadioGroup>
      {unknown ? null : <p className="t-secondary mt-3">{copy.act.footnote(day(basis))}</p>}
      {ramped.length > 0 ? (
        <p className="t-secondary mt-2">
          {ramped.length === 1 ? copy.act.ramp.ends(ramped[0]!) : copy.act.ramp.endsMany(ramped)}
        </p>
      ) : null}
      {typing || unknown ? (
        <TypeToConfirm name={snap.name} value={typed} onChange={setTyped} onEnter={go} disabled={busy} />
      ) : null}
    </ActionLayer>
  )
}
