import { useRef, useState } from 'react'
import { ActionLayer, Estimate } from '@/components/release-actions/layer'
import { copy } from '@/copy'
import { shortId } from '@/lib/format'
import { reason } from '@/lib/reason'
import { useReportWrites } from '@/lib/reports'
import { toast } from '@/lib/toast'

const words = copy.feedback.erase

/**
 * Erase this install (owner): every report the install sent to the project, with its messages, tags and screenshots.
 * `Cancel` has the first focus. Nothing is undone and nothing is shown as done until the server answers: then the layer
 * leaves, the page goes back to the list, and a plain toast says how many reports went. A failure leaves the dialog
 * open
 * with the server's reason and `Try again`.
 */
export function EraseInstallDialog({
  appId,
  projectName,
  installId,
  open,
  onClose,
  onErased,
  onCloseAutoFocus,
}: {
  appId: string
  /** What the project is called in the console. */
  projectName: string
  installId: string
  open: boolean
  onClose: () => void
  /** The server has erased `count` reports: the page goes back to the list. */
  onErased: (count: number) => void
  onCloseAutoFocus: (event: Event) => void
}) {
  const writes = useReportWrites()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  // One request leaves per press. It is cleared only by a failure the owner can try again.
  const sent = useRef(false)

  const erase = async () => {
    if (sent.current) return
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      const count = await writes.erase(appId, installId)
      onErased(count)
      toast.show(words.toast(count))
    } catch (error) {
      sent.current = false
      setBusy(false)
      setFailure(`${words.failed} ${reason(error)}`)
    }
  }

  return (
    <ActionLayer
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={words.title}
      target={[shortId(installId), projectName]}
      busy={busy}
      failure={failure}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        variant: 'danger',
        onClick: () => void erase(),
      }}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <Estimate>{words.body(projectName)}</Estimate>
    </ActionLayer>
  )
}
