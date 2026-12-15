import {
  CircleX,
  Copy,
  Ellipsis,
  Pause,
  Pencil,
  Play,
  Route,
  ScanSearch,
  Square,
  TrendingUp,
  Undo2,
  type LucideIcon,
} from 'lucide-react'
import { Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ReleaseListItem, ReleaseResponse } from 'torq-protocol'
import { ActionBar } from '@/components/action-bar'
import { Icon } from '@/components/icon'
import { LazyBoundary, retryableLazy } from '@/components/lazy-boundary'
import { DialogLoadFailed } from '@/components/notices'
import type { LayerProps, Snapshot } from '@/components/release-actions/dialogs'
import type { SymbolicateTarget } from '@/components/symbolicate-dialog'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHandle, SheetTitle } from '@/components/ui/sheet'
import { DialogTarget } from '@/components/ui/dialog'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { useExperiments, useMe, useReleases, type ChannelKey } from '@/lib/api'
import { actionsFor, barFor, type ActionId } from '@/lib/actions'
import { basisOf, type Basis } from '@/lib/estimates'
import { runningArmOf } from '@/lib/experiments'
import { livingRamp } from '@/lib/ramp-state'
import { idWithLabel } from '@/lib/format'
import { useIdleLoad } from '@/lib/idle-load'
import { useOnline } from '@/lib/online'
import { useIsPhone } from '@/lib/platform'
import { toast } from '@/lib/toast'
import { motion } from '@/motion.generated'

/** The dialogs load after the page, when it goes idle (`useIdleLoad`), to keep the first load under the size budget. */
const loadDialogs = () => import('@/components/release-actions/dialogs')
const RaiseDialog = retryableLazy(() => loadDialogs().then((m) => ({ default: m.RaiseDialog })))
const PauseDialog = retryableLazy(() => loadDialogs().then((m) => ({ default: m.PauseDialog })))
const UnpauseDialog = retryableLazy(() => loadDialogs().then((m) => ({ default: m.UnpauseDialog })))
const EnableDialog = retryableLazy(() => loadDialogs().then((m) => ({ default: m.EnableDialog })))
const StopDialog = retryableLazy(() => loadDialogs().then((m) => ({ default: m.StopDialog })))
const RollbackDialog = retryableLazy(() => loadDialogs().then((m) => ({ default: m.RollbackDialog })))
const loadRampDialogs = () => import('@/components/release-actions/ramp-dialogs')
const SetupRampDialog = retryableLazy(() => loadRampDialogs().then((m) => ({ default: m.SetupRampDialog })))
const CancelRampDialog = retryableLazy(() => loadRampDialogs().then((m) => ({ default: m.CancelRampDialog })))
const ResumeRampDialog = retryableLazy(() => loadRampDialogs().then((m) => ({ default: m.ResumeRampDialog })))

// The stack dialog is a layer of its own: it opens from the `…` menu, belongs to no state, and a viewer can use it.
const loadSymbolicate = () => import('@/components/symbolicate-dialog')
const SymbolicateDialog = retryableLazy(() => loadSymbolicate().then((m) => ({ default: m.SymbolicateDialog })))

const ICONS: Record<ActionId, LucideIcon> = {
  stop: Square,
  pause: Pause,
  raise: TrendingUp,
  unpause: Play,
  enable: Play,
  rollback: Undo2,
  copy: Copy,
  'ramp-setup': Route,
  'ramp-edit': Pencil,
  'ramp-cancel': CircleX,
  'ramp-resume': Play,
}

type Layer = { kind: Exclude<ActionId, 'copy'>; from: string; snap: Snapshot }

/** The sticky top bar's height. Anything under it is out of sight. */
const TOP_BAR = 48

/**
 * The control that opened a layer, by its `data-action`: the one the member can see, if it still exists. The page has
 * the header's button and, once the header has scrolled away, the bar's: the one in the viewport wins.
 */
function opener(from: string): HTMLElement | null {
  const shown = [...document.querySelectorAll<HTMLElement>(`[data-action="${from}"]`)].filter(
    (el) => el.getClientRects().length > 0,
  )
  const inView = (el: HTMLElement) => {
    const box = el.getBoundingClientRect()
    return box.bottom > TOP_BAR && box.top < window.innerHeight
  }
  return shown.find(inView) ?? shown[0] ?? null
}

