import { useQuery } from '@tanstack/react-query'
import { useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { ArrowRight, Ellipsis, Info, Megaphone, SearchX, TriangleAlert } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { DashAnnouncement, ProjectsResponse } from 'torq-protocol'
import { ANNOUNCEMENT_LIMITS } from 'torq-protocol'
import {
  EndAnnouncementDialog,
  PublishAnnouncementDialog,
  WhereInline,
  canEnd,
} from '@/components/announcement-dialogs'
import { AnnouncementPreview } from '@/components/announcement-preview'
import { Icon } from '@/components/icon'
import { Link } from '@/components/link'
import { PanelError, StaleRow } from '@/components/notices'
import { BackLink, PageHeader } from '@/components/page-header'
import { Panel } from '@/components/panel'
import { Region } from '@/components/region'
import { RelTime } from '@/components/rel-time'
import { Bar } from '@/components/skeletons'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Empty } from '@/components/ui/empty'
import { Field, FieldGroup } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import {
  COUNT_FROM,
  DEVICE_LIMIT,
  FIELDS,
  SHOWS,
  announcementHref,
  announcementQuery,
  checkField,
  duplicateOf,
  emptyDraft,
  formatDay,
  formatMoment,
  parseShow,
  problemsOf,
  requestOf,
  showQuery,
  showingCount,
  stateOf,
  useAnnouncements,
  type AnnouncementSearch,
  type AnnouncementShow,
  type AnnouncementState,
  type Draft,
  type FieldId,
  type NewAnnouncementSearch,
  type Problems,
} from '@/lib/announcements'
import { ApiError, useMe, useProjects } from '@/lib/api'
import { keepFieldFocus } from '@/lib/forms'
import { useLayers } from '@/lib/layers'
import { useOnline } from '@/lib/online'
import { usePage } from '@/lib/page'
import { usePageStatus } from '@/lib/status'
import { cn } from '@/lib/utils'
import { NotFound } from '@/routes/not-found'

type Project = ProjectsResponse['projects'][number]

/** A project's name, or its app id until it has one. */
const nameOf = (names: ReadonlyMap<string, string>, appId: string) => names.get(appId) ?? appId

/** Publishing and ending are for releasers and owners. A session of the admin token has no member and can do both. */
function useCanWrite() {
  const me = useMe()
  const online = useOnline()
  const allowed = (me.data?.member?.role ?? 'owner') !== 'viewer'
  return { allowed, online, canWrite: allowed && online, ready: me.data !== undefined }
}

const STATE_WORD: Record<AnnouncementState, string> = copy.announcements.states

/** The state as plain text: Showing and Scheduled in foreground, Ended in muted. No badge and no colour. */
function StateText({ state, className }: { state: AnnouncementState; className?: string }) {
  return (
    <span data-slot="state" className={cn(state === 'ended' ? 'text-muted-foreground' : 'text-foreground', className)}>
      {STATE_WORD[state]}
    </span>
  )
}

/** "3 Dec → 6 Dec" in `.num`, or "From 3 Dec". The arrow is 12 px. */
function Shows({ a, now }: { a: DashAnnouncement; now: Date }) {
  const from = formatDay(new Date(a.startsAt), now)
  if (a.endsAt === null) return <span className="num">{copy.announcements.from(from)}</span>
  return (
    <span className="num inline-flex items-center gap-1.5 whitespace-nowrap">
      {from}
      <span className="sr-only"> to </span>
      <span aria-hidden="true" className="text-muted-foreground">
        <Icon icon={ArrowRight} size={12} />
      </span>
      {formatDay(new Date(a.endsAt), now)}
    </span>
  )
}

/** "Shown on": the platform and channel as `ios/production`, or the words for every platform or channel. */
const ShownOn = ({ a }: { a: Pick<DashAnnouncement, 'platform' | 'channel'> }) => (
  <WhereInline platform={a.platform} channel={a.channel} variant="mono" />
)

// ---- The list ------------------------------------------------------------------------------------------------------

