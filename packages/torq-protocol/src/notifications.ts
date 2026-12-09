// The notification targets' types (dashboard.md, "Console API"): where alerts and reports are sent.

/** What a target can be. */
export type AlertTargetKind = 'slack' | 'discord' | 'webhook' | 'email'

/** What a target takes. A reminder shows in the inbox only, so it is never one of these. */
export type TargetSeverity = 'alert' | 'report'
export const TARGET_SEVERITIES: readonly TargetSeverity[] = ['alert', 'report']

/** A target as the console reads it. The webhook URL and the signing secret are write-only: no route returns them. */
export interface AlertTarget {
  id: string
  kind: AlertTargetKind
  name: string
  /** In the fixed order `alert`, `report`. Never empty. */
  severities: TargetSeverity[]
  enabled: boolean
  /** `user:<id>` of the owner who added it. */
  createdBy: string
  /** Why the last sends failed, once one has failed 4 times; null after the next send that works. */
  lastError: string | null
  lastErrorAt: string | null
  /**
   * Messages Torq gave up on in the last 7 days and has not sent again: the ones `POST …/resend` would queue, before its
   * limit of 50. 0 when there are none.
   */
  undelivered: number
}

/** `GET /v1/dash/alert-targets`, in the order they were added. */
export interface AlertTargetsResponse {
  targets: AlertTarget[]
}

/** `POST /v1/dash/alert-targets`. `severities` defaults to `['alert']`. */
export type CreateAlertTargetRequest =
  | {
      kind: Exclude<AlertTargetKind, 'email'>
      name: string
      /** An `https:` link. Slack and Discord give one when you add an incoming webhook. */
      url: string
      severities?: TargetSeverity[]
    }
  | {
      kind: 'email'
      name: string
      /** 1 to 5 addresses. Like a URL, they are write-only: no route returns them. */
      addresses: string[]
      severities?: TargetSeverity[]
    }

/** `secret` is there only for a webhook, and only in this answer: it signs the body. */
export interface CreateAlertTargetResponse {
  target: AlertTarget
  secret?: string
}

/** `PATCH /v1/dash/alert-targets/:id`. Any subset, at least one; nothing else about a target can change. */
export interface PatchAlertTargetRequest {
  enabled?: boolean
  /** Not empty. */
  severities?: TargetSeverity[]
}

export interface PatchAlertTargetResponse {
  target: AlertTarget
}

/** `POST /v1/dash/alert-targets/:id/resend`: how many messages it queued, at most 50. 0 when nothing was left to send. */
export interface ResendAlertTargetResponse {
  queued: number
}

/** What a webhook receives for an item (`type: 'torq.item'`), and for Send test (`type: 'torq.test'`). */
export interface WebhookItem {
  appId: string
  number: number
  kind: string
  severity: string
  state: string
  title: string
  platform: string | null
  channel: string | null
  releaseId: string | null
  /** The release's label, or null when the item names no release. */
  label: number | null
  /** `<console URL>/inbox/<appId>/<number>`; null only if the console's address is not known yet. */
  url: string | null
  /** `url` plus `?confirm=pause`; only on an alert about a release that is rolling out. It changes nothing by itself. */
  pauseUrl?: string
  firstAt: string
  lastAt: string
  /** The numbers behind the item. */
  detail: Record<string, unknown> | null
}

export interface WebhookBody {
  type: 'torq.item' | 'torq.test'
  deployment: string
  sentAt: string
  item: WebhookItem
}