/**
 * After a layer closes, focus goes back to the control that opened it. If that control no longer exists (Pause on a
 * release that is now paused), it goes to the page's heading.
 */
function restoreFocus(from: string): void {
  const target = opener(from)
  if (target) target.focus({ preventScroll: true })
  else document.getElementById('page-title')?.focus({ preventScroll: true })
}

/**
 * Everything the release page needs for its actions: the buttons in the header, the phone ActionBar, and the layers
 * (the `Actions…` sheet, and each dialog or sheet). Nothing changes on screen until the server answers.
 */
export function useReleaseActions(data: ReleaseResponse | undefined) {
  const channel: ChannelKey = {
    appId: data?.release.appId ?? '',
    platform: data?.release.platform ?? '',
    channel: data?.release.channel ?? '',
  }
  const releases = useReleases(channel, data !== undefined)
  const experiments = useExperiments(channel, data?.release.experimentId != null)
  const me = useMe()
  const online = useOnline()
  const phone = useIsPhone()
  const basis = basisOf(releases.data)
  const role = me.data?.member?.role ?? 'owner'
  const allowed = role !== 'viewer'

  useIdleLoad(loadDialogs)
  useIdleLoad(loadRampDialogs)
  useIdleLoad(loadSymbolicate)
  const [layer, setLayer] = useState<Layer | null>(null)
  const [sheet, setSheet] = useState(false)
  // A sheet belongs to the phone layout: leaving it (a window made wider) closes the sheet, so it can't open later.
  useEffect(() => {
    if (!phone) setSheet(false)
  }, [phone])
  // A toast that offers `Unpause…` is for this page: it goes when the member leaves it.
  const tracked = useRef<(string | number)[]>([])
  useEffect(
    () => () => {
      for (const id of tracked.current) toast.dismiss(id)
    },
    [],
  )
  const [count, setCount] = useState(0)
  const [stack, setStack] = useState<{ release: SymbolicateTarget; hasMap: boolean; open: boolean } | null>(null)
  const shown = useRef<Layer | null>(null)
  if (layer) shown.current = layer

  const latest = useRef({ data, basis, channel })
  latest.current = { data, basis, channel }

  const snapshot = useCallback((): Snapshot | null => {
    const { data, basis, channel } = latest.current
    if (!data || !basis) return null
    const release = data.release
    const item: ReleaseListItem = basis.releases.find((r) => r.id === release.id) ?? {
      ...release,
      summary: data.summary,
      openAlert: data.openAlert,
    }
    return {
      channel,
      name: `${release.platform}/${release.channel}`,
      basis,
      item: { ...item, ...release, summary: data.summary },
      alert: data.openAlert,
    }
  }, [])

  const open = useCallback(
    (kind: Exclude<ActionId, 'copy'>, from: string) => {
      const snap = snapshot()
      if (!snap) return
      setCount((n) => n + 1)
      setSheet(false)
      setLayer({ kind, from, snap })
    },
    [snapshot],
  )
  // A menu that opened a layer leaves focus to it; one that was only dismissed gives focus back to its button.
  const chose = useRef(false)

  const copyId = () => {
    const id = latest.current.data?.release.id
    if (!id) return
    navigator.clipboard
      .writeText(id)
      .then(() => toast.show(copy.toast.copied))
      .catch(() => toast.error(copy.errors.copyFailed))
  }

  const openStack = () => {
    const release = latest.current.data?.release
    if (!release) return
    chose.current = true
    setCount((n) => n + 1)
    setStack({
      release: { id: release.id, label: release.label, platform: release.platform, channel: release.channel },
      hasMap: latest.current.data?.sourceMap != null,
      open: true,
    })
  }

  const run = (id: ActionId, from: string) => (id === 'copy' ? copyId() : open(id, from))

  const set = data
    ? actionsFor(data.release, {
        alert: data.openAlert !== null,
        canRollBack: basis !== null && basis.releases.some((r) => r.enabled && r.id !== data.release.id),
        // A ramp the next check will end (a stopped release, a held one made live) offers no ramp actions.
        ramp: livingRamp(data.release.ramp, data.release),
        // An arm's percent is its experiment's. While the experiments load, an arm is taken to be running.
        arm: data.release.experimentId
          ? experiments.data
            ? runningArmOf(data.release, experiments.data.experiments) !== null
            : !experiments.isError
          : false,
      })
    : null

  const reason = (id: Exclude<ActionId, 'copy'>): string | undefined =>
    !online ? copy.act.offlineTip : !allowed ? copy.act.roleTip[id] : undefined
  /** One line for the sheet and the bar, where a tooltip doesn't exist: why every action is off. */
  const note = !online ? copy.act.offlineTip : !allowed ? copy.act.roleSheet : undefined
  const blocked = (id: ActionId) => id !== 'copy' && (!online || !allowed || basis === null)
  /** Under `Unpause rollout…` of a held ramp: unpausing ends the ramp. */
  const hint = (id: ActionId): string | undefined =>
    id === 'unpause' && data?.release.ramp?.state === 'held' ? copy.act.ramp.unpauseHint : undefined

  // ---- The header's buttons (from 640 px) ----
  const headerRef = useRef<HTMLDivElement | null>(null)
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const node = headerRef.current
    if (!node || typeof IntersectionObserver === 'undefined') return
    // The sticky top bar covers the first 48 px, so the header counts as gone once it is under it.
    const watch = new IntersectionObserver(
      ([entry]) => {
        // Scrolled out through the top: the bar takes over.
        setScrolled(entry !== undefined && !entry.isIntersecting && entry.boundingClientRect.top < TOP_BAR)
      },
      { rootMargin: `-${TOP_BAR}px 0px 0px 0px` },
    )
    watch.observe(node)
    return () => watch.disconnect()
  }, [set === null])

  const menuItem = (id: ActionId, from: string, onChosen?: () => void) => (
    <Tooltip key={id} content={id === 'copy' ? undefined : reason(id)} side="left">
      <DropdownMenuItem
        data-action-item={id}
        aria-disabled={blocked(id) || undefined}
        onSelect={(event) => {
          if (blocked(id)) return event.preventDefault()
          chose.current = id !== 'copy'
          onChosen?.()
          run(id, from)
        }}
        className={blocked(id) ? 'text-disabled [&>svg]:text-disabled' : undefined}
      >
        <Icon icon={ICONS[id]} />
        {hint(id) ? (
          <span className="flex min-w-0 flex-col">
            {copy.act.labels[id]}
            <span className="t-secondary font-normal">{hint(id)}</span>
          </span>
        ) : (
          copy.act.labels[id]
        )}
      </DropdownMenuItem>
    </Tooltip>
  )

  const stackItem = (
    <DropdownMenuItem key="symbolicate" data-action-item="symbolicate" onSelect={openStack}>
      <Icon icon={ScanSearch} />
      {copy.symbolicate.menu}
    </DropdownMenuItem>
  )

  const moreMenu = (ids: ActionId[], extraProps: Record<string, string | undefined> = {}) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="secondary"
          size="icon"
          aria-label={copy.act.more}
          data-action="more"
          className="size-8 coarse:size-12"
          {...extraProps}
        >
          <Icon icon={Ellipsis} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          if (!chose.current) return
          chose.current = false
          event.preventDefault()
        }}
      >
        {ids.flatMap((id) =>
          // Before the tail: `Roll back…` and `Copy release id` stay last.
          id === 'rollback' || (id === 'copy' && !ids.includes('rollback'))
            ? [stackItem, menuItem(id, 'more')]
            : [menuItem(id, 'more')],
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )

  /** The row's buttons and the `…` menu: in the header, and in the bar once the header has scrolled away. */
  const rowButtons = (current: NonNullable<typeof set>): ReactNode => (
    <>
      {current.row.map((id) => (
        <Tooltip key={id} content={id === 'copy' ? undefined : reason(id)}>
          <Button
            variant={current.primary === id ? 'primary' : 'secondary'}
            disabled={blocked(id)}
            data-action={id}
            onClick={() => run(id, id)}
          >
            {copy.act.labels[id]}
          </Button>
        </Tooltip>
      ))}
      {moreMenu(current.menu)}
    </>
  )

  const header: ReactNode =
    set && data ? (
      <div ref={headerRef} className="flex items-center gap-2 max-sm:hidden" data-slot="release-actions">
        {rowButtons(set)}
      </div>
    ) : null

  // ---- The phone's ActionBar ----
  const bar = set ? barFor(set) : null
  const barButton: ReactNode =
    bar && data ? (
      <ActionBar
        label={bar.button === 'actions' ? copy.act.actions : copy.act.labels[bar.button]}
        actionKey={bar.button}
        actionId={bar.button}
        variant={bar.button === 'actions' ? 'secondary' : 'primary'}
        disabled={bar.button !== 'actions' && blocked(bar.button)}
        reason={bar.button !== 'actions' ? note : undefined}
        wide={set ? rowButtons(set) : undefined}
        scrolled={scrolled}
        onPress={() => (bar.button === 'actions' ? setSheet(true) : run(bar.button, bar.button))}
        secondary={bar.more.length > 0 ? moreMenu(bar.more, { 'data-bar-more': '' }) : undefined}
      />
    ) : null

  // ---- The layers ----
  const common = (current: Layer): LayerProps => ({
    snap: current.snap,
    open: layer !== null && layer.kind === current.kind,
    onCancel: () => setLayer(null),
    onDone: (after) => {
      setLayer(null)
      // The toast enters as the exit ends.
      window.setTimeout(after, motion.durSlowExit)
    },
    onConflict: () => setLayer(null),
    onCloseAutoFocus: (event) => {
      event.preventDefault()
      restoreFocus(current.from)
    },
    onUnpause: (snap) => {
      setCount((n) => n + 1)
      setSheet(false)
      setLayer({ kind: 'unpause', from: 'toast', snap })
    },
    track: (id) => {
      tracked.current.push(id)
    },
  })

  const current = shown.current
  const dialogs: Record<Layer['kind'], (props: LayerProps) => ReactNode> = {
    raise: (props) => <RaiseDialog {...props} />,
    pause: (props) => <PauseDialog {...props} />,
    unpause: (props) => <UnpauseDialog {...props} />,
    enable: (props) => <EnableDialog {...props} />,
    stop: (props) => <StopDialog {...props} />,
    rollback: (props) => <RollbackDialog {...props} />,
    'ramp-setup': (props) => <SetupRampDialog {...props} mode="start" />,
    'ramp-edit': (props) => <SetupRampDialog {...props} mode="edit" />,
    'ramp-cancel': (props) => <CancelRampDialog {...props} />,
    'ramp-resume': (props) => <ResumeRampDialog {...props} />,
  }

  const layers: ReactNode = (
    <>
      {bar && bar.sheet.length > 0 && data ? (
        <ActionsSheet
          open={sheet && phone}
          onOpenChange={setSheet}
          target={[
            idWithLabel(data.release.id, data.release.label),
            `${data.release.platform}/${data.release.channel}`,
          ]}
          ids={bar.sheet}
          note={note}
          blocked={blocked}
          hint={hint}
          onChoose={(id) => run(id, 'actions')}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (layer === null) restoreFocus('actions')
          }}
        />
      ) : null}
      {current ? (
        <LazyBoundary key={count} fallback={(retry) => <DialogLoadFailed retry={retry} />}>
          <Suspense fallback={null}>
            <div>{dialogs[current.kind](common(current))}</div>
          </Suspense>
        </LazyBoundary>
      ) : null}
      {stack ? (
        <LazyBoundary key={`stack-${count}`} fallback={(retry) => <DialogLoadFailed retry={retry} />}>
          <Suspense fallback={null}>
            <SymbolicateDialog
              release={stack.release}
              hasMap={stack.hasMap}
              open={stack.open}
              onClose={() => setStack({ ...stack, open: false })}
              onCloseAutoFocus={(event) => {
                event.preventDefault()
                restoreFocus('more')
              }}
            />
          </Suspense>
        </LazyBoundary>
      ) : null}
    </>
  )

  return { header, bar: barButton, layers, set, open, basis: basis as Basis | null }
}

