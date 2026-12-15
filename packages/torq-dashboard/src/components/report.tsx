import { Copy, TriangleAlert, X } from 'lucide-react'
import { Dialog as DialogPrimitive } from 'radix-ui'
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import type { FeedbackDetail, FeedbackMessage } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { Initials } from '@/components/initials'
import { Link, inlineLink } from '@/components/link'
import { RelTime } from '@/components/rel-time'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { EMPTY, formatInt, shortId } from '@/lib/format'
import { mailtoHref } from '@/lib/mailto'
import { useOnline } from '@/lib/online'
import { reason } from '@/lib/reason'
import { useReportWrites } from '@/lib/reports'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'

const words = copy.feedback

/** The address of a report's screenshot. */
export const screenshotSrc = (appId: string, number: number) =>
  `/v1/dash/items/${encodeURIComponent(appId)}/${number}/screenshot`

/**
 * The thread, oldest first. The app user's own message is first: the server writes it with the report, and a report
 * that
 * has none (an older row) gets one made from what it holds, so the thread always starts with the words that were sent.
 */
export function threadOf(report: FeedbackDetail, messages: FeedbackMessage[] | undefined): FeedbackMessage[] {
  const list = messages ?? []
  if (list[0]?.author === 'app-user') return list
  return [{ id: 0, author: 'app-user', authorName: null, body: report.message, at: report.createdAt }, ...list]
}

/**
 * One message: no bubble and no fill. Line 1 (12/16) has the author in 500 foreground and the time in muted (subtle
 * fails contrast on the page fill), 8 px
 * apart; line 2 the body in 14/20, kept as it was typed. A team reply sits 12 px in behind a 2 px rule: the only
 * difference.
 */
export function Message({ message }: { message: FeedbackMessage }) {
  const fromApp = message.author === 'app-user'
  return (
    <li
      data-slot="message"
      data-from={fromApp ? 'app-user' : 'team'}
      className={cn(!fromApp && 'border-l-2 border-rule-strong pl-3')}
    >
      <p className="t-secondary flex items-center gap-2">
        {!fromApp && message.authorName ? <Initials name={message.authorName} size={20} /> : null}
        <span className="font-medium text-foreground">
          {fromApp ? words.appUser : (message.authorName ?? words.team)}
        </span>
        <span className="text-muted-foreground">
          <RelTime at={message.at} />
        </span>
      </p>
      <p className="t-body mt-1 max-w-[68ch] whitespace-pre-wrap [text-wrap:pretty]" data-slot="message-body">
        {message.body}
      </p>
    </li>
  )
}

const FailureRow = ({ children }: { children: ReactNode }) => (
  <p
    role="alert"
    className="t-cell mb-3 flex items-start gap-2 rounded-6 border border-crit-border bg-crit-tint px-3 py-2 text-crit-text"
  >
    <span className="mt-0.5 flex-none text-crit-icon">
      <Icon icon={TriangleAlert} />
    </span>
    <span className="min-w-0">{children}</span>
  </p>
)

/** The textarea's height: 80 px, growing with its text to 240 px, then it scrolls. */
const MIN_HEIGHT = 80
const MAX_HEIGHT = 240

/**
 * The reply box. A reply reaches another person and can't be unsent, so it waits for the server: the button reads
 * "Sending…", and then the message joins the thread and the box clears. There is no toast. On a failure the text stays,
 * and a critical row says why above the button. Cmd or Ctrl and Enter send. A viewer sees the box disabled, with the
 * tooltip that says who can reply.
 */
