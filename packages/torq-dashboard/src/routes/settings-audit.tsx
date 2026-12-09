import { X } from 'lucide-react'
import type { AuditEntry } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { CopyId } from '@/components/copy-id'
import { Initials } from '@/components/initials'
import { Link } from '@/components/link'
import { PanelError } from '@/components/notices'
import { Panel } from '@/components/panel'
import { RelTime } from '@/components/rel-time'
import { Bar } from '@/components/skeletons'
import { Button } from '@/components/ui/button'
import { Empty } from '@/components/ui/empty'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { copy } from '@/copy'
import { useAuditLog } from '@/lib/api'
import { sentence, whoOf } from '@/lib/audit'
import { EMPTY, shortId } from '@/lib/format'

/** The actor: a member with their initials, a token or the admin token in mono, a check by its name. */
function Who({ entry }: { entry: AuditEntry }) {
  const who = whoOf(entry)
  if (who.kind === 'member')
    return (
      <span className="inline-flex items-center gap-2.5">
        <Initials name={who.name} size={24} />
        <span className="min-w-0 truncate-1">{who.name}</span>
      </span>
    )
  // Actors without an initials circle keep its 24 px slot and gap, so every name starts on one edge.
  return who.kind === 'machine' ? (
    <span className="mono-12 pl-[34px]">{who.label}</span>
  ) : (
    <span className="pl-[34px]">{who.name}</span>
  )
}

/** What the row is on: a release (its id and where it lives), another target's name, or nothing. */
/**
 * The release a row is about. The table gives it a copy button. The phone card does not: at 375 px the button pushes the
 * id and channel onto a line of their own, and the card's whole point is one short line.
 */
function On({ entry, copyButton = true }: { entry: AuditEntry; copyButton?: boolean }) {
  // An experiment's rows are on the experiment, which has its own screen.
  const experiment = entry.action.startsWith('experiment.')
  const path = experiment ? 'x' : 'r'
  const copyWords = experiment ? copy.ids.copyExperiment : copy.ids.copyRelease
  if (entry.channel !== null && entry.target && !copyButton)
    return (
      <span className="inline-flex items-baseline gap-2">
        <Link href={`/${path}/${entry.target}`} className="mono-12 font-medium" title={entry.target}>
          {shortId(entry.target)}
        </Link>
        <span className="mono-12 text-muted-foreground">{entry.channel}</span>
      </span>
    )
  if (entry.channel !== null && entry.target)
    return (
      <span className="inline-flex max-w-full items-center gap-2">
        <Link href={`/${path}/${entry.target}`} className="mono-12 flex-none font-medium" title={entry.target}>
          {shortId(entry.target)}
        </Link>
        <CopyId id={entry.target} label={`${copyWords} ${shortId(entry.target)}`} />
        <span className="mono-12 min-w-0 truncate-1 text-muted-foreground" title={entry.channel}>
          {entry.channel}
        </span>
      </span>
    )
  if (entry.target) return <span className="min-w-0 truncate-1">{entry.target}</span>
  return <span className="text-subtle">{EMPTY}</span>
}

/** Clearing the filter removes the button that had focus, so focus goes to the page's heading. */
function clearAndFocus(onClear: () => void): void {
  onClear()
  document.getElementById('page-title')?.focus({ preventScroll: true })
}

/** The clear button is 24 px; under a finger its hit area grows to 44 px with a pseudo-element, not a larger box. */
function Chip({ target, onClear }: { target: string; onClear: () => void }) {
  return (
    <div className="mb-4 flex">
      <span
        data-slot="filter-chip"
        className="t-cell inline-flex h-7 items-center gap-1.5 rounded-6 bg-muted pr-1 pl-2.5 text-foreground"
      >
        {copy.auditLog.chip} <span className="mono-12">{shortId(target)}</span>
        <button
          type="button"
          aria-label={copy.auditLog.clearFilter}
          onClick={() => clearAndFocus(onClear)}
          className="relative inline-flex size-6 items-center justify-center rounded-4 text-muted-foreground before:absolute before:-inset-2.5 before:hidden before:content-[''] hover:bg-accent hover:text-foreground coarse:before:block"
        >
          <Icon icon={X} size={12} />
        </button>
      </span>
    </div>
  )
}