/**
 * The `Actions…` sheet: the allowed actions as 48 px rows, and `Cancel` in the ActionBar's box. When the actions are
 * off (a viewer, or no network) one muted line says why, and each row points at it.
 */
function ActionsSheet({
  open,
  onOpenChange,
  target,
  ids,
  note,
  blocked,
  hint,
  onChoose,
  onCloseAutoFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  target: string[]
  ids: ActionId[]
  note: string | undefined
  blocked: (id: ActionId) => boolean
  hint: (id: ActionId) => string | undefined
  onChoose: (id: ActionId) => void
  onCloseAutoFocus: (event: Event) => void
}) {
  useEffect(() => {
    if (!open) return
    document.documentElement.setAttribute('data-layer', '')
    return () => document.documentElement.removeAttribute('data-layer')
  }, [open])
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        onOpenChange={onOpenChange}
        aria-describedby="actions-sheet-text"
        className="pb-[max(8px,env(safe-area-inset-bottom))]"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <SheetHandle />
        <SheetTitle>{copy.act.actionsTitle}</SheetTitle>
        <DialogTarget parts={target} />
        <SheetDescription id="actions-sheet-text" className="sr-only">
          {copy.act.actionsBar}
        </SheetDescription>
        <div role="group" aria-label={copy.act.actionsTitle} className="mt-3 -mx-2 grid">
          {ids.map((id) => (
            <button
              key={id}
              type="button"
              aria-disabled={blocked(id) || undefined}
              aria-describedby={blocked(id) && note ? 'actions-sheet-reason' : undefined}
              data-action-item={id}
              onClick={() => {
                if (blocked(id)) return
                onChoose(id)
              }}
              className="flex h-12 items-center gap-3 rounded-6 px-2 text-left text-[15px] leading-5 font-medium text-foreground active:bg-accent aria-disabled:text-disabled"
            >
              <span className="text-muted-foreground">
                <Icon icon={ICONS[id]} />
              </span>
              {hint(id) ? (
                <span className="flex min-w-0 flex-col">
                  {copy.act.labels[id]}
                  <span className="t-secondary font-normal">{hint(id)}</span>
                </span>
              ) : (
                copy.act.labels[id]
              )}
            </button>
          ))}
        </div>
        {note ? (
          <p id="actions-sheet-reason" className="t-secondary mt-3">
            {note}
          </p>
        ) : null}
        <SheetFooter className="mt-4 gap-3">
          <Button variant="ghost" size="lg" onClick={() => onOpenChange(false)}>
            {copy.actions.cancel}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}

