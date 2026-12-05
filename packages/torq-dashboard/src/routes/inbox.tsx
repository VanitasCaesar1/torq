import { useQuery } from '@tanstack/react-query'
import { useNavigate, useParams, useSearch } from '@tanstack/react-router'
import {
  CheckCheck,
  ChevronLeft,
  Clock,
  MessageSquare,
  MessageSquareOff,
  SearchX,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react'
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { Item } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { BackLink, PageHeader } from '@/components/page-header'
import { Initials } from '@/components/initials'
import { Link } from '@/components/link'
import { PanelError, StaleRow } from '@/components/notices'
import { Panel } from '@/components/panel'
import { Region } from '@/components/region'
import { RelTime } from '@/components/rel-time'
import { ScrollFade } from '@/components/scroll-fade'
import { Bar } from '@/components/skeletons'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Empty } from '@/components/ui/empty'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { copy } from '@/copy'
import { itemQuery, useMe, useProjects } from '@/lib/api'
import {
  FILTERS,
  SHOWS,
  itemHref,
  parseFilter,
  parseShow,
  reportHref,
  sameItem,
  showSearch,
  useFeedbackItems,
  useInboxItems,
  useItemWrites,
  viewSearch,
  type FeedbackSearch,
  type FeedbackShow,
  type InboxFilter,
  type InboxSearch,
} from '@/lib/items'
import { useOnline } from '@/lib/online'
import { useMedia } from '@/lib/platform'
import { usePage } from '@/lib/page'
import { isTyping, readList, useShortcutsOn } from '@/lib/shortcuts'
import { usePageStatus } from '@/lib/status'
import { cn } from '@/lib/utils'
import { ItemDetail, DetailSkeleton, projectName } from '@/routes/inbox-detail'
import { NotFound } from '@/routes/not-found'

const SEVERITY: Record<Item['severity'], { icon: LucideIcon; tone: string }> = {
  alert: { icon: TriangleAlert, tone: 'text-crit-icon' },
  report: { icon: MessageSquare, tone: 'text-info-icon' },
  reminder: { icon: Clock, tone: 'text-neutral-icon' },
}

/** The key a row's address is looked up by. */
/** The row to focus when the list mounts: set just before a route change that mounts it again (see `focusKey`). */
let carriedFocus: string | null = null

const rowKey = (item: Pick<Item, 'appId' | 'number'>) => `${item.appId}/${item.number}`

/**
 * A 64 px row, padding 10 16. Line 1: a 12 px severity icon, the title (one line) and the age. Line 2: `#12` in mono,
 * the project, up to two tags and the assignee's Initials. An open row has a 600 title, an acknowledged row 500 in
 * foreground. The selected row has the selected fill and a 2 px accent line on its left. Tags come from the item once it
 * has been opened: the list answer doesn't carry them.
 */
function ItemRow({
  item,
  href,
  selected,
  tabbable,
  names,
  platformTag = false,
}: {
  item: Item
  href: string
  selected: boolean
  tabbable: boolean
  names: ReadonlyMap<string, string>
  /** The Feedback page's rows name the platform in a neutral tag, then at most one more tag. */
  platformTag?: boolean
}) {
  const { icon, tone } = SEVERITY[item.severity]
  const tags = useQuery({ ...itemQuery(item.appId, item.number), enabled: false }).data?.tags ?? []
  return (
    <li>
      <Link
        href={href}
        data-slot="item-row"
        data-key={rowKey(item)}
        data-state={item.state}
        aria-current={selected ? 'true' : undefined}
        tabIndex={tabbable ? 0 : -1}
        className={cn(
          'relative block h-16 border-b border-border px-4 py-2.5 hover:bg-hover-raised hover:no-underline',
          'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
          selected &&
            'bg-selected before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-primary before:content-[""]',
        )}
      >
        <span className="flex h-5 items-center gap-2">
          <span className={cn('flex-none', tone)}>
            <Icon12 icon={icon} />
          </span>
          <span className="sr-only">{copy.state[item.severity]}: </span>
          <span
            className={cn(
              't-cell min-w-0 flex-1 truncate-1',
              item.state === 'open' ? 'font-semibold' : 'font-medium',
              item.state === 'resolved' ? 'text-muted-foreground' : 'text-foreground',
            )}
          >
            {item.title}
          </span>
          <span className="t-secondary flex-none text-muted-foreground">
            <RelTime at={item.firstAt} />
          </span>
        </span>
        <span className="mt-1 flex h-5 items-center gap-2">
          <span className="mono-12 flex-none text-muted-foreground">{`#${item.number}`}</span>
          <span className="t-secondary min-w-0 truncate-1">{projectName(item.appId, names)}</span>
          {platformTag && item.platform ? (
            <Badge tone="neutral" className="h-[18px] flex-none px-1.5 text-[11px] leading-4" data-slot="platform-tag">
              {item.platform}
            </Badge>
          ) : null}
          {tags.slice(0, platformTag ? 1 : 2).map((tag) => (
            <Badge key={tag} tone="neutral" className="h-[18px] flex-none px-1.5 text-[11px] leading-4">
              {tag}
            </Badge>
          ))}
          {item.assigneeName ? (
            <span className="ml-auto flex-none" title={copy.inbox.rowAssignee(item.assigneeName)}>
              <Initials name={item.assigneeName} size={20} />
            </span>
          ) : null}
        </span>
      </Link>
    </li>
  )
}