function Skeleton() {
  return (
    <div aria-hidden="true">
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="flex h-10 items-center gap-6 border-b border-border px-4 last:border-0">
          <Bar width={64} />
          <Bar width={120} />
          <Bar width="30%" />
        </div>
      ))}
    </div>
  )
}

/**
 * Settings → Audit: every change, newest first, 50 rows at a time. `target` is the one filter, a release's id, reached
 * from the release page's "View all"; it shows as a chip above the table. A phone gets a card for each row.
 */
export function Audit({ target, onClear }: { target: string | undefined; onClear: () => void }) {
  const log = useAuditLog(target)
  const entries = log.data?.pages.flatMap((page) => page.entries) ?? []
  const words = copy.auditLog
  const c = words.columns

  return (
    <>
      {target ? <Chip target={target} onClear={onClear} /> : null}
      <Panel className="overflow-clip" aria-label={words.table} aria-busy={log.isPending || undefined} role="region">
        {log.isPending ? (
          <Skeleton />
        ) : log.isError && entries.length === 0 ? (
          <PanelError
            what={copy.errors.what.audit}
            error={log.error}
            onRetry={() => void log.refetch()}
            retrying={log.isFetching}
          />
        ) : entries.length === 0 ? (
          <Empty level={2} title={target ? words.emptyFiltered.title : words.empty.title}>
            {target ? words.emptyFiltered.line : words.empty.line}
          </Empty>
        ) : (
          <>
            <div className="max-sm:hidden">
              <Table className="table-fixed" framed={false}>
                <TableHeader>
                  <TableRow className="h-8 hover:bg-transparent">
                    <TableHead className="w-[104px]">{c.when}</TableHead>
                    <TableHead className="w-[200px]">{c.who}</TableHead>
                    <TableHead>{c.what}</TableHead>
                    <TableHead className="w-[224px]">{c.on}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {entries.map((entry) => (
                    <TableRow key={entry.id}>
                      <TableCell>
                        <RelTime at={entry.at} />
                      </TableCell>
                      <TableCell>
                        <Who entry={entry} />
                      </TableCell>
                      <TableCell className="truncate-1" title={sentence(entry)}>
                        {sentence(entry)}
                      </TableCell>
                      <TableCell>
                        <On entry={entry} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <ul className="sm:hidden">
              {entries.map((entry) => (
                <li key={entry.id} className="border-b border-border px-4 py-3 last:border-0">
                  <div className="flex items-baseline gap-3">
                    <span className="t-cell min-w-0 flex-1 font-medium">{sentence(entry)}</span>
                    <span className="t-secondary flex-none">
                      <RelTime at={entry.at} />
                    </span>
                  </div>
                  <div className="t-secondary mt-1 flex flex-wrap items-center gap-x-1.5">
                    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                      <WhoCard entry={entry} />
                      {entry.target ? <span className="text-subtle">·</span> : null}
                    </span>
                    {entry.target ? <On entry={entry} copyButton={false} /> : null}
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </Panel>
      {log.hasNextPage ? (
        <div className="mt-4 flex flex-col items-center gap-2">
          {log.isFetchNextPageError ? (
            <p role="alert" className="t-secondary text-crit-text">
              {copy.errors.loadFailed(copy.errors.what.audit)}
            </p>
          ) : null}
          <Button
            variant="secondary"
            busy={log.isFetchingNextPage}
            busyLabel={words.loadingOlder}
            onClick={() => void log.fetchNextPage()}
          >
            {words.loadOlder}
          </Button>
        </div>
      ) : null}
    </>
  )
}

/** The card's actor: the same as the table's, without the avatar slot a plain name keeps in a column. */
function WhoCard({ entry }: { entry: AuditEntry }) {
  const who = whoOf(entry)
  if (who.kind === 'member')
    return (
      <span className="inline-flex items-center gap-2">
        <Initials name={who.name} size={24} />
        {who.name}
      </span>
    )
  return who.kind === 'machine' ? <span className="mono-12">{who.label}</span> : <span>{who.name}</span>
}