/** The channel page's `Roll back…`: a secondary button that opens the Roll back dialog for the whole channel. */
export function ChannelRollback({ channel }: { channel: ChannelKey }) {
  const releases = useReleases(channel)
  const me = useMe()
  const online = useOnline()
  const basis = basisOf(releases.data)
  const allowed = (me.data?.member?.role ?? 'owner') !== 'viewer'
  useIdleLoad(loadDialogs)
  const [open, setOpen] = useState(false)
  const [count, setCount] = useState(0)
  const snap = useRef<Snapshot | null>(null)
  const hasEnabled = basis !== null && basis.releases.some((r) => r.enabled)
  // The button's box is held while the releases load, so it doesn't push the header when it arrives.
  if (basis === null && releases.isPending)
    return <span aria-hidden="true" className="inline-block h-8 w-24 coarse:h-11" />
  // With no enabled release there is nothing to roll back, so the button doesn't apply and is hidden.
  if (!basis || !hasEnabled) return null
  const reason = !online ? copy.act.offlineTip : !allowed ? copy.act.roleTip.rollback : undefined
  const disabled = !online || !allowed
  return (
    <>
      <Tooltip content={reason}>
        <Button
          data-action="rollback"
          disabled={disabled}
          onClick={() => {
            if (!basis) return
            snap.current = { channel, name: `${channel.platform}/${channel.channel}`, basis, item: null, alert: null }
            setCount((n) => n + 1)
            setOpen(true)
          }}
        >
          {copy.act.labels.rollback}
        </Button>
      </Tooltip>
      {snap.current ? (
        <LazyBoundary key={count} fallback={(retry) => <DialogLoadFailed retry={retry} />}>
          <Suspense fallback={null}>
            <RollbackDialog
              snap={snap.current}
              open={open}
              onCancel={() => setOpen(false)}
              onDone={(after) => {
                setOpen(false)
                window.setTimeout(after, motion.durSlowExit)
              }}
              onConflict={() => setOpen(false)}
              onCloseAutoFocus={(event) => {
                event.preventDefault()
                restoreFocus('rollback')
              }}
              onUnpause={() => undefined}
              track={() => undefined}
            />
          </Suspense>
        </LazyBoundary>
      ) : null}
    </>
  )
}