const Icon12 = ({ icon }: { icon: LucideIcon }) => <Icon icon={icon} size={12} />

/** Five 64 px rows, each with a 12 px bar at 60% on line 1 and at 30% on line 2. */
function RowsSkeleton() {
  return (
    <div aria-hidden="true">
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="h-16 border-b border-border px-4 py-2.5">
          <Bar width="60%" className="my-1" />
          <Bar width="30%" className="mt-3" />
        </div>
      ))}
    </div>
  )
}

/**
 * The inbox (docs/designs/dashboard.md, Screens → Inbox). From 1,024 px a split inside one Panel, so the page itself
 * never scrolls: the list on the left (400 px), the item on the right, the first row selected on load. Under 1,024 px the
 * list and an item are two routes, and the item has a back link.
 */
export const Inbox = () => <ItemsPage mode="inbox" />

/**
 * Feedback (docs/designs/dashboard.md, Screens → Feedback): the inbox's split with other views, the reports only:
 * `Open`, `Mine` and `Resolved`, in `?show=`. A report is the same detail as in the inbox.
 */
export const Feedback = () => <ItemsPage mode="feedback" />

function ItemsPage({ mode }: { mode: 'inbox' | 'feedback' }) {
  const reports = mode === 'feedback'
  const params = useParams({ strict: false }) as { appId?: string; number?: string }
  const search = useSearch({ strict: false }) as InboxSearch & FeedbackSearch
  const navigate = useNavigate()
  const wide = useMedia('(min-width: 1024px)')
  const filter = parseFilter(search.filter)
  const show = parseShow(search.show)
  const inboxList = useInboxItems(filter, search.appId, !reports)
  const feedbackList = useFeedbackItems(show, search.appId, reports)
  const list = reports ? feedbackList : inboxList
  const projects = useProjects()
  const me = useMe()
  const online = useOnline()
  const writes = useItemWrites()
  const status = usePageStatus([list])
  const shortcuts = useShortcutsOn()
  const title = reports ? copy.feedback.title : copy.inbox.title
  usePage(title, !wide)

  const names = useMemo(
    () => new Map((projects.data?.projects ?? []).map((p) => [p.appId, p.name ?? p.appId])),
    [projects.data],
  )
  const routed =
    params.appId !== undefined && params.number !== undefined
      ? { appId: params.appId, number: Number(params.number) }
      : null
  const items = list.items
  const first = items[0] ?? null
  const selected = routed ?? (wide && first ? { appId: first.appId, number: first.number } : null)
  // The list's own address and what it keeps between items: the view, and the project from the switcher.
  const base = reports ? '/feedback' : '/inbox'
  const query = reports
    ? showSearch({ show: search.show, appId: search.appId })
    : viewSearch({ filter: search.filter, appId: search.appId })
  const listHref = `${base}${query}`
  const hrefOf = (item: Pick<Item, 'appId' | 'number'>) => `${reports ? reportHref(item) : itemHref(item)}${query}`
  const canWrite = (me.data?.member?.role ?? 'owner') !== 'viewer' && online

  const go = (to: string, replace = false) => void navigate({ to: to as never, replace })

  // ---- Keys in the list ----
  const box = useRef<HTMLDivElement | null>(null)
  // The report's pane scrolls on its own; its fade says when there is more below the fold.
  const detailPane = useRef<HTMLDivElement | null>(null)
  const [carried] = useState(() => {
    const key = carriedFocus
    carriedFocus = null
    return key
  })
  const focusKey = useRef<string | null>(carried)
  // After a change takes a row away, focus goes to the row that took its place. A row that was reached by key in the
  // split view keeps it across the route change, which mounts the list again.
  useLayoutEffect(() => {
    const key = focusKey.current
    if (key === null) return
    const row = [...(box.current?.querySelectorAll<HTMLElement>('[data-slot="item-row"]') ?? [])].find(
      (r) => r.dataset.key === key,
    )
    if (!row) return
    focusKey.current = null
    row.focus({ preventScroll: false })
  }, [items])

  const neighbour = (item: Item): Item | null => {
    const index = items.findIndex((i) => sameItem(i, item))
    return items[index + 1] ?? items[index - 1] ?? null
  }
  const acknowledge = (item: Item) => {
    if (item.state === 'open') writes.acknowledge(item)
  }
  const resolve = (item: Item) => {
    writes.resolve(item)
    moveOn(item)
  }
  /** After an item leaves the list the selection (from 1,024 px) and the focus go to its neighbour. */
  const moveOn = (item: Item) => {
    const next = neighbour(item)
    const here = document.activeElement?.closest('[data-slot="item-row"]')
    if (here && box.current?.contains(here)) focusKey.current = next ? rowKey(next) : null
    if (wide && selected && sameItem(selected, item)) {
      carriedFocus = focusKey.current
      if (next) go(hrefOf(next), true)
      else go(listHref, true)
    }
  }

  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!shortcuts || event.defaultPrevented || isTyping(event.target)) return
    const action = readList(event.nativeEvent)
    if (!action) return
    const rows = [...(box.current?.querySelectorAll<HTMLElement>('[data-slot="item-row"]') ?? [])]
    const here = rows.findIndex((r) => r === (event.target as HTMLElement).closest('[data-slot="item-row"]'))
    if (here < 0) return
    event.preventDefault()
    if (action === 'next' || action === 'previous') {
      const row = rows[here + (action === 'next' ? 1 : -1)]
      if (!row) return
      row.focus()
      const item = items.find((i) => rowKey(i) === row.dataset.key)
      if (wide && item) {
        carriedFocus = row.dataset.key ?? null
        go(hrefOf(item), true)
      }
      return
    }
    const item = items.find((i) => rowKey(i) === rows[here]!.dataset.key)
    if (!item || !canWrite) return
    if (action === 'acknowledge') acknowledge(item)
    else resolve(item)
  }

  // ---- The filter ----
  const filterGroup = reports ? (
    <ToggleGroup
      aria-label={copy.feedback.filter}
      value={show}
      onValueChange={(next) =>
        void navigate({
          to: '/feedback',
          search: {
            ...(next !== 'open' ? { show: next as FeedbackShow } : {}),
            ...(search.appId ? { appId: search.appId } : {}),
          } as never,
        })
      }
    >
      {SHOWS.map((s) => (
        <ToggleGroupItem key={s} value={s}>
          {copy.feedback.shows[s]}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  ) : (
    <ToggleGroup
      aria-label={copy.inbox.filter}
      value={filter}
      onValueChange={(next) =>
        void navigate({
          to: '/inbox',
          search: {
            ...(next !== 'open' ? { filter: next as InboxFilter } : {}),
            ...(search.appId ? { appId: search.appId } : {}),
          } as never,
        })
      }
    >
      {FILTERS.map((f) => (
        <ToggleGroupItem key={f} value={f}>
          {copy.inbox.filters[f]}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )

  const unfiltered = (reports ? show === 'open' : filter === 'open') && !search.appId
  const owner = (me.data?.member?.role ?? 'owner') === 'owner'
  // Feedback is off for the project in view, or for every project when none is: nothing can arrive.
  const feedbackOn = search.appId
    ? (projects.data?.projects.find((p) => p.appId === search.appId)?.feedbackEnabled ?? false)
    : (projects.data?.projects ?? []).some((p) => p.feedbackEnabled)
  const clear = (
    <Button onClick={() => void navigate({ to: base as never, search: {} as never })}>{copy.inbox.clearFilters}</Button>
  )
  // Only the unfiltered Open view says so: Mine and Resolved may be empty while reports exist.
  const off = reports && !feedbackOn && unfiltered
  const empty = off ? (
    <Empty
      level={2}
      icon={MessageSquareOff}
      title={copy.feedback.off.title}
      action={
        owner ? (
          <Button onClick={() => void navigate({ to: '/settings/projects' as never })}>{copy.feedback.off.open}</Button>
        ) : undefined
      }
    >
      {owner ? (
        <>
          {copy.feedback.off.owner[0]}
          <code className="mono rounded-4 bg-muted px-[5px] py-px text-[0.86em] text-foreground">
            {copy.feedback.off.owner[1]}
          </code>
          {copy.feedback.off.owner[2]}
        </>
      ) : (
        copy.feedback.off.others
      )}
    </Empty>
  ) : (
    <Empty
      level={2}
      icon={unfiltered ? (reports ? MessageSquare : CheckCheck) : SearchX}
      title={unfiltered ? (reports ? copy.feedback.none.title : copy.empty.inbox.title) : copy.empty.filtered.title}
      action={unfiltered ? undefined : clear}
    >
      {unfiltered ? (reports ? copy.feedback.none.line : copy.empty.inbox.line) : undefined}
    </Empty>
  )

  const rows = (
    <div
      ref={box}
      tabIndex={-1}
      onKeyDown={onKey}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain outline-none [scrollbar-gutter:stable] lg:flex-none"
    >
      {items.length === 0 ? (
        empty
      ) : (
        <ul aria-label={reports ? copy.feedback.list : copy.inbox.list}>
          {items.map((item) => {
            const isSelected = selected !== null && sameItem(selected, item)
            // One tab stop in the list: the selected row, or the first.
            const tabbable = selected !== null && items.some((i) => sameItem(i, selected)) ? isSelected : item === first
            return (
              <ItemRow
                key={rowKey(item)}
                item={item}
                href={hrefOf(item)}
                selected={isSelected}
                tabbable={tabbable}
                names={names}
                platformTag={reports}
              />
            )
          })}
        </ul>
      )}
    </div>
  )

  if (routed && (!Number.isInteger(routed.number) || routed.number < 1)) return <NotFound />

  const header = <PageHeader title={title} />

  const stale = status.stale ? (
    <StaleRow since={status.since} onRetry={status.retry} retrying={status.retrying} />
  ) : null

  // A first load that fails is an error inside the Panel.
  if (list.isError && list.isPending === false && items.length === 0 && !list.dataUpdatedAt) {
    return (
      <>
        {header}
        <Panel>
          <PanelError
            what={copy.errors.what.inbox}
            error={list.error}
            onRetry={() => void list.refetch()}
            retrying={list.isFetching}
          />
        </Panel>
      </>
    )
  }

  // Under 1,024 px: the list, or one item.
  if (!wide) {
    if (routed) {
      return (
        <>
          <BackLink href={listHref} label={title} />
          {/* From 640 px the top bar has no trail for the inbox, so the item carries its own way back. */}
          <Link href={listHref} className="t-cell mb-4 hidden h-8 items-center gap-1 text-muted-foreground sm:flex">
            <Icon icon={ChevronLeft} />
            {title}
          </Link>
          {stale}
          <ItemDetail
            appId={routed.appId}
            number={routed.number}
            search={search}
            listHref={listHref}
            wide={false}
            names={names}
            writes={writes}
            onResolved={moveOn}
          />
        </>
      )
    }
    return (
      <>
        {header}
        {stale}
        <Region
          ready={!list.isPending && !(reports && projects.isPending)}
          skeleton={
            <Panel className="overflow-clip">
              <RowsSkeleton />
            </Panel>
          }
          data-stable={reports ? 'feedback' : 'inbox'}
        >
          <Panel className="overflow-clip">
            <div className="flex h-11 items-center border-b border-border px-3">{filterGroup}</div>
            {rows}
          </Panel>
        </Region>
      </>
    )
  }

  const height = status.stale ? 'h-[calc(100dvh-244px)]' : 'h-[calc(100dvh-188px)]'
  return (
    <>
      {header}
      {stale}
      <Region
        ready={!list.isPending && !(reports && projects.isPending)}
        skeleton={
          <Panel className={cn('flex overflow-clip', height)}>
            <div className="w-[400px] flex-none border-r border-border">
              <div className="h-11 border-b border-border" />
              <RowsSkeleton />
            </div>
            <div className="min-w-0 flex-1">
              <DetailSkeleton />
            </div>
          </Panel>
        }
        data-stable={reports ? 'feedback' : 'inbox'}
      >
        <Panel className={cn('flex overflow-clip', height)} data-slot="inbox-split">
          <div className="flex w-[400px] flex-none flex-col border-r border-border">
            <div className="flex h-11 flex-none items-center border-b border-border px-3">{filterGroup}</div>
            {rows}
          </div>
          <div ref={detailPane} className="min-w-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
            {selected ? (
              <ItemDetail
                key={rowKey(selected)}
                appId={selected.appId}
                number={selected.number}
                search={search}
                listHref={listHref}
                wide
                names={names}
                writes={writes}
                onResolved={moveOn}
              />
            ) : null}
            <ScrollFade pane={detailPane} />
          </div>
        </Panel>
      </Region>
    </>
  )
}
