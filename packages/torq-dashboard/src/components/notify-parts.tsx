import { Ban, CircleCheck, Clock, Ellipsis, Square, TriangleAlert, type LucideIcon } from 'lucide-react'
import { useRef, type ReactNode } from 'react'
import { Icon } from '@/components/icon'
import { Panel } from '@/components/panel'
import { Badge, type Tone } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { notifyCopy } from '@/copy-notifications'
import { statusTone } from '@/lib/notify'
import { useOnline } from '@/lib/online'
import { cn } from '@/lib/utils'

const STATUS_ICON: Record<Tone, LucideIcon> = {
  good: CircleCheck,
  crit: TriangleAlert,
  info: Clock,
  warn: TriangleAlert,
  neutral: Ban,
}

/** A message's or a delivery's status: an icon and a word, always. An unknown status shows as it came. */
export function MessageStatus({ status }: { status: string }) {
  const tone = statusTone(status)
  const words = notifyCopy.status as Record<string, string>
  return (
    <Badge tone={tone} data-status={status}>
      <Icon icon={STATUS_ICON[tone]} size={12} />
      {words[status] ?? status}
    </Badge>
  )
}

/** Whether a workflow is switched on. */
export function WorkflowState({ active }: { active: boolean }) {
  return (
    <Badge tone={active ? 'good' : 'neutral'}>
      <Icon icon={active ? CircleCheck : Square} size={12} />
      {active ? notifyCopy.state.active : notifyCopy.state.off}
    </Badge>
  )
}

/** A term and its value in a Panel: the term on the left from 640 px, above the value under it. */
export function Facts({ children }: { children: ReactNode }) {
  return (
    <Panel className="overflow-clip">
      <dl>{children}</dl>
    </Panel>
  )
}

export function Fact({ term, children, last }: { term: string; children: ReactNode; last?: boolean }) {
  return (
    <div
      className={cn(
        'grid items-start gap-x-4 gap-y-1 px-4 py-3 max-sm:grid-cols-1 sm:min-h-9 sm:grid-cols-[168px_minmax(0,1fr)] sm:py-2',
        !last && 'border-b border-border',
      )}
    >
      <dt className="t-secondary sm:t-cell max-sm:mb-0 sm:text-muted-foreground">{term}</dt>
      <dd className="t-cell min-w-0 break-words">{children}</dd>
    </div>
  )
}

export interface Column<T> {
  head: string
  /** A CSS width for the table's column; the first column takes the rest. */
  width?: number
  cell: (row: T) => ReactNode
  /** The header is read out but not shown (an actions column). */
  hidden?: boolean
  className?: string
}

/**
 * A list as a table from 640 px and as two-line cards under it. `card` draws a row's card: its first line is the
 * row's name and its actions, its second the rest, in `t-secondary`.
 */
export function DataRows<T>({
  rows,
  rowKey,
  columns,
  card,
  rowProps,
}: {
  rows: T[]
  rowKey: (row: T) => string
  columns: Column<T>[]
  card: (row: T) => ReactNode
  rowProps?: (row: T) => Record<string, string>
}) {
  return (
    <>
      <div className="max-sm:hidden">
        <Table className="table-fixed" framed={false}>
          <TableHeader>
            <TableRow className="h-8 hover:bg-transparent">
              {columns.map((column) => (
                <TableHead
                  key={column.head}
                  style={column.width ? { width: column.width } : undefined}
                  className={column.hidden ? 'last:pr-2' : undefined}
                >
                  {column.hidden ? <span className="sr-only">{column.head}</span> : column.head}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={rowKey(row)} {...rowProps?.(row)}>
                {columns.map((column) => (
                  <TableCell
                    key={column.head}
                    align={column.hidden ? 'right' : undefined}
                    className={cn(column.hidden && 'last:pr-2', column.className)}
                  >
                    {column.cell(row)}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <ul className="sm:hidden">
        {rows.map((row) => (
          <li key={rowKey(row)} {...rowProps?.(row)} className="border-b border-border py-2 pr-1 pl-4 last:border-0">
            {card(row)}
          </li>
        ))}
      </ul>
    </>
  )
}

export interface RowAction {
  label: string
  onSelect: (from: HTMLElement | null) => void
  destructive?: boolean
  /** Why it can't be used now, or nothing. The offline reason is added here. */
  disabledReason?: string
  /** The item opens a dialog, which takes focus: the menu must not give it back to its button. */
  opens?: boolean
}

/**
 * The `…` menu of a row. An item that opens a dialog leaves focus to it; one that was only dismissed gives focus back to
 * its button. Every item is off while the browser is offline.
 */
export function RowActions({ label, items }: { label: string; items: RowAction[] }) {
  const online = useOnline()
  const trigger = useRef<HTMLButtonElement | null>(null)
  const chose = useRef(false)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button ref={trigger} variant="ghost" size="icon" aria-label={label} className="coarse:size-11">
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
        {items.map((item) => {
          const why = !online ? copy.errors.offlineTooltip : item.disabledReason
          return (
            <Tooltip key={item.label} content={why} side="left">
              <DropdownMenuItem
                variant={item.destructive ? 'destructive' : undefined}
                aria-disabled={why ? true : undefined}
                onSelect={(event) => {
                  if (why) return event.preventDefault()
                  if (item.opens !== false) chose.current = true
                  item.onSelect(trigger.current)
                }}
              >
                {item.label}
              </DropdownMenuItem>
            </Tooltip>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A machine fact in a cell: mono, cut with an ellipsis, the whole value in the tooltip. */
export function MonoCell({ value }: { value: string }) {
  return (
    <span className="mono-12 block truncate" title={value}>
      {value}
    </span>
  )
}

/** The `Load more` button under a list that has another page. */
export function LoadMore({
  show,
  busy,
  failed,
  what,
  onClick,
}: {
  show: boolean
  busy: boolean
  failed: boolean
  /** What the list holds, for "Couldn't load the messages.". */
  what: string
  onClick: () => void
}) {
  if (!show) return null
  const words = notifyCopy
  return (
    <div className="mt-4 flex flex-col items-center gap-2">
      {failed ? (
        <p role="alert" className="t-secondary text-crit-text">
          {copy.errors.loadFailed(what)}
        </p>
      ) : null}
      <Button variant="secondary" busy={busy} busyLabel={words.loadingMore} onClick={onClick}>
        {words.loadMore}
      </Button>
    </div>
  )
}
