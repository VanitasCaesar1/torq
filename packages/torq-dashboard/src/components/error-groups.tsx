import { ChevronDown, ChevronRight, Ellipsis, Trash2, ScanSearch } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ErrorGroup } from 'torq-protocol'
import { CommandChip } from '@/components/command-chip'
import { Icon } from '@/components/icon'
import { Link } from '@/components/link'
import { PanelError } from '@/components/notices'
import { Panel } from '@/components/panel'
import { Region } from '@/components/region'
import { ActionLayer, Estimate } from '@/components/release-actions/layer'
import { Bar } from '@/components/skeletons'
import { SymbolicateDialog } from '@/components/symbolicate-dialog'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Empty } from '@/components/ui/empty'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { useErrors, useMe } from '@/lib/api'
import { detailLine, sampleText, topText, useClearErrors } from '@/lib/error-groups'
import { idWithLabel, releaseName } from '@/lib/format'
import { useLayers } from '@/lib/layers'
import { useOnline } from '@/lib/online'
import { reason } from '@/lib/reason'
import { loadSourceMap, positionsOf, type LoadedMap } from '@/lib/source-map'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'

const words = copy.errorGroups

/** The release a section is about. */
export interface ErrorsRelease {
  id: string
  label: number | null
  platform: string
  channel: string
}

type MapState = { state: 'none' } | { state: 'loading' } | { state: 'ready'; map: LoadedMap } | { state: 'failed' }

/**
 * The release's map, once the page has the groups and the release has one. While it loads, rows show bytecode offsets
 * and the map's arrival changes only their text. A failed load is forgotten by `loadSourceMap`, so `retry` asks again.
 */
function useMapFor(releaseId: string, hasMap: boolean): MapState & { retry: () => void } {
  const [state, setState] = useState<MapState>(hasMap ? { state: 'loading' } : { state: 'none' })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!hasMap) return setState({ state: 'none' })
    let current = true
    setState({ state: 'loading' })
    loadSourceMap(releaseId).then(
      (map) => current && setState({ state: 'ready', map }),
      () => current && setState({ state: 'failed' }),
    )
    return () => {
      current = false
    }
  }, [releaseId, hasMap, attempt])
  return { ...state, retry: () => setAttempt((n) => n + 1) }
}

const positionsFor = (map: MapState, offsets: readonly number[]) =>
  map.state === 'ready' ? positionsOf(map.map, offsets) : []

/** A row's two lines: where the error was thrown, then its counts and days. */
function RowText({ group, map, preview }: { group: ErrorGroup; map: MapState; preview?: boolean }) {
  const top = useMemo(() => positionsFor(map, [group.top])[0], [map, group.top])
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className={cn('mono min-w-0 truncate-1 font-medium', preview && 'text-muted-foreground')}>
        {topText(group.top, top)}
      </span>
      <span className="t-secondary num min-w-0 truncate-1">{detailLine(group)}</span>
    </span>
  )
}

