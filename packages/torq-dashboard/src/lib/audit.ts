import type { AuditEntry, EventAction } from 'torq-protocol'
import { copy } from '@/copy'
import { shortId } from '@/lib/format'

/** Which glyph marks an event on a chart (docs/designs/dashboard.md, Charts → Events). */
export type EventKind = 'rollout' | 'paused' | 'unpaused' | 'stopped' | 'enabled' | 'rollback' | 'opened' | 'resolved'

export const EVENT_KIND: Record<EventAction, EventKind> = {
  'release.rollout': 'rollout',
  'release.paused': 'paused',
  'release.unpaused': 'unpaused',
  'release.stopped': 'stopped',
  'release.enabled': 'enabled',
  'release.rollback': 'rollback',
  'item.opened': 'opened',
  'item.resolved': 'resolved',
}

export const eventKind = (entry: AuditEntry): EventKind | null => EVENT_KIND[entry.action as EventAction] ?? null

const num = (value: unknown): number | null => (typeof value === 'number' ? value : null)
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/**
 * The audit log's sentence for a row. The release page's Audit panel and the chart events use the same strings. A
 * rollback row on the release it made live says so; on the release it rolled back from, it names its target.
 */
export function sentence(entry: AuditEntry): string {
  const d = entry.detail ?? {}
  switch (entry.action) {
    case 'release.created':
      return copy.audit.created
    case 'release.rollout':
      return copy.audit.rollout(num(d.from), num(d.to))
    case 'release.paused':
      return copy.audit.paused(num(d.percent))
    case 'release.unpaused':
      return copy.audit.unpaused(num(d.percent))
    case 'release.stopped':
      return copy.audit.stopped
    case 'release.enabled':
      return copy.audit.enabled(num(d.percent))
    case 'release.rollback': {
      if (d.effect === 'enabled') return copy.audit.rollbackMadeLive
      const to = text(d.to)
      return to === null || to === 'embedded' ? copy.audit.rollbackToStore : copy.audit.rollbackTo(shortId(to))
    }
    case 'item.opened':
      return copy.audit.alertOpened(num(d.number), d.reopened === true)
    case 'item.resolved':
      return copy.audit.alertResolved(num(d.number))
    case 'item.reply':
      return num(d.number) === null ? copy.audit.other['item.reply']! : copy.audit.replied(num(d.number)!)
    case 'feedback.erased':
      return num(d.erased) === null ? copy.audit.other['feedback.erased']! : copy.audit.erased(num(d.erased)!)
    case 'token.created':
      return copy.audit.tokenCreated(text(d.label) ?? text(d.name))
    case 'token.revoked':
      return copy.audit.tokenRevoked(text(d.label) ?? text(d.name))
    case 'member.joined': {
      const role = text(d.role)
      return role ? copy.audit.joinedAs(role) : copy.audit.other['member.joined']!
    }
    case 'member.invited': {
      const role = text(d.role)
      return role ? copy.audit.invitedAs(role) : copy.audit.other['member.invited']!
    }
    case 'member.role': {
      const role = text(d.to)
      return role ? copy.audit.madeRole(role) : copy.audit.other['member.role']!
    }
    case 'member.removed': {
      const name = text(d.name)
      return name ? copy.audit.removedMember(name) : copy.audit.other['member.removed']!
    }
    case 'project.updated': {
      const parts: string[] = []
      if (typeof d.name === 'string') parts.push(copy.audit.projectRenamed(d.name))
      else if (d.name === null) parts.push(copy.audit.projectNameCleared)
      if (typeof d.feedbackEnabled === 'boolean') parts.push(copy.audit.feedbackSwitched(d.feedbackEnabled))
      // A row that changed both reads as one sentence: the second part is lower-cased and joined with "and".
      return parts.length === 0
        ? copy.audit.other['project.updated']!
        : parts.map((part, index) => (index === 0 ? part : part.charAt(0).toLowerCase() + part.slice(1))).join(' and ')
    }
    default:
      return copy.audit.other[entry.action] ?? entry.action
  }
}

const CHECKS: Record<string, string> = {
  failure_rate: 'Failure-rate check',
  regression: 'Regression check',
  no_healthy_launches: 'No-healthy-launches check',
  server_outdated: 'Server-outdated check',
  rollout_waiting: 'Rollout-waiting check',
}

export type Who =
  { kind: 'member'; name: string } | { kind: 'machine'; label: string } | { kind: 'check'; name: string }

/** Who did it: a member's name, a token or the admin token in mono, or the check's name. */
export function whoOf(entry: AuditEntry): Who {
  if (entry.actor.startsWith('check:')) {
    const kind = entry.actor.slice(6)
    return { kind: 'check', name: CHECKS[kind] ?? `${kind} check` }
  }
  if (entry.actor.startsWith('user:')) {
    return entry.actorName
      ? { kind: 'member', name: entry.actorName }
      : { kind: 'machine', label: copy.auditLog.removedMember }
  }
  return { kind: 'machine', label: entry.actor }
}

export const whoText = (entry: AuditEntry): string => {
  const who = whoOf(entry)
  return who.kind === 'machine' ? who.label : who.name
}

/** `Wednesday 2 December, 14:32 UTC`, for a mark's label. */
export function eventTime(at: string, locale = 'en-GB'): string {
  const date = new Date(at)
  const day = new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(date)
  return `${day}, ${clock(at)} UTC`
}

export const clock = (at: string, locale = 'en-GB'): string =>
  new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' }).format(
    new Date(at),
  )
