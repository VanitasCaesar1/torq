import { useRef, useState, type ReactNode } from 'react'
import type { CreateAnnouncementRequest, DashAnnouncement, Platform } from 'torq-protocol'
import { ActionLayer, Estimate } from '@/components/release-actions/layer'
import { copy } from '@/copy'
import { ApiError } from '@/lib/api'
import { formatMoment, stateOf, useAnnouncementWrites, whereText } from '@/lib/announcements'
import { reason } from '@/lib/reason'
import { toast } from '@/lib/toast'

/**
 * A piece of code in a sentence (a chip), in a sentence on a tinted row (a chip with the page fill, because the strip
 * fill nearly matches the info tint), or in a table cell (plain mono).
 */
const code = (text: string, variant: 'chip' | 'tint' | 'mono') =>
  variant !== 'mono' ? (
    <code
      key={text}
      className={`mono rounded-4 px-[5px] py-px text-[0.86em] text-foreground ${variant === 'tint' ? 'bg-background' : 'bg-muted'}`}
    >
      {text}
    </code>
  ) : (
    <span key={text} className="mono-12">
      {text}
    </span>
  )

/**
 * Where an announcement shows, with the platform and the channel in mono: `ios/production`, `ios`, every channel,
 * every platform, `production`, or everywhere. `sentence` reads it after "Apps": `on ios/production`, `everywhere`.
 */
export function WhereInline({
  platform,
  channel,
  sentence = false,
  variant = 'chip',
}: {
  platform: Platform | null
  channel: string | null
  sentence?: boolean
  variant?: 'chip' | 'tint' | 'mono'
}): ReactNode {
  const words = copy.announcements
  if (platform && channel)
    return (
      <>
        {sentence ? 'on ' : null}
        {code(`${platform}/${channel}`, variant)}
      </>
    )
  if (platform)
    return (
      <>
        {sentence ? 'on ' : null}
        {code(platform, variant)}
        {words.everyChannelSuffix}
      </>
    )
  if (channel)
    return (
      <>
        {sentence ? `on ${words.everyPlatformLower}, ` : `${words.everyPlatform}, `}
        {code(channel, variant)}
      </>
    )
  return <>{sentence ? words.everywhereLower : words.everywhere}</>
}

export interface AnnouncementLayerProps {
  open: boolean
  /** Cancel, the close button, Escape and a click outside. Focus goes back to the opener. */
  onClose: () => void
  /** The server answered: the layer leaves, then `after` runs as its exit ends. */
  onDone: (after: () => void) => void
  onCloseAutoFocus: (event: Event) => void
}

/**
 * Publish: who is affected, then the server decides. `Cancel` has the first focus. The announcement reaches devices on
 * their next launch, so the dialog says where and when, and the form waits behind it until the server has answered.
 */
export function PublishAnnouncementDialog({
  request,
  projectName,
  onPublished,
  ...props
}: AnnouncementLayerProps & {
  request: CreateAnnouncementRequest
  /** The project's name, or its app id until it has one. */
  projectName: string
  /** The server answered: the page goes on to the list after the layer has left. */
  onPublished: (announcement: DashAnnouncement) => void
}) {
  const writes = useAnnouncementWrites()
  const words = copy.announcements.publish
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const sent = useRef(false)
  const now = new Date()
  const where = { platform: request.platform ?? null, channel: request.channel ?? null }
  const starts = request.startsAt ? new Date(request.startsAt) : now
  const ends = request.endsAt ? new Date(request.endsAt) : null

  const submit = async () => {
    if (sent.current) return
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      const made = await writes.publish(request)
      props.onDone(() => {
        toast.show(words.toast)
        onPublished(made)
      })
    } catch (error) {
      sent.current = false
      setBusy(false)
      setFailure(`${words.failed} ${reason(error)}`)
    }
  }

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title}
      target={[projectName, whereText(where)]}
      busy={busy}
      failure={failure}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        onClick: () => void submit(),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Estimate footnote={words.footnote}>
        {words.lead}
        <WhereInline {...where} sentence />
        {words.show}
        {words.until(formatMoment(starts, now), ends ? formatMoment(ends, now) : null)}
        {request.minBinaryVersion ? words.older(request.minBinaryVersion) : null}
      </Estimate>
    </ActionLayer>
  )
}

/**
 * End an announcement. Ending is the safe move, so the confirm button is blue. `Cancel` has the first focus. A 404 drops
 * it from the lists with a note, and a 409 (it ended already) says so; any other failure can be tried again.
 */
export function EndAnnouncementDialog({
  announcement,
  projectName,
  ...props
}: AnnouncementLayerProps & { announcement: DashAnnouncement; projectName: string }) {
  const writes = useAnnouncementWrites()
  const words = copy.announcements.endDialog
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const sent = useRef(false)

  const submit = async () => {
    if (sent.current) return
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      await writes.end(announcement.id)
      props.onDone(() => toast.show(words.toast))
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 409)) {
        writes.reload(announcement.id)
        toast.error(error.status === 404 ? copy.announcements.gone : copy.errors.serverSentence(error.message))
        return props.onClose()
      }
      sent.current = false
      setBusy(false)
      setFailure(`${words.failed} ${reason(error)}`)
    }
  }

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title}
      target={[projectName, whereText(announcement)]}
      busy={busy}
      failure={failure}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        onClick: () => void submit(),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Estimate>{words.body(announcement.title)}</Estimate>
    </ActionLayer>
  )
}

/** Whether an announcement can still be ended: it is showing or scheduled. */
export const canEnd = (announcement: DashAnnouncement, now: Date): boolean => stateOf(announcement, now) !== 'ended'