/** One group, 56 px high. Its disclosure shows the sample, symbolicated, and Copy copies it as text. */
function GroupRow({ group, map }: { group: ErrorGroup; map: MapState }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const text = useMemo(
    () => (open ? sampleText(group.sample, positionsFor(map, group.sample)) : ''),
    [open, map, group.sample],
  )
  const onCopy = () =>
    void navigator.clipboard
      .writeText(text)
      .then(() => toast.show(copy.toast.copied))
      .catch(() => toast.error(copy.errors.copyFailed))
  return (
    <li data-slot="error-group">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-14 w-full items-center gap-2 px-4 py-2 text-left hover:bg-accent"
      >
        <span className="flex-none text-muted-foreground">
          <Icon icon={open ? ChevronDown : ChevronRight} size={14} />
        </span>
        <RowText group={group} map={map} />
      </button>
      {open ? (
        <div id={id} className="flex flex-col gap-2 px-4 pb-3 pl-10">
          <pre
            tabIndex={0}
            aria-label={words.frames}
            data-slot="error-sample"
            className="mono max-h-48 overflow-auto rounded-6 border border-border bg-muted p-3 text-[13px] leading-5"
          >
            {text}
          </pre>
          <div>
            <Button size="sm" onClick={onCopy}>
              {copy.actions.copy}
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  )
}

/** A group as a link to its release, for the inbox: no disclosure, one press goes to the page that has the section. */
function LinkRow({ group, map, href }: { group: ErrorGroup; map: MapState; href: string }) {
  return (
    <li data-slot="error-group">
      <Link href={href} className="flex min-h-14 items-center gap-2 px-4 py-2 hover:bg-accent hover:no-underline">
        <RowText group={group} map={map} />
        <span className="flex-none text-muted-foreground">
          <Icon icon={ChevronRight} size={14} />
        </span>
      </Link>
    </li>
  )
}

const SKELETON_ROWS = 3

/** Rows of the same height as the real ones, so the groups' arrival moves nothing. */
function RowsSkeleton() {
  return (
    <ul aria-hidden="true" data-slot="errors-skeleton" className="divide-y divide-border">
      {Array.from({ length: SKELETON_ROWS }, (_, i) => (
        <li key={i}>
          <div className="flex h-14 flex-col justify-center gap-1.5 px-4 pl-10">
            <Bar width="34%" />
            <Bar width="52%" />
          </div>
        </li>
      ))}
    </ul>
  )
}

/** Two rows from the same row, faint: what will fill the place. */
function Preview() {
  const sample = (top: number, reports: number): ErrorGroup => ({
    key: [top],
    top,
    sample: [top],
    reports,
    failed: 0,
    err: 0,
    firstDay: '2026-12-09',
    lastDay: '2026-12-11',
  })
  const rows = [sample(3217, 214), sample(5640, 38)]
  return (
    <ul className="divide-y divide-border overflow-clip rounded-6 border border-border bg-card text-left opacity-60 [mask-image:linear-gradient(to_bottom,black_40%,transparent)]">
      {rows.map((group) => (
        <li key={group.top} className="flex min-h-14 items-center gap-2 px-4 py-2 pl-10">
          <RowText group={group} map={{ state: 'none' }} preview />
        </li>
      ))}
    </ul>
  )
}

/** The map's state above the rows: no map, or a map that wouldn't load. */
function MapNote({ release, map }: { release: ErrorsRelease; map: MapState & { retry: () => void } }) {
  if (map.state === 'none') {
    return (
      <p data-slot="no-source-map" className="t-secondary border-b border-border px-4 py-2.5">
        {words.noMap(releaseName(release))} <CommandChip command={words.noMapCommand} />
      </p>
    )
  }
  if (map.state === 'failed') {
    return (
      <p className="t-secondary flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2">
        <span>{words.mapFailed}</span>
        <Button size="sm" onClick={map.retry}>
          {copy.actions.tryAgain}
        </Button>
      </p>
    )
  }
  return null
}

/** Clear groups: one confirm that says what goes. The page waits for the server, then shows an empty section. */
function ClearDialog({
  release,
  count,
  open,
  onClose,
  onDone,
  onCloseAutoFocus,
}: {
  release: ErrorsRelease
  count: number
  open: boolean
  onClose: () => void
  onDone: (toast: () => void) => void
  onCloseAutoFocus: (event: Event) => void
}) {
  const clear = useClearErrors()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const sent = useRef(false)
  const submit = async () => {
    if (sent.current) return
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      const cleared = await clear(release.id)
      onDone(() => toast.show(words.clear.toast(cleared)))
    } catch (error) {
      sent.current = false
      setBusy(false)
      setFailure(`${words.clear.failed} ${reason(error)}`)
    }
  }
  return (
    <ActionLayer
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={words.clear.title}
      target={[idWithLabel(release.id, release.label), `${release.platform}/${release.channel}`]}
      busy={busy}
      failure={failure}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.clear.confirm,
        busyLabel: words.clear.busy,
        variant: 'danger',
        onClick: () => void submit(),
      }}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <Estimate>{words.clear.body(count, releaseName(release))}</Estimate>
    </ActionLayer>
  )
}

type Layer = { kind: 'clear' } | { kind: 'stack' }

/**
 * The release page's Errors section (error-reports.md, "Error groups in the console"): the title with "Symbolicate a
 * stack…" and a `…` menu holding Clear groups, a row for each group (most reports first), and the totals line. It
 * loads after the page has painted, so none of it is in the first screen's size.
 */
