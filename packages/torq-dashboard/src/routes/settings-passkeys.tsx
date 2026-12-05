import { useRef, useState } from 'react'
import type { DashPasskey } from 'torq-protocol'
import { PanelError } from '@/components/notices'
import { Panel } from '@/components/panel'
import { passkeyFailure, RemovePasskeyDialog } from '@/components/passkey-dialogs'
import { CritRow } from '@/components/quiet'
import { RelTime } from '@/components/rel-time'
import { SectionAction } from '@/components/section-action'
import { Bar } from '@/components/skeletons'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { usePasskeys } from '@/lib/api'
import { formatRelative } from '@/lib/time'
import { useLayers } from '@/lib/layers'
import { useOnline } from '@/lib/online'
import { MAX_PASSKEYS, usePasskeyWrites } from '@/lib/passkey-writes'
import { toast } from '@/lib/toast'

type Layer = { kind: 'remove'; passkey: DashPasskey }

function Skeleton() {
  return (
    <div aria-hidden="true">
      {[0, 1].map((i) => (
        <div key={i} className="flex h-14 items-center justify-between border-b border-border px-4 last:border-0">
          <div className="flex flex-col gap-2">
            <Bar width={160} />
            <Bar width={96} />
          </div>
          <Bar width={56} />
        </div>
      ))}
    </div>
  )
}

/**
 * Settings → Passkeys (every member, their own). `Add a passkey` and, on each row, `Remove`. Both need a passkey check
 * in the last 5 minutes, which the console asks for when the server says so. The only passkey can't be removed, and a
 * member can have up to 10.
 */
export function Passkeys() {
  const passkeys = usePasskeys()
  const online = useOnline()
  const layers = useLayers<Layer>()
  const writes = usePasskeyWrites()
  const words = copy.passkeys
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const sent = useRef(false)
  const list = passkeys.data?.passkeys ?? []
  const failed = passkeys.isError && !passkeys.data
  const full = list.length >= MAX_PASSKEYS
  const only = list.length === 1
  const addWhy = !online ? copy.errors.offlineTooltip : full ? words.max(MAX_PASSKEYS) : null

  const add = async () => {
    if (sent.current || addWhy !== null) return
    sent.current = true
    setAdding(true)
    setError(null)
    try {
      await writes.add()
      toast.show(copy.toast.passkeyAdded)
    } catch (e) {
      setError(passkeyFailure(e, words.addFailed))
    } finally {
      sent.current = false
      setAdding(false)
    }
  }

  return (
    <>
      <SectionAction>
        <Tooltip content={addWhy}>
          <Button
            variant="primary"
            data-action="add-passkey"
            aria-disabled={addWhy !== null || undefined}
            busy={adding}
            busyLabel={copy.quiet.waiting}
            onClick={() => void add()}
          >
            {words.add}
          </Button>
        </Tooltip>
      </SectionAction>

      {error ? (
        <div className="mb-4">
          <CritRow>{error}</CritRow>
        </div>
      ) : null}

      <Panel
        className="overflow-clip"
        role="region"
        aria-label={words.list}
        aria-busy={passkeys.isPending || undefined}
      >
        {passkeys.isPending ? (
          <Skeleton />
        ) : failed ? (
          <PanelError
            what={copy.errors.what.passkeys}
            error={passkeys.error}
            onRetry={() => void passkeys.refetch()}
            retrying={passkeys.isFetching}
          />
        ) : (
          <ul>
            {list.map((passkey) => {
              const added = new Date(passkey.createdAt)
              const why = !online ? copy.errors.offlineTooltip : only ? words.only : null
              return (
                <li
                  key={passkey.id}
                  data-passkey={passkey.id}
                  className="flex min-h-14 items-center gap-4 border-b border-border px-4 py-2 last:border-0"
                >
                  <div className="min-w-0 flex-1">
                    <p className="t-cell font-medium">
                      {words.added} <RelTime at={added} />.
                    </p>
                    {passkey.lastUsedAt ? (
                      <p className="t-secondary">
                        {words.lastUsed} <RelTime at={passkey.lastUsedAt} />
                      </p>
                    ) : null}
                  </div>
                  <Tooltip content={why} side="left">
                    <Button
                      variant="ghost"
                      aria-label={words.removeFor(formatRelative(added, new Date()))}
                      aria-disabled={why !== null || undefined}
                      data-action="remove-passkey"
                      className="text-muted-foreground coarse:min-h-11"
                      onClick={(event) => why === null && layers.show({ kind: 'remove', passkey }, event.currentTarget)}
                    >
                      {words.remove}
                    </Button>
                  </Tooltip>
                </li>
              )
            })}
          </ul>
        )}
      </Panel>

      {layers.layer ? (
        <div key={layers.layer.id}>
          <RemovePasskeyDialog
            passkey={layers.layer.passkey}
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