/** The `…` menu: `Duplicate…`, and `End announcement…` unless it has ended. Both are for releasers and owners. */
function RowMenu({ a, now, onEnd }: { a: DashAnnouncement; now: Date; onEnd: (from: HTMLElement | null) => void }) {
  const { allowed, online } = useCanWrite()
  const navigate = useNavigate()
  const trigger = useRef<HTMLButtonElement | null>(null)
  // A menu that opened a dialog leaves focus to it; one that was only dismissed gives focus back to its button.
  const chose = useRef(false)
  const off = !allowed || !online
  const tip = (viewer: string) => (!online ? copy.errors.offlineTooltip : !allowed ? viewer : null)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          variant="ghost"
          size="icon"
          aria-label={copy.announcements.actionsFor(a.title)}
          data-announcement-actions={a.id}
          className="coarse:size-11"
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
        <Tooltip content={tip(copy.announcements.viewerTip)} side="left">
          <DropdownMenuItem
            aria-disabled={off || undefined}
            onSelect={(event) => {
              if (off) return event.preventDefault()
              chose.current = true
              void navigate({ to: '/announcements/new' as never, search: { from: a.id } as never })
            }}
          >
            {copy.announcements.duplicate}
          </DropdownMenuItem>
        </Tooltip>
        {canEnd(a, now) ? (
          <Tooltip content={tip(copy.announcements.endViewerTip)} side="left">
            <DropdownMenuItem
              aria-disabled={off || undefined}
              onSelect={(event) => {
                if (off) return event.preventDefault()
                chose.current = true
                onEnd(trigger.current)
              }}
            >
              {copy.announcements.end}
            </DropdownMenuItem>
          </Tooltip>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function ListSkeleton() {
  return (
    <div aria-hidden="true">
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="flex h-10 items-center gap-6 border-b border-border px-4 last:border-0">
          <Bar width="40%" />
          <Bar width={96} />
          <Bar width={96} />
        </div>
      ))}
    </div>
  )
}

type EndLayer = { kind: 'end'; announcement: DashAnnouncement }

/**
 * Announcements (docs/designs/dashboard.md, Screens → Announcements): `Current` (showing and scheduled) and `Ended`, in
 * `?show=`, newest first, a project from the switcher in `?appId=`. Under 640 px each row is a two-line card.
 */