export function ErrorGroupsSection({
  release,
  hasMap,
  totalErrors,
}: {
  release: ErrorsRelease
  /** From the release's own answer, so the dialog knows at once. */
  hasMap: boolean
  /** The JavaScript errors `stats` holds for the release. */
  totalErrors: number
}) {
  const query = useErrors(release.id)
  const me = useMe()
  const online = useOnline()
  const owner = (me.data?.member?.role ?? 'owner') === 'owner'
  const layers = useLayers<Layer>()
  const menu = useRef<HTMLButtonElement | null>(null)
  const stackButton = useRef<HTMLButtonElement | null>(null)
  const chose = useRef(false)
  const groups = query.data?.groups
  const map = useMapFor(release.id, hasMap && groups !== undefined && groups.length > 0)
  const name = releaseName(release)

  const clearReason = !online
    ? copy.errors.offlineTooltip
    : !owner
      ? words.ownersOnly
      : groups?.length === 0
        ? words.nothingToClear
        : undefined
  const clearBlocked = clearReason !== undefined || groups === undefined

  const stack = () => layers.show({ kind: 'stack' }, stackButton.current ?? menu.current)
  const body = query.isPending ? null : query.isError ? (
    <PanelError
      what={copy.errors.what.errorGroups}
      error={query.error}
      onRetry={() => void query.refetch()}
      retrying={query.isFetching}
    />
  ) : groups && groups.length === 0 ? (
    <Empty
      picture={<Preview />}
      title={words.empty.title(name)}
      action={
        <Button onClick={stack} ref={stackButton}>
          {copy.symbolicate.menu}
        </Button>
      }
    >
      {words.empty.line(name)}
    </Empty>
  ) : (
    <>
      <MapNote release={release} map={map} />
      <ul aria-label={words.list} className="divide-y divide-border">
        {groups?.map((group) => (
          <GroupRow key={group.key.join('.')} group={group} map={map} />
        ))}
      </ul>
    </>
  )

  return (
    <section id="errors" className="mt-8">
      <div className="mb-3 flex min-h-8 items-center justify-between gap-3 coarse:min-h-11">
        <h2 className="t-section">{words.title}</h2>
        <div className="flex items-center gap-2">
          {groups && groups.length > 0 ? (
            <Button ref={stackButton} onClick={stack} className="max-sm:hidden">
              {copy.symbolicate.menu}
            </Button>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                ref={menu}
                variant="secondary"
                size="icon"
                aria-label={words.menu}
                data-action="errors-more"
                className="size-8 coarse:size-11"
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
              <DropdownMenuItem
                data-action-item="errors-symbolicate"
                className="sm:hidden"
                onSelect={() => {
                  chose.current = true
                  layers.show({ kind: 'stack' }, menu.current)
                }}
              >
                <Icon icon={ScanSearch} />
                {copy.symbolicate.menu}
              </DropdownMenuItem>
              <Tooltip content={clearReason} side="left">
                <DropdownMenuItem
                  variant="destructive"
                  data-action-item="errors-clear"
                  aria-disabled={clearBlocked || undefined}
                  className={clearBlocked ? 'text-disabled [&>svg]:text-disabled' : undefined}
                  onSelect={(event) => {
                    if (clearBlocked) return event.preventDefault()
                    chose.current = true
                    layers.show({ kind: 'clear' }, menu.current)
                  }}
                >
                  <Icon icon={Trash2} />
                  {words.clearItem}
                </DropdownMenuItem>
              </Tooltip>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <Panel className={cn('overflow-clip', query.isPending && 'min-h-[172px]')}>
        <Region ready={!query.isPending} skeleton={<RowsSkeleton />} data-stable="errors">
          {body}
        </Region>
      </Panel>
      {groups && groups.length > 0 && totalErrors > 0 ? (
        <p data-slot="error-totals" className="t-secondary mt-2">
          {words.totals(totalErrors)}
        </p>
      ) : null}

      {layers.layer ? (
        <div key={layers.layer.id}>
          {layers.layer.kind === 'clear' ? (
            <ClearDialog
              release={release}
              count={groups?.length ?? 0}
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onCloseAutoFocus={layers.restoreFocus}
            />
          ) : (
            <SymbolicateDialog
              release={release}
              hasMap={hasMap}
              open={layers.open}
              onClose={layers.close}
              onCloseAutoFocus={layers.restoreFocus}
            />
          )}
        </div>
      ) : null}
    </section>
  )
}

/** How many groups the inbox shows. */
const TOP = 3

/**
 * The inbox detail's "Top errors": the release's first 3 groups, as the same rows, each a link to the release. `level` is the heading's, one under the item's title. It reads
 * the same route as the release's section. Nothing shows for a release with no groups.
 */
export function TopErrors({ release, level = 3 }: { release: ErrorsRelease; level?: 2 | 3 }) {
  const Heading = level === 2 ? 'h2' : 'h3'
  const query = useErrors(release.id)
  const groups = query.data?.groups.slice(0, TOP)
  const map = useMapFor(release.id, query.data?.sourceMap != null && groups !== undefined && groups.length > 0)
  if (groups?.length === 0) return null
  return (
    <section data-slot="top-errors" className="mt-6">
      <Heading className="t-label mb-2">{words.topErrors}</Heading>
      <Panel className={cn('overflow-clip', query.isPending && 'min-h-[172px]')}>
        <Region ready={!query.isPending} skeleton={<RowsSkeleton />}>
          {query.isError ? (
            <PanelError
              what={copy.errors.what.errorGroups}
              error={query.error}
              onRetry={() => void query.refetch()}
              retrying={query.isFetching}
            />
          ) : (
            <ul aria-label={words.topErrors} className="divide-y divide-border">
              {groups?.map((group) => (
                <LinkRow key={group.key.join('.')} group={group} map={map} href={`/r/${release.id}`} />
              ))}
            </ul>
          )}
        </Region>
      </Panel>
    </section>
  )
}
