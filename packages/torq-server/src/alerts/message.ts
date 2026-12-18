// What a notification says (dashboard.md, "Notifications"): one notice, written for a webhook, for Slack and for Discord.
// Everything an app or a device can influence (an app id, a channel, a title that quotes a report) is escaped for the
// place it lands. The bodies are built here and sent by `deliver.ts`.
import type { WebhookBody } from 'torq-protocol'

/** One message to send. It is built from an item's row, or by `testNotice`. */
export interface Notice {
  type: WebhookBody['type']
  deployment: string
  sentAt: string
  appId: string
  number: number
  kind: string
  severity: string
  state: string
  title: string
  platform: string | null
  channel: string | null
  releaseId: string | null
  /** The release's label; null when the item names no release. */
  label: number | null
  /** The console's address; null when no one has added a target through the console yet (so no link can be made). */
  consoleUrl: string | null
  /** The release is rolling out: live and under 100%. Only then does an alert carry a Pause link. */
  rollingOut: boolean
  firstAt: string
  lastAt: string
  detail: Record<string, unknown> | null
}

/** The link to an item in the console. */
export function itemUrl(notice: Notice): string | null {
  if (notice.consoleUrl === null) return null
  return `${notice.consoleUrl}/inbox/${encodeURIComponent(notice.appId)}/${notice.number}`
}

/** The link that opens the Pause confirmation. It changes nothing by itself. */
export function pauseUrl(notice: Notice): string | null {
  const url = itemUrl(notice)
  return url !== null && notice.severity === 'alert' && notice.rollingOut ? `${url}?confirm=pause` : null
}

