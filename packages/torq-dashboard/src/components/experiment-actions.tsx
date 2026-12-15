import { Suspense, useRef, useState, type ReactNode } from 'react'
import type { Experiment } from 'torq-protocol'
import type { ExperimentLayerProps } from '@/components/experiment-dialogs'
import { LazyBoundary, retryableLazy } from '@/components/lazy-boundary'
import { DialogLoadFailed } from '@/components/notices'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { useMe, useReleases, type ChannelKey } from '@/lib/api'
import { useIdleLoad } from '@/lib/idle-load'
import { useOnline } from '@/lib/online'
import { motion } from '@/motion.generated'

/** The dialogs and their form rules load after the page, when it goes idle (`useIdleLoad`), as the release dialogs do. */
const loadDialogs = () => import('@/components/experiment-dialogs')
const StartExperimentDialog = retryableLazy(() => loadDialogs().then((m) => ({ default: m.StartExperimentDialog })))
const RaiseExperimentDialog = retryableLazy(() => loadDialogs().then((m) => ({ default: m.RaiseExperimentDialog })))
const EndExperimentDialog = retryableLazy(() => loadDialogs().then((m) => ({ default: m.EndExperimentDialog })))

/** Focus goes back to the control that opened a layer: the one the member can see, else the page's heading. */
function restoreFocus(from: string): void {
  const shown = [...document.querySelectorAll<HTMLElement>(`[data-action="${from}"]`)].filter(
    (el) => el.getClientRects().length > 0,
  )
  const target = shown[0]
  if (target) target.focus({ preventScroll: true })
  else document.getElementById('page-title')?.focus({ preventScroll: true })
}

/** One layer's open state. The dialog is remounted each time it opens, so it starts from nothing. */
function useLayer(from: string) {
  useIdleLoad(loadDialogs)
  const [open, setOpen] = useState(false)
  const [count, setCount] = useState(0)
  const props: ExperimentLayerProps = {
    open,
    onClose: () => setOpen(false),
    onDone: (after) => {
      setOpen(false)
      // The toast enters as the exit ends.
      window.setTimeout(after, motion.durSlowExit)
    },
    onConflict: () => setOpen(false),
    onCloseAutoFocus: (event) => {
      event.preventDefault()
      restoreFocus(from)
    },
  }
  return {
    props,
    mounted: count > 0,
    key: count,
    show: () => {
      setCount((n) => n + 1)
      setOpen(true)
    },
  }
}

/** Whether the member may act, and the sentence for the tooltip of a button that is off. */
function useMay(roleTip: string): { disabled: boolean; reason: string | undefined } {
  const me = useMe()
  const online = useOnline()
  const allowed = (me.data?.member?.role ?? 'owner') !== 'viewer'
  return { disabled: !online || !allowed, reason: !online ? copy.act.offlineTip : !allowed ? roleTip : undefined }
}

/**
 * The channel page's `Start experiment…`: a secondary button that opens the Start dialog. The page shows it in the header
 * from 640 px and under the header on a phone, where the header has no room for a second button.
 */
export function StartExperiment({ channel, className }: { channel: ChannelKey; className?: string }) {
  const releases = useReleases(channel)
  const may = useMay(copy.experiment.roleTip)
  const layer = useLayer('start-experiment')
  // The list at the moment the dialog opened: a release published while it is open doesn't change its rows.
  const snap = useRef(releases.data?.releases ?? [])
  // No releases at all: the channel's empty state has the one action, `torq publish`.
  if (!releases.data || !releases.data.releases.some((r) => !r.summary.embedded)) return null
  return (
    <>
      <Tooltip content={may.reason}>
        <Button
          variant="secondary"
          className={className}
          data-action="start-experiment"
          disabled={may.disabled}
          onClick={() => {
            snap.current = releases.data?.releases ?? []
            layer.show()
          }}
        >
          {copy.experiment.startAction}
        </Button>
      </Tooltip>
      {layer.mounted ? (
        <LazyBoundary key={layer.key} fallback={(retry) => <DialogLoadFailed retry={retry} />}>
          <Suspense fallback={null}>
            <div>
              <StartExperimentDialog {...layer.props} channel={channel} releases={snap.current} />
            </div>
          </Suspense>
        </LazyBoundary>
      ) : null}
    </>
  )
}

/**
 * `Raise…` and `End experiment…` for a running experiment. `buttons` is what the page puts in its header (and again
 * under the title on a phone); `layers` goes in once.
 */
export function useExperimentActions(
  experiment: Experiment | undefined,
  channel: ChannelKey,
  outside: string,
): { buttons: ReactNode; layers: ReactNode } {
  const may = useMay(copy.experiment.roleTip)
  const raise = useLayer('raise-experiment')
  const end = useLayer('end-experiment')
  const frozen = useRef<Experiment | null>(null)
  if (!experiment) return { buttons: null, layers: null }
  const open = (layer: typeof raise) => () => {
    frozen.current = experiment
    layer.show()
  }
  // An ended experiment has no buttons, but a dialog that is leaving after its End stays until its exit has run.
  const buttons =
    experiment.state !== 'running' ? null : (
      <>
        <Tooltip content={may.reason}>
          <Button variant="secondary" data-action="raise-experiment" disabled={may.disabled} onClick={open(raise)}>
            {copy.experiment.raise.label}
          </Button>
        </Tooltip>
        <Tooltip content={may.reason}>
          <Button variant="secondary" data-action="end-experiment" disabled={may.disabled} onClick={open(end)}>
            {copy.experiment.end.label}
          </Button>
        </Tooltip>
      </>
    )
  // Each dialog reads the experiment as it was when it opened: it doesn't change under the member's hands.
  const shown = frozen.current ?? experiment
  const layers = (
    <LazyBoundary key={`${raise.key}-${end.key}`} fallback={(retry) => <DialogLoadFailed retry={retry} />}>
      <Suspense fallback={null}>
        {raise.mounted ? (
          <div key={raise.key}>
            <RaiseExperimentDialog {...raise.props} channel={channel} experiment={shown} />
          </div>
        ) : null}
        {end.mounted ? (
          <div key={end.key}>
            <EndExperimentDialog {...end.props} channel={channel} experiment={shown} outside={outside} />
          </div>
        ) : null}
      </Suspense>
    </LazyBoundary>
  )
  return { buttons, layers }
}
