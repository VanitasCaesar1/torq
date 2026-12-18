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

/** A name the row kept, or null for a row written before it was kept (or an empty one). */
const kept = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)

/** The steps a ramp row kept, or null for a row without a list of whole numbers. */
const stepsOf = (value: unknown): number[] | null =>
  Array.isArray(value) && value.length > 0 && value.every((step) => typeof step === 'number')
    ? (value as number[])
    : null

/** A dwell in minutes as `2 h`, or null for a row that has none. */
const dwellHours = (value: unknown): string | null =>
  typeof value === 'number' && Number.isFinite(value) ? copy.ramp.hours(value) : null

const tagsOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === 'string' && tag !== '') : []

/**
 * An `item.updated` row. The server writes one row for each part of a change: `state` (acknowledged, resolved or
 * open again, for a reminder or a report), `assignee` (a member id, or null when cleared) with `assigneeName` on newer
 * rows, or `addTags` and `removeTags`. A row that somehow holds more than one reads as the first of these.
 */
function itemSentence(d: Record<string, unknown>): string {
  const number = num(d.number)
  const generic = copy.audit.other['item.updated']!
  if (number === null) return generic
  if (d.state === 'acknowledged') return copy.audit.itemAcknowledged(number)
  if (d.state === 'resolved') return copy.audit.itemResolved(number)
  if (d.state === 'open') return copy.audit.itemReopened(number)
  if (d.assignee === null) return copy.audit.itemUnassigned(number)
  if (typeof d.assignee === 'string') return copy.audit.itemAssigned(number, kept(d.assigneeName))
  const added = tagsOf(d.addTags)
  const removed = tagsOf(d.removeTags)
  if (added.length > 0 && removed.length > 0) {
    return copy.audit.itemTaggedAndUntagged(number, copy.audit.tagList(added), copy.audit.tagList(removed))
  }
  if (added.length > 0) return copy.audit.itemTagged(number, copy.audit.tagList(added))
  if (removed.length > 0) return copy.audit.itemUntagged(number, copy.audit.tagList(removed))
  return generic
}

/**
 * The audit log's sentence for a row. The release page's Audit panel and the chart events use the same strings. A
 * rollback row on the release it made live says so; on the release it rolled back from, it names its target.
 */
export function sentence(entry: AuditEntry): string {
  const d = entry.detail ?? {}
  switch (entry.action) {
    case 'release.created':
      return copy.audit.created
    case 'release.source_map':
      return d.replacedSha256 ? copy.audit.sourceMapReplaced : copy.audit.sourceMapStored
    case 'release.errors_cleared':
      return copy.audit.errorsCleared(num(d.cleared))
    case 'release.rollout': {
      // The ramp check's raise carries its step: "Moved to 25% (ramp step 3 of 4)".
      const ramp = d.ramp as { step?: unknown; of?: unknown } | null | undefined
      const to = num(d.to)
      if (ramp && to !== null && num(ramp.step) !== null && num(ramp.of) !== null) {
        return copy.audit.rampAdvanced(to, num(ramp.step)!, num(ramp.of)!)
      }
      return copy.audit.rollout(num(d.from), to)
    }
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
    case 'experiment.started':
      return copy.audit.experimentStarted(kept(d.name))
    case 'experiment.raised':
      return copy.audit.experimentRaised(num(d.from), num(d.to))
    case 'experiment.ended':
      return copy.audit.experimentEnded(kept(d.name), text(d.outcome), d.cause === 'rolled_back')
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
      return role ? copy.audit.madeRole(role, kept(d.name)) : copy.audit.other['member.role']!
    }
    case 'ramp.started':
      return copy.audit.rampStarted(stepsOf(d.steps), dwellHours(d.dwellMinutes))
    case 'ramp.edited': {
      const to = (d.to ?? {}) as Record<string, unknown>
      return copy.audit.rampEdited(stepsOf(to.steps), dwellHours(to.dwellMinutes))
    }
    case 'ramp.resumed':
      return copy.audit.rampResumed(num(d.percent), num(d.step))
    case 'ramp.ended':
      return copy.audit.rampEnded(text(d.cause), num(d.percent))
    case 'ramp.moved':
      return copy.audit.rampMoved(num(d.percent), num(d.toStep))
    case 'ramp.held': {
      const reason = text(d.reason)
      return copy.audit.rampHeld(num(d.percent), reason === null ? null : (copy.audit.rampHeldReasons[reason] ?? null))
    }
    case 'ramp.done':
      return copy.audit.rampDone(num(d.percent))
    case 'binary.registered':
      return copy.audit.binaryRegistered(kept(d.binaryVersion))
    case 'binary.unregistered':
      return copy.audit.binaryUnregistered(kept(d.binaryVersion))
    case 'build_number.taken':
      return copy.audit.buildNumberTaken(num(d.buildNumber))
    case 'build_number.raised':
      return copy.audit.buildNumberRaised(num(d.buildNumber))
    case 'store_upload.started':
      return copy.audit.storeUploadStarted(kept(d.binaryVersion))
    case 'store_upload.changed':
      return copy.audit.storeUploadChanged(kept(d.to))
    case 'item.updated':
      return itemSentence(d)
    case 'alert_target.changed': {
      const target = kept(d.name)
      if (d.change === 'added') return copy.audit.targetAdded(target)
      if (d.change === 'deleted') return copy.audit.targetDeleted(target)
      return copy.audit.other['alert_target.changed']!
    }
    case 'alert_target.updated': {
      const target = kept(d.name)
      const parts: string[] = []
      if (typeof d.enabled === 'boolean') parts.push(copy.audit.targetSwitched(target, d.enabled))
      if (Array.isArray(d.severities)) {
        parts.push(parts.length === 0 ? copy.audit.targetSends(target) : copy.audit.targetAlsoSends)
      }
      return parts.length === 0 ? copy.audit.other['alert_target.updated']! : parts.join(' and ')
    }
    case 'alert_target.resent': {
      const count = num(d.count)
      return count === null ? copy.audit.other['alert_target.resent']! : copy.audit.targetResent(kept(d.name), count)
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
      if (typeof d.errorReports === 'boolean') parts.push(copy.audit.errorReportsSwitched(d.errorReports))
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
  server_keys: 'Server-keys check',
  rollout_waiting: 'Rollout-waiting check',
  new_error_group: 'New-error-group check',
}

/** The ramp check writes as `guard` (guarded-rollouts.md, section 7), and the console names it in the checks' style. */
const GUARD = 'Ramp guard'

export type Who =
  { kind: 'member'; name: string } | { kind: 'machine'; label: string } | { kind: 'check'; name: string }

/** Who did it: a member's name, a token or the admin token in mono, or the check's name. */
export function whoOf(entry: AuditEntry): Who {
  if (entry.actor === 'guard') return { kind: 'check', name: GUARD }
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
