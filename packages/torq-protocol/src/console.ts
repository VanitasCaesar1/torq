// The console API's types (dashboard.md, "Console API"). Only the routes that exist so far are here; later pull
// requests add the rest.
import type { Release } from './api'
import type { Platform } from './manifest'
import type { ReleaseSummary } from './metrics'

export type Role = 'viewer' | 'releaser' | 'owner'

/** What the badge shows. When states overlap the first that applies wins: stopped, paused, rolling out, live. */
export type ReleaseState = 'stopped' | 'paused' | 'rolling_out' | 'live'

/** A release as the console reads it: the admin API's fields, its state, and the columns pause and stop write. */
export interface DashRelease extends Release {
  state: ReleaseState
  paused: boolean
  /** Null until the rollout, pause, stop or enable flag changes. */
  updatedAt: string | null
}

/** The audit actions that mark a release's charts. */
export const EVENT_ACTIONS = [
  'release.rollout',
  'release.paused',
  'release.unpaused',
  'release.stopped',
  'release.enabled',
  'release.rollback',
  'item.opened',
  'item.resolved',
] as const
export type EventAction = (typeof EVENT_ACTIONS)[number]

export interface AuditEntry {
  id: number
  at: string
  /** `user:<id>`, `admin-token`, `pat:<token id>`, `svc:<token id>` or `check:<kind>`. */
  actor: string
  /** The member's name for a `user:` actor that still exists, and "Admin token" for the admin token. */
  actorName: string | null
  action: string
  target: string | null
  detail: Record<string, unknown> | null
}

export interface MeResponse {
  /** Null when the request used the admin token, which belongs to no member. */
  member: { id: string; name: string; role: Role } | null
  deployment: { name: string; version: string; schema: number }
  /** `lastOk` is null and `skipped` is 0 until the checks run (PR 14). */
  checks: { lastOk: string | null; skipped: number }
  /** Null when the device Worker could not be reached. */
  deviceWorker: { version: string; schema: number } | null
  /** Empty until PR 14. */
  thresholds: { kind: string; threshold: number | null }[]
}

/** A channel's release with the numbers a row needs. `ReleaseSummary` has no state, so the row carries it. */
export interface ChannelRelease extends ReleaseSummary {
  state: ReleaseState
  rolloutPercent: number
}

export interface ProjectChannel {
  platform: Platform
  channel: string
  /** The newest enabled release, paused or not. Null when every release on the channel is stopped. */
  live: ChannelRelease | null
  /** Enabled, unpaused releases under 100%, newest first. */
  rollingOut: ChannelRelease[]
  /** Always 0 until the inbox exists (PR 14). */
  openItems: number
}

export interface ProjectsResponse {
  projects: { appId: string; name: string | null; feedbackEnabled: boolean; channels: ProjectChannel[] }[]
}

export interface ReleaseListItem extends DashRelease {
  summary: ReleaseSummary
}

export interface ReleasesResponse {
  releases: ReleaseListItem[]
  /** Devices, not device-days, on the latest complete UTC day. */
  activeOnDay: { day: string; total: number; embedded: number }
}

export interface ChannelDaysResponse {
  /** One entry per UTC day in the window, oldest first. `active` is keyed by release id, or `embedded`. */
  days: { day: string; active: Record<string, number> }[]
  /** The newest 200 events in the window, oldest first. */
  events: AuditEntry[]
  eventsTruncated: boolean
}

export interface ReleaseDay {
  day: string
  downloaded: number
  applied: number
  active: number
  /** Every failed event, `incompatible` included. */
  failed: number
  jsError: number
  /** Failed events by reason. */
  reasons: Record<string, number>
}

export interface PreviousRelease {
  id: string
  state: ReleaseState
  /** The same 14 UTC days as the release's own summary. */
  summary: ReleaseSummary
}

export interface ReleaseResponse {
  release: DashRelease
  /** The release's open alert. Always null until alerts exist (PR 14). */
  openAlert: { number: number } | null
  summary: ReleaseSummary
  days: ReleaseDay[]
  events: AuditEntry[]
  eventsTruncated: boolean
  previous: PreviousRelease | null
}

export interface DashBinary {
  frameworkId: string
  binaryVersion: string
  firstSeen: string
  /** The release a new install of this binary gets now on the asked channel; null with no channel or no release. */
  getsNow: string | null
}

export interface DashBinariesResponse {
  binaries: DashBinary[]
}

export interface AuditResponse {
  entries: AuditEntry[]
}

/** What `POST /v1/dash/claim` and `/recover` return: a single-use link, good for 15 minutes. */
export interface LinkResponse {
  url: string
}

/**
 * `PATCH /v1/dash/releases/:id` takes one field per request. (The device Worker's admin `PATCH` still takes the
 * v4.1 body, `PatchReleaseRequest`, with several.)
 */
export type PatchDashReleaseRequest = { rolloutPercent: number } | { paused: boolean } | { enabled: boolean }

export interface PatchDashReleaseResponse {
  release: DashRelease
}

/**
 * `POST /v1/dash/rollback`: exactly one of `to`, `newest` and `embedded`.
 *
 * - `to`: stops every newer release on the channel and platform, and makes that release live.
 * - `newest`: stops only the newest enabled release, paused or not.
 * - `embedded`: stops every enabled release, so devices go back to the store build.
 */
export type DashRollbackRequest = { appId: string; platform: Platform; channel: string } & (
  { to: string } | { newest: true } | { embedded: true }
)

/** The admin API's answer: how many releases the rollback stopped, and the release it made live (or null). */
export interface DashRollbackResponse {
  disabled: number
  enabledId: string | null
}
