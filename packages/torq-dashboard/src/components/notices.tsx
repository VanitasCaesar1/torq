import { useQueryClient } from '@tanstack/react-query'
import { TriangleAlert, WifiOff } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { Icon } from '@/components/icon'
import { Link } from '@/components/link'
import { Alert } from '@/components/ui/alert'
import { Panel } from '@/components/panel'
import { Button } from '@/components/ui/button'
import { Empty } from '@/components/ui/empty'
import { copy } from '@/copy'
import { ApiError } from '@/lib/api'
import type { ChecksBanner as ChecksState } from '@/lib/checks'
import { formatClock, formatClockOrDate } from '@/lib/time'
import { useIsPhone } from '@/lib/platform'
import { toast } from '@/lib/toast'

/** The neutral banner under the top bar while the browser is offline: no link, `role="status"`. */
export function OfflineBanner({ since }: { since: Date }) {
  return (
    <Alert tone="neutral" role="status" icon={<Icon icon={WifiOff} />} data-slot="offline-banner">
      {copy.errors.offline(formatClock(since))}
    </Alert>
  )
}

/**
 * The warning banner under the top bar when the checks job is late: no run has finished `ok` yet, or the last one is over
 * 60 minutes old. It links to Settings → Deployment, which every member can read. A time from an earlier day names the
 * day, so "since 10:42" is never a guess between today and yesterday. `role="status"`, as the offline banner has, which
 * also keeps it inside a landmark for the screen reader.
 */
export function ChecksBanner({ state, now }: { state: ChecksState; now: Date }) {
  return (
    <Alert
      tone="warn"
      role="status"
      icon={<Icon icon={TriangleAlert} />}
      data-slot="checks-banner"
      action={
        <Link href="/settings/deployment" className="underline-offset-2 hover:underline">
          {copy.settings.names.deployment}
        </Link>
      }
    >
      {state.kind === 'never' ? copy.errors.checksNever : copy.errors.checksLate(formatClockOrDate(state.since, now))}
    </Alert>
  )
}

/** An error inside a Panel: the empty layout with a critical triangle, the API's own message, and `Try again`. */
export function PanelError({
  what,
  error,
  onRetry,
  retrying,
}: {
  what: string
  error: unknown
  onRetry: () => void
  retrying?: boolean
}) {
  const message = error instanceof ApiError && error.code !== 'offline' ? error.message : copy.errors.networkLine
  return (
    <Empty
      level={2}
      icon={TriangleAlert}
      tone="crit"
      title={copy.errors.loadFailed(what)}
      action={
        <Button onClick={onRetry} busy={retrying} busyLabel={copy.actions.retrying}>
          {copy.actions.tryAgain}
        </Button>
      }
    >
      {message}
    </Empty>
  )
}

/**
 * A failed refresh keeps the data and adds one row per page: 40 px high, padding 0 8 0 16, "Couldn't refresh. Showing
 * data from 10:42." and `Retry`. No icon, no tint: the data on screen is still good. It is announced once through the
 * live region. If the member has scrolled past where the row sits, the scroll moves by the row's height plus the 16 px
 * after it, so nothing under their pointer moves. A phone's row wraps to two lines (56 px) with a 44 px button.
 */
export function StaleRow({ since, onRetry, retrying }: { since: Date; onRetry: () => void; retrying: boolean }) {
  const phone = useIsPhone()
  const row = useRef<HTMLDivElement | null>(null)
  // The row arrives above the content: if the page is scrolled, the content is pushed down by its box, so scroll by it.
  useLayoutEffect(() => {
    const box = row.current
    if (!box || window.scrollY === 0) return
    const height = box.offsetHeight + 16
    window.scrollBy(0, height)
    return () => window.scrollBy(0, -height)
  }, [])
  return (
    <div
      ref={row}
      data-slot="stale-row"
      className="t-cell mb-4 flex min-h-10 items-center justify-between gap-3 rounded-10 border border-border bg-card py-1 pr-2 pl-4"
    >
      <span role="status" className="min-w-0">
        {copy.errors.refreshFailed(formatClock(since))}
      </span>
      <Button
        variant="secondary"
        size={phone ? 'default' : 'sm'}
        onClick={onRetry}
        busy={retrying}
        busyLabel={copy.actions.retrying}
        className="flex-none"
      >
        {copy.actions.retry}
      </Button>
    </div>
  )
}

/** Cancels every active query: the one Retry for a page. */
export function useRefetchActive() {
  const client = useQueryClient()
  return () => client.refetchQueries({ type: 'active' })
}

/**
 * Says a dialog's code didn't load, in a toast with `Try again` (which loads it again). The dialogs' layers sit at the
 * bottom of a page, out of sight of the button the member pressed, so the notice can't be part of the page. It draws
 * nothing itself, and the toast goes when this does.
 */
export function DialogLoadFailed({ retry }: { retry: () => void }) {
  const again = useRef(retry)
  again.current = retry
  useEffect(() => {
    const id = toast.errorWithAction(copy.errors.dialogFailed, {
      label: copy.actions.tryAgain,
      onAction: () => again.current(),
    })
    return () => {
      toast.dismiss(id)
    }
  }, [])
  return null
}

/** A lazy section that didn't load: the panel error with `Try again`, which loads it again. */
export function SectionFailed({ what, retry }: { what: string; retry: () => void }) {
  return (
    <Panel>
      <PanelError what={what} error={null} onRetry={retry} />
    </Panel>
  )
}
