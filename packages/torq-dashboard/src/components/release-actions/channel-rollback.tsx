import { Suspense, useRef, useState } from 'react'
import { LazyBoundary, retryableLazy } from '@/components/lazy-boundary'
import { DialogLoadFailed } from '@/components/notices'
import type { Snapshot } from '@/components/release-actions/dialogs'
import { restoreFocus } from '@/components/release-actions/focus'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { useMe, useReleases, type ChannelKey } from '@/lib/api'
import { basisOf } from '@/lib/estimates'
import { useIdleLoad } from '@/lib/idle-load'
import { useOnline } from '@/lib/online'
import { motion } from '@/motion.generated'

// Its own module, apart from the release page's actions, so the channel page's first load carries this button only.
const loadDialogs = () => import('@/components/release-actions/dialogs')
const RollbackDialog = retryableLazy(() => loadDialogs().then((m) => ({ default: m.RollbackDialog })))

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