/** The webhook body: `{ type, deployment, sentAt, item }`. */
export function webhookBody(notice: Notice): WebhookBody {
  const pause = pauseUrl(notice)
  return {
    type: notice.type,
    deployment: notice.deployment,
    sentAt: notice.sentAt,
    item: {
      appId: notice.appId,
      number: notice.number,
      kind: notice.kind,
      severity: notice.severity,
      state: notice.state,
      title: notice.title,
      platform: notice.platform,
      channel: notice.channel,
      releaseId: notice.releaseId,
      label: notice.label,
      url: itemUrl(notice),
      ...(pause === null ? {} : { pauseUrl: pause }),
      firstAt: notice.firstAt,
      lastAt: notice.lastAt,
      detail: notice.detail,
    },
  }
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const percent = (fraction: number) => `${Math.round(fraction * 1000) / 10}%`

/** A launch count as the checks store it, `{ failed, n, rate }`, as "20 of 100 (20%)". */
function launches(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null
  const { failed, n, rate } = value as Record<string, unknown>
  if (!isNumber(failed) || !isNumber(n) || !isNumber(rate)) return null
  return `${failed} of ${n} (${percent(rate)})`
}

const NOT_AUTHENTICATED = 'Device counts are not authenticated.'

/** The line of numbers, or null when the item has none. It is built from numbers alone, so it needs no escaping. */
function numbersLine(notice: Notice): string | null {
  const detail = notice.detail
  if (detail === null) return null
  switch (notice.kind) {
    case 'failure_rate': {
      const now = launches(detail)
      if (now === null) return null
      const bounds =
        isNumber(detail.lower) && isNumber(detail.threshold)
          ? `. Lower bound ${percent(detail.lower)}, threshold ${percent(detail.threshold)}`
          : ''
      return `${now} launches failed${bounds}. ${NOT_AUTHENTICATED}`
    }
    case 'regression': {
      const now = launches(detail)
      if (now === null) return null
      const before = launches(detail.previous)
      return `${now} launches failed${before === null ? '' : `. Previous release: ${before}`}. ${NOT_AUTHENTICATED}`
    }
    case 'no_healthy_launches':
      if (!isNumber(detail.downloaded) || !isNumber(detail.hoursLive)) return null
      return `${detail.downloaded} downloads and no launch applied, ${Math.round(detail.hoursLive)} hours live. ${NOT_AUTHENTICATED}`
    case 'new_error_group': {
      // Counts from the group, no source positions: nothing in the console Worker reads maps.
      const first = Array.isArray(detail.groups) ? (detail.groups[0] as Record<string, unknown> | undefined) : undefined
      if (first === undefined || !isNumber(first.reports) || !isNumber(first.failed)) return null
      const ended = first.failed > 0 ? `, ${first.failed} ended the update` : ''
      return `${first.reports} reports${ended}. ${NOT_AUTHENTICATED}`
    }
    case 'ramp_held': {
      // The ramp check wrote the sentence from the ramp's numbers (`rampSentence`), so it is fixed text and numbers.
      if (typeof detail.sentence !== 'string') return null
      const resume =
        notice.label !== null && notice.platform !== null
          ? ` Resume it with torq rollout v${notice.label} --platform ${notice.platform} --resume-ramp, or roll back.`
          : ''
      return `${detail.sentence}${resume}`
    }
    case 'push_credential': {
      // `provider` is `apns` or `fcm`; `reason` is the provider's own word for the refusal, kept to plain characters.
      const provider = detail.provider === 'apns' ? 'APNs' : detail.provider === 'fcm' ? 'FCM' : null
      if (provider === null) return null
      const reason =
        typeof detail.reason === 'string' && /^[A-Za-z0-9_]{1,60}$/.test(detail.reason) ? ` (${detail.reason})` : ''
      return `${provider} refused the credential${reason}. Pushes for this app wait. Upload the credential again to close this.`
    }
    case 'server_outdated':
      if (!isNumber(detail.consoleSchema)) return null
      return `Device Worker schema ${isNumber(detail.deviceSchema) ? detail.deviceSchema : 'none'}, console schema ${detail.consoleSchema}.`
    case 'server_keys':
      // The reason is one of two fixed words, so the text is fixed too.
      if (detail.reason === 'no_statement') return 'The app has no statement on the server. Run torq keys certify.'
      if (detail.reason === 'key_missing') {
        return "The app's statement names a server key this server does not hold. Run torq keys certify."
      }
      return null
    default:
      return null
  }
}

/**
 * The app, platform, channel and release label, as one line. The deployment-wide item has no app of its own. The label
 * is a number, so it needs no escaping.
 */
function whereLine(notice: Notice, escape: (text: string) => string): string {
  const parts = [notice.appId === '*' ? 'Whole deployment' : notice.appId, notice.platform, notice.channel]
  const where = parts.filter((part): part is string => part !== null).map(escape)
  if (notice.label !== null) where.push(`v${notice.label}`)
  return where.join(' · ')
}

const ZERO_WIDTH_SPACE = '\u200b'

/**
 * Text that a device or an end user wrote (a title that quotes a report or an error) can't make a link in a message.
 * Slack, Discord and most mail clients turn `https://x`, `www.x` and a bare `x.com` into links, so a stranger could put
 * a link next to Torq's own. A zero-width space after each dot between two letters or digits stops a bare domain from
 * matching, and shows the same text. Torq's own links are never passed through here.
 */
export function breakDots(text: string): string {
  return text.replace(/(?<=[\p{L}\p{N}])\.(?=[\p{L}\p{N}])/gu, `.${ZERO_WIDTH_SPACE}`)
}

/** `breakDots`, and the same space after the `:` of `://`, for the places that have no backslash escape for it. */
export function breakLinks(text: string): string {
  return breakDots(text.replace(/:\/\//g, `:${ZERO_WIDTH_SPACE}//`))
}

/** What a chat message is made of: the title, where, the numbers, and the links. The two chats write them differently. */
interface Style {
  escape: (text: string) => string
  /** For text a device or an end user wrote: `escape`, and no link can form. */
  deviceText: (text: string) => string
  bold: (text: string) => string
  link: (url: string, label: string) => string
}

function lines(notice: Notice, style: Style): string[] {
  if (notice.type === 'torq.test') {
    return [style.bold(`[Torq] ${style.deviceText(notice.title)}`), 'This is a test. Nothing is wrong.']
  }
  const out = [style.bold(`[Torq] ${style.deviceText(notice.title)}`), whereLine(notice, style.escape)]
  const numbers = numbersLine(notice)
  if (numbers !== null) out.push(style.escape(numbers))
  const url = itemUrl(notice)
  const pause = pauseUrl(notice)
  const links = [
    url === null ? null : style.link(url, notice.severity === 'report' ? 'Open report' : 'Open alert'),
    pause === null ? null : style.link(pause, 'Pause rollout'),
  ].filter((link): link is string => link !== null)
  if (links.length > 0) out.push(links.join(' · '))
  return out
}

/** Slack reads `&`, `<` and `>` as markup, so `<!channel>` and `<http://x|y>` in a title would otherwise act. */
export function escapeSlack(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function slackBody(notice: Notice): { text: string } {
  const text = lines(notice, {
    escape: escapeSlack,
    deviceText: (text) => escapeSlack(breakLinks(text)),
    bold: (text) => `*${text}*`,
    link: (url, label) => `<${url}|${label}>`,
  }).join('\n')
  return { text }
}

/** Discord's limit for a message. */
const DISCORD_LIMIT = 2000

/**
 * Discord reads `\ * _ ~ | ` [ ] ( ) < > # -` as markdown, so `[Open report](https://evil.example)` in a title would
 * become a link next to Torq's own. A backslash in front of each keeps it a plain character. Discord also turns a bare
 * `https://...` into a link, so the `:` of `://` is escaped too, which stops the match and still shows the same text.
 */
export function escapeDiscord(text: string): string {
  return text.replace(/[\\*_~|`[\]()<>#-]/g, '\\$&').replace(/:\/\//g, '\\://')
}

/**
 * `allowed_mentions: { parse: [] }` makes Discord ping no one, whatever the text says (`@everyone`, `<@123>`).
 * The text is cut to Discord's limit, so a long title can't make the message fail.
 */
export function discordBody(notice: Notice): { content: string; allowed_mentions: { parse: never[] } } {
  const content = lines(notice, {
    escape: escapeDiscord,
    deviceText: (text) => escapeDiscord(breakDots(text)),
    bold: (text) => `**${text}**`,
    link: (url, label) => `[${label}](${url})`,
  }).join('\n')
  return { content: content.slice(0, DISCORD_LIMIT), allowed_mentions: { parse: [] } }
}

/** Control characters, which a subject line or a line of plain text can't hold. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g
const plain = (text: string) => text.replace(CONTROL, ' ')

/** The longest subject we send. */
const SUBJECT_LIMIT = 200

/**
 * The email: `[Torq] <title>` as the subject, and the same lines as the chats as plain text, with each link written out
 * in full after its label. There is no HTML part, so nothing in a title or an app id can act as markup, and a title
 * can't make a link (`breakLinks`). A control character (a line break in a title) would break a line or a header, so
 * it becomes a space.
 */
export function emailMessage(notice: Notice): { subject: string; text: string } {
  const text = lines(notice, {
    escape: plain,
    deviceText: (text) => plain(breakLinks(text)),
    bold: (text) => text,
    link: (url, label) => `${label}: ${url}`,
  }).join('\n')
  const subject = Array.from(`[Torq] ${plain(breakLinks(notice.title))}`)
    .slice(0, SUBJECT_LIMIT)
    .join('')
  return { subject, text }
}

/** What Send test sends, so an owner can see a message arrive before an alert needs one. */
export function testNotice(deployment: string, consoleUrl: string | null, now: Date): Notice {
  return {
    type: 'torq.test',
    deployment,
    sentAt: now.toISOString(),
    appId: '*',
    number: 0,
    kind: 'test',
    severity: 'alert',
    state: 'open',
    title: 'Test message',
    platform: null,
    channel: null,
    releaseId: null,
    label: null,
    consoleUrl,
    rollingOut: false,
    firstAt: now.toISOString(),
    lastAt: now.toISOString(),
    detail: null,
  }
}