export function Announcements() {
  const search = useSearch({ strict: false }) as AnnouncementSearch
  const navigate = useNavigate()
  const show = parseShow(search.show)
  const projects = useProjects()
  const { allowed, online } = useCanWrite()
  const layers = useLayers<EndLayer>()
  usePage(copy.announcements.title)

  const projectList = projects.data?.projects ?? []
  const names = useMemo(() => new Map(projectList.map((p) => [p.appId, p.name ?? p.appId])), [projectList])
  const appIds = search.appId ? [search.appId] : projectList.map((p) => p.appId)
  const list = useAnnouncements(show, appIds, projects.data !== undefined)
  const status = usePageStatus([list])
  const now = new Date()
  const query = showQuery(search)
  const words = copy.announcements

  const ready = !projects.isPending && (appIds.length === 0 || !list.isPending)
  const failed =
    (projects.isError && !projects.data) || (list.isError && list.announcements.length === 0 && !list.dataUpdatedAt)
  const error = projects.isError && !projects.data ? projects.error : list.error

  const newHref = `/announcements/new${search.appId ? `?appId=${encodeURIComponent(search.appId)}` : ''}`
  const create = (id: string) => {
    const tip = !online ? copy.errors.offlineTooltip : !allowed ? words.viewerTip : undefined
    return (
      <Tooltip content={tip}>
        {allowed && online ? (
          <Button asChild variant="primary" data-action={id}>
            <Link href={newHref}>{words.new}</Link>
          </Button>
        ) : (
          <Button variant="primary" disabled data-action={id}>
            {words.new}
          </Button>
        )}
      </Tooltip>
    )
  }
  const filter = (
    <ToggleGroup
      aria-label={words.filter}
      value={show}
      onValueChange={(next) =>
        void navigate({
          to: '/announcements',
          search: {
            ...(next !== 'current' ? { show: next as AnnouncementShow } : {}),
            ...(search.appId ? { appId: search.appId } : {}),
          } as never,
        })
      }
    >
      {SHOWS.map((s) => (
        <ToggleGroupItem key={s} value={s}>
          {words.shows[s]}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )

  const rows = list.announcements
  const endFrom = (a: DashAnnouncement) => (from: HTMLElement | null) =>
    layers.show({ kind: 'end', announcement: a }, from)
  const empty =
    show === 'ended' ? (
      <Empty
        level={2}
        icon={SearchX}
        title={copy.empty.filtered.title}
        action={
          <Button onClick={() => void navigate({ to: '/announcements', search: {} as never })}>
            {copy.actions.clearFilters}
          </Button>
        }
      />
    ) : (
      <Empty level={2} icon={Megaphone} title={words.empty.title} action={create('new-announcement-empty')} />
    )

  const c = words.columns
  const table = (
    <>
      <div className="max-sm:hidden">
        <Table className="table-fixed" framed={false}>
          <TableHeader>
            <TableRow className="h-8 hover:bg-transparent">
              <TableHead>{c.announcement}</TableHead>
              <TableHead className="w-[144px]">{c.project}</TableHead>
              <TableHead className="w-[184px]">{c.shownOn}</TableHead>
              <TableHead className="w-[104px]">{c.fromBinary}</TableHead>
              <TableHead className="w-[176px]">{c.shows}</TableHead>
              <TableHead className="w-[96px]">{c.state}</TableHead>
              <TableHead className="w-[44px] last:pr-2">
                <span className="sr-only">{c.actions}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((a) => (
              <TableRow key={a.id} data-announcement={a.id}>
                <TableCell className="truncate-1 font-medium" title={a.title}>
                  <Link href={`${announcementHref(a.id)}${query}`} className="text-foreground hover:underline">
                    {a.title}
                  </Link>
                </TableCell>
                <TableCell className="truncate-1" title={nameOf(names, a.appId)}>
                  {nameOf(names, a.appId)}
                </TableCell>
                <TableCell className="truncate-1">
                  <ShownOn a={a} />
                </TableCell>
                <TableCell>
                  {a.minBinaryVersion ? <span className="mono-12">{a.minBinaryVersion}</span> : copy.time.empty}
                </TableCell>
                <TableCell>
                  <Shows a={a} now={now} />
                </TableCell>
                <TableCell>
                  <StateText state={stateOf(a, now)} />
                </TableCell>
                <TableCell align="right" className="last:pr-2">
                  <RowMenu a={a} now={now} onEnd={endFrom(a)} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <ul className="sm:hidden">
        {rows.map((a) => (
          <li key={a.id} data-announcement={a.id} className="border-b border-border py-2 pr-1 pl-4 last:border-0">
            <div className="flex min-h-8 items-center gap-2 coarse:min-h-11">
              <Link
                href={`${announcementHref(a.id)}${query}`}
                className="t-cell min-w-0 flex-1 truncate-1 font-medium text-foreground"
              >
                {a.title}
              </Link>
              <StateText state={stateOf(a, now)} className="t-cell flex-none" />
              <RowMenu a={a} now={now} onEnd={endFrom(a)} />
            </div>
            <p className="t-secondary -mt-1 pr-3 pb-1">
              <ShownOn a={a} /> · <Shows a={a} now={now} />
            </p>
          </li>
        ))}
      </ul>
    </>
  )

  return (
    <>
      <PageHeader
        title={words.title}
        actions={
          <span className="flex items-center gap-2 max-sm:hidden">
            {filter}
            {create('new-announcement')}
          </span>
        }
      />
      <div className="mb-4 flex items-center justify-between gap-3 sm:hidden">
        {filter}
        {create('new-announcement')}
      </div>
      {status.stale ? <StaleRow since={status.since} onRetry={status.retry} retrying={status.retrying} /> : null}
      <Region
        ready={ready}
        skeleton={
          <Panel className="overflow-clip">
            <ListSkeleton />
          </Panel>
        }
        data-stable="announcements"
      >
        <Panel className="overflow-clip" aria-label={words.list} role="region">
          {failed ? (
            <PanelError
              what={copy.errors.what.announcements}
              error={error}
              onRetry={() => void (projects.isError ? projects.refetch() : list.refetch())}
              retrying={projects.isFetching || list.isFetching}
            />
          ) : rows.length === 0 ? (
            empty
          ) : (
            table
          )}
        </Panel>
        {list.hasNextPage ? (
          <div className="mt-4 flex flex-col items-center gap-2">
            {list.isFetchNextPageError ? (
              <p role="alert" className="t-secondary text-crit-text">
                {copy.errors.loadFailed(copy.errors.what.announcements)}
              </p>
            ) : null}
            <Button
              variant="secondary"
              busy={list.isFetchingNextPage}
              busyLabel={words.loadingMore}
              onClick={() => void list.fetchNextPage()}
            >
              {words.loadMore}
            </Button>
          </div>
        ) : null}
      </Region>

      {layers.layer ? (
        <div key={layers.layer.id}>
          <EndAnnouncementDialog
            announcement={layers.layer.announcement}
            projectName={nameOf(names, layers.layer.announcement.appId)}
            open={layers.open}
            onClose={layers.close}
            onDone={layers.done}
            onCloseAutoFocus={layers.restoreFocus}
          />
        </div>
      ) : null}
    </>
  )
}

// ---- The form ------------------------------------------------------------------------------------------------------

const SkeletonField = ({ short = false }: { short?: boolean }) => (
  <div className="flex flex-col gap-1.5">
    <Bar width={short ? 72 : 96} />
    <Panel className="h-8" />
  </div>
)

function FormSkeleton() {
  return (
    <div className="flex max-w-[480px] flex-col gap-5" aria-hidden="true">
      <SkeletonField short />
      <SkeletonField />
      <SkeletonField />
      <SkeletonField />
    </div>
  )
}

/** A row above the buttons: the info tint, a 12 px icon, as a dialog's callouts. */
function LimitRow({ count, platform, channel }: { count: number; platform: Draft['platform']; channel: string }) {
  const words = copy.announcements.form.limit
  return (
    <p
      data-slot="limit-row"
      className="t-cell flex items-start gap-2 rounded-6 border border-info-border bg-info-tint px-3 py-2 text-info-text"
    >
      <span className="mt-0.5 flex-none text-info-icon">
        <Icon icon={Info} />
      </span>
      <span className="min-w-0">
        {words.before(count)}
        <WhereInline platform={platform || null} channel={channel || null} sentence variant="tint" />
        {words.after}
      </span>
    </p>
  )
}

/** A count that shows from a length: `74 of 80`. */
const countOf = (length: number, from: number, max: number): string | undefined =>
  length >= from ? copy.announcements.form.count(length, max) : undefined

/** The project's channels, once each, and the draft's own when the project no longer lists it. */
function channelsOf(project: Project | undefined, keep: string): string[] {
  const set = new Set((project?.channels ?? []).map((c) => c.channel))
  if (keep) set.add(keep)
  return [...set].sort()
}

function AnnouncementForm({
  initial,
  projects,
  names,
  search,
}: {
  initial: Draft
  projects: Project[]
  names: ReadonlyMap<string, string>
  search: NewAnnouncementSearch
}) {
  const navigate = useNavigate()
  const { canWrite } = useCanWrite()
  const layers = useLayers<{ kind: 'publish'; draft: Draft }>()
  const [draft, setDraft] = useState<Draft>(initial)
  const [problems, setProblems] = useState<Problems>({})
  const form = useRef<HTMLDivElement | null>(null)
  const words = copy.announcements.form
  const now = new Date()
  const project = projects.find((p) => p.appId === draft.appId)
  const channels = channelsOf(project, initial.appId === draft.appId ? initial.channel : '')

  // The switcher moves the form to another project, keeping what was typed.
  useEffect(() => {
    if (search.appId && projects.some((p) => p.appId === search.appId))
      setDraft((d) => ({ ...d, appId: search.appId! }))
  }, [search.appId, projects])

  const current = useAnnouncements('current', [draft.appId])
  const showing = showingCount(
    current.announcements,
    { appId: draft.appId, platform: draft.platform || null, channel: draft.channel || null },
    now,
  )

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    const next = { ...draft, [key]: value }
    setDraft(next)
    // A field that was wrong is checked again as it is typed, so its message goes when it holds. Ends depends on Starts.
    setProblems((p) => {
      const out = { ...p }
      for (const id of FIELDS) {
        if (!out[id]) continue
        const problem = checkField(id, next, now)
        if (problem) out[id] = problem
        else delete out[id]
      }
      return out
    })
  }
  const check = (id: FieldId) =>
    setProblems((p) => {
      const out = { ...p }
      const problem = checkField(id, draft, now)
      if (problem) out[id] = problem
      else delete out[id]
      return out
    })

  const describedBy = (id: FieldId, help: boolean) =>
    [problems[id] ? `announcement-${id}-error` : null, help ? `announcement-${id}-help` : null]
      .filter(Boolean)
      .join(' ') || undefined

  const publish = (event: { currentTarget: HTMLElement }) => {
    if (!canWrite) return
    const found = problemsOf(draft, new Date())
    setProblems(found)
    if (Object.keys(found).length > 0) {
      // Focus goes to the first field that is wrong, in the form's order.
      window.setTimeout(() => form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(), 0)
      return
    }
    layers.show({ kind: 'publish', draft }, event.currentTarget, '[data-action="publish-announcement"]')
  }

  const listHref = `/announcements${search.appId ? `?appId=${encodeURIComponent(search.appId)}` : ''}`
  const preview = (className: string) => (
    <AnnouncementPreview title={draft.title} body={draft.body} url={draft.url.trim() || null} className={className} />
  )

  return (
    <div ref={form} className="flex gap-12 max-lg:flex-col max-lg:gap-5">
      <div className="w-full max-w-[480px] min-w-0 lg:flex-none">
        <FieldGroup>
          {projects.length > 1 ? (
            <Field label={words.project} htmlFor="announcement-project">
              <NativeSelect
                id="announcement-project"
                value={draft.appId}
                onChange={(event) => setDraft({ ...draft, appId: event.target.value, channel: '' })}
              >
                {projects.map((p) => (
                  <option key={p.appId} value={p.appId}>
                    {nameOf(names, p.appId)}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          ) : null}
          <Field
            label={words.title.label}
            htmlFor="announcement-title"
            error={problems.title}
            help={countOf(draft.title.length, COUNT_FROM.title, ANNOUNCEMENT_LIMITS.title)}
          >
            <Input
              id="announcement-title"
              value={draft.title}
              maxLength={ANNOUNCEMENT_LIMITS.title}
              autoComplete="off"
              aria-invalid={problems.title ? true : undefined}
              aria-describedby={describedBy('title', draft.title.length >= COUNT_FROM.title)}
              onChange={(event) => set('title', event.target.value)}
              onBlur={() => check('title')}
            />
          </Field>
          <Field
            label={words.body.label}
            htmlFor="announcement-body"
            error={problems.body}
            help={countOf(draft.body.length, COUNT_FROM.body, ANNOUNCEMENT_LIMITS.body)}
          >
            <Textarea
              id="announcement-body"
              value={draft.body}
              maxLength={ANNOUNCEMENT_LIMITS.body}
              className="h-24"
              aria-invalid={problems.body ? true : undefined}
              aria-describedby={describedBy('body', draft.body.length >= COUNT_FROM.body)}
              onChange={(event) => set('body', event.target.value)}
              onBlur={() => check('body')}
            />
          </Field>
          {/* Under 1,024 px the preview follows the Body field's group; from 1,024 px it has its own column. */}
          <div className="lg:hidden">{preview('')}</div>
          <Field label={words.url.label} optional htmlFor="announcement-url" error={problems.url}>
            <Input
              id="announcement-url"
              type="text"
              inputMode="url"
              placeholder={words.urlPlaceholder}
              value={draft.url}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-invalid={problems.url ? true : undefined}
              aria-describedby={describedBy('url', false)}
              onChange={(event) => set('url', event.target.value)}
              onBlur={() => check('url')}
            />
          </Field>
          <div className="grid gap-5 sm:grid-cols-2 sm:gap-3">
            <Field label={words.platform.label} htmlFor="announcement-platform">
              <NativeSelect
                id="announcement-platform"
                value={draft.platform}
                onChange={(event) => set('platform', event.target.value as Draft['platform'])}
              >
                <option value="">{words.everyPlatform}</option>
                <option value="ios">ios</option>
                <option value="android">android</option>
              </NativeSelect>
            </Field>
            <Field label={words.channel.label} htmlFor="announcement-channel">
              <NativeSelect
                id="announcement-channel"
                value={draft.channel}
                onChange={(event) => set('channel', event.target.value)}
              >
                <option value="">{words.everyChannel}</option>
                {channels.map((channel) => (
                  <option key={channel} value={channel}>
                    {channel}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          </div>
          <Field
            label={words.minBinary.label}
            optional
            htmlFor="announcement-minBinary"
            error={problems.minBinary}
            help={words.minBinary.help}
          >
            <Input
              id="announcement-minBinary"
              className="mono text-[13px]"
              value={draft.minBinary}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-invalid={problems.minBinary ? true : undefined}
              aria-describedby={describedBy('minBinary', true)}
              onChange={(event) => set('minBinary', event.target.value)}
              onBlur={() => check('minBinary')}
            />
          </Field>
          <div className="grid gap-5 sm:grid-cols-2 sm:gap-3">
            <Field label={words.starts.label} htmlFor="announcement-starts" help={words.starts.help}>
              <Input
                id="announcement-starts"
                type="datetime-local"
                value={draft.starts}
                aria-describedby="announcement-starts-help"
                onChange={(event) => set('starts', event.target.value)}
              />
            </Field>
            <Field
              label={words.ends.label}
              optional
              htmlFor="announcement-ends"
              error={problems.ends}
              help={words.ends.help}
            >
              <Input
                id="announcement-ends"
                type="datetime-local"
                value={draft.ends}
                className={cn(draft.ends === '' && 'text-subtle')}
                aria-invalid={problems.ends ? true : undefined}
                aria-describedby={describedBy('ends', true)}
                onChange={(event) => set('ends', event.target.value)}
                onBlur={() => check('ends')}
              />
            </Field>
          </div>
        </FieldGroup>

        {showing >= DEVICE_LIMIT ? (
          <div className="mt-5">
            <LimitRow count={showing} platform={draft.platform} channel={draft.channel} />
          </div>
        ) : null}

        <div className="mt-6 flex items-center justify-end gap-2 max-sm:flex-col max-sm:items-stretch max-sm:[&>*]:h-11">
          <Button
            variant="ghost"
            onClick={() => void navigate({ to: listHref as never })}
            data-action="cancel-announcement"
          >
            {words.cancel}
          </Button>
          <Button variant="primary" data-action="publish-announcement" onMouseDown={keepFieldFocus} onClick={publish}>
            {words.publish}
          </Button>
        </div>
      </div>
      <div className="w-[320px] flex-none self-start lg:sticky lg:top-[72px] max-lg:hidden">{preview('')}</div>

      {layers.layer ? (
        <div key={layers.layer.id}>
          <PublishAnnouncementDialog
            request={requestOf(layers.layer.draft)}
            projectName={nameOf(names, layers.layer.draft.appId)}
            open={layers.open}
            onClose={layers.close}
            onDone={layers.done}
            onCloseAutoFocus={layers.restoreFocus}
            onPublished={() => void navigate({ to: listHref as never })}
          />
        </div>
      ) : null}
    </div>
  )
}

/** A page this role can't open, reached by a pasted address: the 403 panel. */
function Forbidden() {
  return (
    <Panel>
      <Empty level={2} icon={TriangleAlert} title={copy.empty.forbidden.title}>
        {copy.announcements.form.forbiddenLine}
      </Empty>
    </Panel>
  )
}

/**
 * New announcement (`/announcements/new`): a page, not a dialog. A 480 px form and a 320 px preview that draws the
 * SDK's banner as you type. `?from=<id>` fills it from an announcement (Duplicate…) with a start of now, and `?appId=`
 * chooses the project (the switcher). Publish… asks in a dialog, and the server decides.
 */
export function NewAnnouncement() {
  const search = useSearch({ strict: false }) as NewAnnouncementSearch
  const projects = useProjects()
  const { allowed, ready: roleKnown } = useCanWrite()
  const source = useQuery({ ...announcementQuery(search.from ?? ''), enabled: Boolean(search.from) })
  usePage(copy.announcements.form.pageTitle)

  const list = projects.data?.projects ?? []
  const names = useMemo(() => new Map(list.map((p) => [p.appId, p.name ?? p.appId])), [list])
  const initial = useMemo<Draft | null>(() => {
    if (!projects.data) return null
    if (search.from) return source.data ? duplicateOf(source.data.announcement, new Date()) : null
    const first = list.find((p) => p.appId === search.appId) ?? list[0]
    return emptyDraft(first?.appId ?? '', new Date())
    // The form is made once, from what the page knew when it was ready.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects.data, source.data, search.from])

  const header = <PageHeader title={copy.announcements.form.pageTitle} />
  const back = <BackLink href="/announcements" label={copy.announcements.back} />

  if (roleKnown && !allowed)
    return (
      <>
        {back}
        {header}
        <Forbidden />
      </>
    )
  if (search.from && source.error instanceof ApiError && source.error.status === 404) return <NotFound />
  const failed = (projects.isError && !projects.data) || (source.isError && !source.data)
  return (
    <>
      {back}
      {header}
      <Region ready={initial !== null || failed} skeleton={<FormSkeleton />} data-stable="announcement-new">
        {failed ? (
          <Panel>
            <PanelError
              what={projects.isError ? copy.errors.what.projects : copy.errors.what.announcement}
              error={projects.isError ? projects.error : source.error}
              onRetry={() => void (projects.isError ? projects.refetch() : source.refetch())}
              retrying={projects.isFetching || source.isFetching}
            />
          </Panel>
        ) : initial ? (
          <AnnouncementForm initial={initial} projects={list} names={names} search={search} />
        ) : null}
      </Region>
    </>
  )
}

// ---- One announcement ----------------------------------------------------------------------------------------------

function Term({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 sm:grid sm:grid-cols-[160px_minmax(0,1fr)] sm:gap-4">
      <dt className="t-secondary">{label}</dt>
      <dd className="t-cell min-w-0">{children}</dd>
    </div>
  )
}

/**
 * One announcement (`/announcements/:id`), read-only: its fields as a list with who published it and when, and the
 * preview. `Duplicate…` opens the form filled from it with a start of now, and `End announcement…` asks first.
 */
export function AnnouncementPage() {
  const params = useParams({ strict: false }) as { announcementId?: string }
  const search = useSearch({ strict: false }) as AnnouncementSearch
  const navigate = useNavigate()
  const id = params.announcementId ?? ''
  const result = useQuery(announcementQuery(id))
  const projects = useProjects()
  const { allowed, online } = useCanWrite()
  const layers = useLayers<EndLayer>()
  const a = result.data?.announcement
  usePage(a?.title ?? copy.announcements.title)
  const now = new Date()
  const words = copy.announcements.detail

  const names = useMemo(
    () => new Map((projects.data?.projects ?? []).map((p) => [p.appId, p.name ?? p.appId])),
    [projects.data],
  )
  const listHref = `/announcements${showQuery(search)}`
  const back = <BackLink href={listHref} label={copy.announcements.back} />

  if (result.error instanceof ApiError && result.error.status === 404) return <NotFound />
  if (result.isError && !a) {
    return (
      <>
        {back}
        <PageHeader title={copy.announcements.title} />
        <Panel>
          <PanelError
            what={copy.errors.what.announcement}
            error={result.error}
            onRetry={() => void result.refetch()}
            retrying={result.isFetching}
          />
        </Panel>
      </>
    )
  }
  if (!a) {
    return (
      <>
        {back}
        <PageHeader title={<Bar width={200} className="h-5" />} />
        <FormSkeleton />
      </>
    )
  }

  const state = stateOf(a, now)
  const off = !allowed || !online
  const tip = (viewer: string) => (!online ? copy.errors.offlineTooltip : !allowed ? viewer : undefined)
  const buttons = (
    <>
      <Tooltip content={tip(copy.announcements.viewerTip)}>
        <Button
          variant="secondary"
          data-action="duplicate-announcement"
          disabled={off}
          onClick={() => void navigate({ to: '/announcements/new' as never, search: { from: a.id } as never })}
        >
          {copy.announcements.duplicate}
        </Button>
      </Tooltip>
      {canEnd(a, now) ? (
        <Tooltip content={tip(copy.announcements.endViewerTip)}>
          <Button
            variant="secondary"
            data-action="end-announcement"
            disabled={off}
            onClick={(event) =>
              layers.show(
                { kind: 'end', announcement: a },
                event.currentTarget,
                '[data-action="duplicate-announcement"]',
              )
            }
          >
            {copy.announcements.end}
          </Button>
        </Tooltip>
      ) : null}
    </>
  )

  return (
    <>
      {back}
      <PageHeader
        title={
          <>
            <span className="min-w-0 break-words">{a.title}</span>
            <StateText state={state} className="t-cell font-normal !text-muted-foreground" />
          </>
        }
        actions={<span className="flex items-center gap-2 max-sm:hidden">{buttons}</span>}
      />
      <div className="mb-4 flex flex-wrap items-center gap-2 sm:hidden">{buttons}</div>
      <div className="flex gap-12 max-lg:flex-col max-lg:gap-5">
        <dl data-slot="announcement-details" className="flex w-full max-w-[480px] min-w-0 flex-col gap-3 lg:flex-none">
          <Term label={words.project}>{nameOf(names, a.appId)}</Term>
          <Term label={words.shownOn}>
            <ShownOn a={a} />
          </Term>
          <Term label={words.fromBinary}>
            {a.minBinaryVersion ? <span className="mono-12">{a.minBinaryVersion}</span> : copy.time.empty}
          </Term>
          <Term label={words.starts}>
            <time dateTime={a.startsAt} className="num">
              {formatMoment(new Date(a.startsAt), now)}
            </time>
          </Term>
          <Term label={words.ends}>
            {a.endsAt ? (
              <time dateTime={a.endsAt} className="num">
                {formatMoment(new Date(a.endsAt), now)}
              </time>
            ) : (
              <span className="text-muted-foreground">{words.noEnd}</span>
            )}
          </Term>
          <Term label={words.body}>
            <span className="break-words whitespace-pre-wrap">{a.body}</span>
          </Term>
          <Term label={words.link}>
            {a.url ? (
              <a href={a.url} target="_blank" rel="noreferrer" className="mono-12 break-all text-link">
                {a.url}
              </a>
            ) : (
              copy.time.empty
            )}
          </Term>
          <Term label={words.publishedBy}>{a.createdByName ?? words.removedMember}</Term>
          <Term label={words.published}>
            <RelTime at={a.createdAt} />
          </Term>
        </dl>
        <div className="w-[320px] flex-none self-start lg:sticky lg:top-[72px] max-lg:w-full max-lg:max-w-[320px]">
          <AnnouncementPreview title={a.title} body={a.body} url={a.url} />
        </div>
      </div>

      {layers.layer ? (
        <div key={layers.layer.id}>
          <EndAnnouncementDialog
            announcement={layers.layer.announcement}
            projectName={nameOf(names, a.appId)}
            open={layers.open}
            onClose={layers.close}
            onDone={layers.done}
            onCloseAutoFocus={layers.restoreFocus}
          />
        </div>
      ) : null}
    </>
  )
}