export function ReplyBox({ appId, number, canReply }: { appId: string; number: number; canReply: boolean }) {
  const writes = useReportWrites()
  const online = useOnline()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [sent, setSent] = useState(false)
  const box = useRef<HTMLTextAreaElement | null>(null)
  // One request leaves per press: a second press while the first is out does nothing.
  const inFlight = useRef(false)
  const empty = text.trim() === ''
  const why = !canReply ? words.reply.viewerTip : !online ? copy.errors.offlineTooltip : undefined

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, el.scrollHeight))}px`
    el.style.overflowY = el.scrollHeight > MAX_HEIGHT ? 'auto' : 'hidden'
  }, [text])

  const send = async () => {
    if (inFlight.current || empty || why !== undefined) return
    inFlight.current = true
    setBusy(true)
    setFailure(null)
    setSent(false)
    try {
      await writes.reply(appId, number, text.trim())
      setText('')
      setSent(true)
    } catch (error) {
      setFailure(words.reply.failed(reason(error)))
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void send()
    }
  }

  const count = text.length >= words.reply.countFrom
  return (
    <div data-slot="reply">
      <label htmlFor="reply-body" className="t-secondary block font-medium text-foreground">
        {words.reply.label}
      </label>
      <Tooltip content={!canReply ? why : undefined} side="top">
        <div className="mt-1.5">
          <Textarea
            ref={box}
            id="reply-body"
            rows={3}
            value={text}
            maxLength={words.reply.limit}
            disabled={!canReply}
            readOnly={busy}
            aria-describedby="reply-help"
            onChange={(event) => {
              setText(event.target.value)
              setSent(false)
            }}
            onKeyDown={onKeyDown}
            className="min-h-20 resize-none disabled:pointer-events-none"
          />
        </div>
      </Tooltip>
      <p id="reply-help" className="t-secondary mt-1.5 flex justify-between gap-4">
        <span>{words.reply.help}</span>
        {count ? (
          <span className="num flex-none" data-slot="reply-count">
            {`${formatInt(text.length)} of ${formatInt(words.reply.limit)}`}
          </span>
        ) : null}
      </p>
      <div className="mt-3">
        {failure ? <FailureRow>{failure}</FailureRow> : null}
        <Tooltip content={why}>
          <Button
            variant="primary"
            disabled={empty || why !== undefined}
            busy={busy}
            busyLabel={words.reply.sending}
            data-action="send-reply"
            onClick={() => void send()}
          >
            {words.reply.send}
          </Button>
        </Tooltip>
      </div>
      <p role="status" className="sr-only">
        {sent ? words.reply.sent : ''}
      </p>
    </div>
  )
}

/** The reserved box until the image has told its own size: a portrait phone shot. */
const PHONE_RATIO = 9 / 19.5

/**
 * The screenshot: a button that opens the lightbox. The box keeps the image's aspect ratio (at most 360 px high, and
 * 240 px wide beside the thread or 320 under 1,024 px) and shows the strip fill until the image is in. The report
 * doesn't
 * say how big the image is, so the box holds a phone's shape until the image has loaded, then takes the image's own.
 */
export function Screenshot({ appId, number }: { appId: string; number: number }) {
  const [ratio, setRatio] = useState<number | null>(null)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement | null>(null)
  const src = screenshotSrc(appId, number)
  if (failed) {
    return (
      <p className="t-secondary rounded-8 border border-border bg-muted px-3 py-2" data-slot="screenshot-error">
        {words.screenshot.unavailable}
      </p>
    )
  }
  const shape = ratio ?? PHONE_RATIO
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-label={words.screenshot.open}
        data-slot="screenshot"
        onClick={() => setOpen(true)}
        style={{ width: `min(var(--shot-w), ${360 * shape}px)`, aspectRatio: `${shape}` }}
        className="block max-w-full overflow-hidden rounded-8 border border-border bg-muted [--shot-w:320px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring lg:[--shot-w:240px]"
      >
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          className="block size-full object-cover"
          onLoad={(event) => {
            const { naturalWidth, naturalHeight } = event.currentTarget
            if (naturalWidth > 0 && naturalHeight > 0) setRatio(naturalWidth / naturalHeight)
          }}
          onError={() => setFailed(true)}
        />
      </button>
      <Lightbox src={src} open={open} onOpenChange={setOpen} returnTo={button} />
    </>
  )
}

/**
 * The lightbox: a dialog with no chrome. The scrim, the image (at most the viewport less 48 px across and 96 px down,
 * radius 8) and a 28 px close button on a raised circle, 12 px from the viewport's top right. The button sits outside
 * the
 * dialog's content, where Radix leaves the page unclickable, so it asks for pointer events itself. Escape, a click
 * outside and
 * the button close it. It enters like a dialog.
 */
function Lightbox({
  src,
  open,
  onOpenChange,
  returnTo,
}: {
  src: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The screenshot button: focus goes back to it, though Safari doesn't focus a button when it is clicked. */
  returnTo: RefObject<HTMLButtonElement | null>
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay data-slot="dialog-overlay" className="motion-scrim fixed inset-0 z-60 bg-scrim" />
        <DialogPrimitive.Content
          data-slot="lightbox"
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            returnTo.current?.focus({ preventScroll: true })
          }}
          className="motion-dialog fixed top-1/2 left-1/2 z-60 -translate-x-1/2 -translate-y-1/2 outline-none"
        >
          <DialogPrimitive.Title className="sr-only">{words.screenshot.lightbox}</DialogPrimitive.Title>
          <img
            src={src}
            alt={words.screenshot.alt}
            className="block max-h-[calc(100dvh-96px)] max-w-[calc(100dvw-48px)] rounded-8"
          />
        </DialogPrimitive.Content>
        <DialogPrimitive.Close asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label={copy.actions.close}
            data-slot="lightbox-close"
            className="pointer-events-auto fixed top-3 right-3 z-70 size-7 rounded-[14px] bg-popover shadow-menu coarse:size-11"
          >
            <Icon icon={X} />
          </Button>
        </DialogPrimitive.Close>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

/** The device fields' one-column list beside the thread, and a two-column list (terms in 140 px) under 1,024 px. */
function Fields({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl data-slot="device-fields" aria-label={words.fields.label}>
      {rows.map(([term, value]) => (
        <div
          key={term}
          className="grid min-h-8 grid-cols-[140px_minmax(0,1fr)] items-baseline gap-x-3 py-1 lg:mt-3 lg:block lg:min-h-0 lg:py-0 lg:first:mt-0"
        >
          <dt className="t-secondary">{term}</dt>
          <dd className="t-cell min-w-0 break-words lg:mt-0.5">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** The install id as eight characters and an ellipsis in mono, with a button that copies the whole id. */
function Install({ id }: { id: string }) {
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(id)
    } catch {
      return toast.error(copy.errors.copyFailed)
    }
    toast.show(copy.toast.copied)
  }
  return (
    <span className="flex items-center gap-1">
      <span className="mono-12" title={id} data-slot="install-id">
        {shortId(id)}
      </span>
      <Button
        variant="ghost"
        size="icon"
        aria-label={words.fields.copyInstall}
        className="size-6 coarse:size-11"
        onClick={() => void onCopy()}
      >
        <Icon icon={Copy} size={14} />
      </Button>
    </span>
  )
}

/** The device fields: channel, binary, release, screen, device, locale, email and install. */
export function DeviceFields({ report }: { report: FeedbackDetail }) {
  const f = words.fields
  const mono = (text: string) => <span className="mono-12">{text}</span>
  const device = [report.model, report.os].filter((part): part is string => Boolean(part))
  return (
    <Fields
      rows={[
        [f.channel, mono(`${report.platform}/${report.channel}`)],
        [f.binary, mono(report.binaryVersion)],
        [
          f.release,
          report.updateId ? (
            <Link href={`/r/${report.updateId}`} className="mono-12" title={report.updateId}>
              {shortId(report.updateId)}
            </Link>
          ) : (
            f.storeBuild
          ),
        ],
        [f.screen, report.screen ?? EMPTY],
        [f.device, device.length > 0 ? device.join(' · ') : EMPTY],
        [f.locale, report.locale ? mono(report.locale) : EMPTY],
        [f.email, report.email ? <MailLink email={report.email} /> : EMPTY],
        [f.install, <Install key="install" id={report.installId} />],
      ]}
    />
  )
}

/** The sender's address, as a mail link only when it is a plain address. */
function MailLink({ email }: { email: string }) {
  const href = mailtoHref(email)
  return href ? (
    <a href={href} className={cn(inlineLink, 'break-all')}>
      {email}
    </a>
  ) : (
    <span className="break-all">{email}</span>
  )
}

/**
 * A report's body. From 1,024 px two columns, `minmax(0, 1fr)` and 240 px, 32 px apart: the thread and the reply box on
 * the left, the screenshot and the device fields on the right. Under it, one column. The document order is the same in
 * both: the first message, the screenshot and fields, the rest of the thread, the reply box.
 */
export function ReportBody({
  appId,
  number,
  report,
  messages,
  canReply,
}: {
  appId: string
  number: number
  report: FeedbackDetail
  messages: FeedbackMessage[] | undefined
  canReply: boolean
}) {
  const thread = threadOf(report, messages)
  const first = thread[0]!
  const rest = thread.slice(1)
  return (
    <div
      data-slot="report-body"
      className="mt-6 grid gap-x-8 gap-y-6 lg:grid-cols-[minmax(0,1fr)_240px] lg:grid-rows-[auto_auto_1fr]"
    >
      <ul aria-label={words.thread} className="lg:col-start-1 lg:row-start-1">
        <Message message={first} />
      </ul>
      <div data-slot="report-side" className="lg:col-start-2 lg:row-span-3 lg:row-start-1">
        {report.hasScreenshot ? <Screenshot appId={appId} number={number} /> : null}
        <div className={cn(report.hasScreenshot && 'mt-5')}>
          <DeviceFields report={report} />
        </div>
      </div>
      {rest.length > 0 ? (
        <ul className="flex flex-col gap-5 lg:col-start-1 lg:row-start-2" aria-label={words.thread} data-slot="thread">
          {rest.map((message) => (
            <Message key={message.id} message={message} />
          ))}
        </ul>
      ) : null}
      <div className={cn('lg:col-start-1', rest.length > 0 ? 'lg:row-start-3' : 'lg:row-start-2')}>
        <ReplyBox appId={appId} number={number} canReply={canReply} />
      </div>
    </div>
  )
}
