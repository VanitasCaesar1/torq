import { useRef, useState } from 'react'
import type { DashPasskey } from 'torq-protocol'
import { ActionLayer, Estimate } from '@/components/release-actions/layer'
import { copy } from '@/copy'
import { ApiError } from '@/lib/api'
import { usePasskeyWrites } from '@/lib/passkey-writes'
import { PasskeyError } from '@/lib/passkeys'
import { reason } from '@/lib/reason'
import { toast } from '@/lib/toast'

/** What a failed passkey step says: the passkey's own words (cancelled, unsupported), else the server's or the network's. */
export const passkeyFailure = (error: unknown, what: string): string =>
  error instanceof PasskeyError ? error.message : `${what} ${reason(error)}`

/**
 * Remove one of the member's passkeys. The passkey check comes first when the member hasn't had one in the last 5
 * minutes: the button reads "Waiting for your passkey…", then the passkey goes. A check that was cancelled, or a
 * refusal (the last passkey, 409), shows in the dialog and can be tried again.
 */
export function RemovePasskeyDialog({
  passkey,
  open,
  onClose,
  onDone,
  onCloseAutoFocus,
}: {
  passkey: DashPasskey
  open: boolean
  onClose: () => void
  onDone: (toast: () => void) => void
  onCloseAutoFocus: (event: Event) => void
}) {
  const writes = usePasskeyWrites()
  const words = copy.passkeys.removeDialog
  const [busy, setBusy] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const sent = useRef(false)

  const remove = async () => {
    if (sent.current) return
    sent.current = true
    setBusy(true)
    setWaiting(false)
    setFailure(null)
    try {
      await writes.remove(passkey.id, () => setWaiting(true))
      onDone(() => toast.show(copy.toast.passkeyRemoved))
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        writes.reload()
        toast.error(words.gone)
        onClose()
        return
      }
      sent.current = false
      setBusy(false)
      setWaiting(false)
      setFailure(passkeyFailure(error, words.failed))
    }
  }

  return (
    <ActionLayer
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={words.title}
      busy={busy}
      failure={failure}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: waiting ? copy.quiet.waiting : words.busy,
        variant: 'danger',
        onClick: () => void remove(),
      }}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <Estimate>{words.body}</Estimate>
    </ActionLayer>
  )
}
