// The console API's types (dashboard.md, "Console API"). Only the routes that exist so far are here; later pull
// requests add the rest.
import type { EndedExperiment, Framework, Release } from './api'
import type { Platform } from './manifest'
import type { CompareResult, ReleaseSummary, SplitReason } from './metrics'
import type { Ramp, RampEndReason, RampReason } from './ramps'

export type Role = 'viewer' | 'releaser' | 'owner'

/** What the badge shows. When states overlap the first that applies wins: stopped, paused, rolling out, live. */
export type ReleaseState = 'stopped' | 'paused' | 'rolling_out' | 'live'

/** A release as the console reads it: the admin API's fields, its state, and the columns pause and stop write. */
export interface DashRelease extends Release {
  state: ReleaseState
  paused: boolean
  /** Null until the rollout, pause, stop or enable flag changes. */
  updatedAt: string | null
  /** A `downloaded` stats row exists: some device has run it, so it can no longer start an experiment. */
  everRun?: boolean
  /**
   * Its current ramp, or its last one, or null. Present on the reads that join `ramps` (the release list and one
   * release), absent on answers that don't, such as the release `PATCH`.
   */
  ramp?: Ramp | null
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
  /** `user:<id>`, `admin-token`, `pat:<token id>`, `svc:<token id>`, `check:<kind>` or `guard` (the ramp check). */
  actor: string
  /** The member's name for a `user:` actor that still exists, and "Admin token" for the admin token. */
  actorName: string | null
  action: string
  target: string | null
  /** `ios/production`, when `target` is a release: where the change was made. Null for any other target. */
  channel: string | null
  /** The label of the release `target` names; null when `target` is not a release. */
  label: number | null
  detail: Record<string, unknown> | null
}

/** Where a deployment runs: the `target` in `torq.json`. */
export type DeploymentTarget = 'cloudflare' | 'docker'

export interface MeResponse {
  /** Null when the request used the admin token, which belongs to no member. */
  member: { id: string; name: string; role: Role } | null
  /** `target` is where the server runs: two Workers on Cloudflare, or one Bun process on Docker. A server that predates the field has none, and the console reads that as Cloudflare. */
  deployment: {
    name: string
    version: string
    schema: number
    target?: DeploymentTarget
    /** What this server runs beyond updates. A server that predates the field has none. */
    features?: { notifications: boolean }
  }
  /** `lastOk` is when the newest run that finished `ok` finished (null before the first), and `skipped` is how many releases that run did not check. */
  checks: { lastOk: string | null; skipped: number }
  /** Null when the device Worker could not be reached, and always null on Docker, where one process serves both. */
  deviceWorker: { version: string; schema: number } | null
  /** One entry per check kind, with the threshold in force: a fraction for `failure_rate`, hours for the time checks, null for the rest. */
  thresholds: { kind: CheckKind; threshold: number | null }[]
}

/** A channel's release with the numbers a row needs. `ReleaseSummary` has no state, so the row carries it. */
export interface ChannelRelease extends ReleaseSummary {
  label: number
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
  /** Items on this channel that are open or acknowledged (not resolved). */
  openItems: number
  /** The open or acknowledged items on this channel that are alerts, not reports or reminders. */
  openAlerts: number
}

export interface ProjectsResponse {
  projects: {
    appId: string
    name: string | null
    feedbackEnabled: boolean
    /** Whether the app's error groups are recorded. `true` for an app with no `project_settings` row. */
    errorReports: boolean
    channels: ProjectChannel[]
  }[]
}

/**
 * A release's newest alert that is open or acknowledged. `openedAt` is when the item first opened (the alert strip's
 * age). `autoPausedAt` is when the failure-rate check paused the release for this alert, or null if it didn't; the
 * Unpause dialog says so.
 */
export interface OpenAlert {
  number: number
  openedAt: string
  autoPausedAt: string | null
}

export interface ReleaseListItem extends DashRelease {
  summary: ReleaseSummary
  /** The release's open alert, or null. The channel table's Alert badge links to it. */
  openAlert: OpenAlert | null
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
  /**
   * `answer_rejected` events by reason (protocol-v2.md). Its own list: a failure share is out of launches that applied an
   * update, and a rejection share is out of the rejections themselves, so the two are never merged.
   */
  rejectedReasons: Record<string, number>
}

export interface PreviousRelease {
  id: string
  state: ReleaseState
  /** The same 14 UTC days as the release's own summary. */
  summary: ReleaseSummary
}

/** A release's stored source map (error-reports.md): the gzip bytes' size and SHA-256, and who uploaded them when. */
export interface SourceMapInfo {
  bytes: number
  sha256: string
  uploadedAt: string
  uploadedBy: string
}

/** `POST /v1/dash/assets/missing`: 1 to `ASSET_MISSING_MAX` distinct SHA-256 hashes. */
export interface AssetsMissingRequest {
  sha256: string[]
}

/** The hashes no `asset_objects` row names, in request order. */
export interface AssetsMissingResponse {
  missing: string[]
}

/** `PUT /v1/dash/assets/<sha256>` (a file, or a list with `?kind=list`): 201 when stored now, 200 when it already was. */
export interface AssetPutResponse {
  sha256: string
  size: number
  stored: boolean
}

/** `PUT /v1/dash/releases/:id/source-map`: the stored map. */
export interface PutSourceMapResponse {
  sourceMap: SourceMapInfo
}

/**
 * One error group of a release (error-reports.md): the errors whose first 3 frames agree. `key` is those frames (fewer
 * for a shorter stack), `top` the first one, `sample` the full list of one error (up to 8), `reports` the launch requests
 * that carried the key, `failed` of those the ones that came with a `failed` event. A group that took over a full
 * release's fewest-reports slot has `err` above 0: its true count is between `reports - err` and `reports`.
 */
export interface ErrorGroup {
  key: number[]
  top: number
  sample: number[]
  reports: number
  failed: number
  err: number
  firstDay: string
  lastDay: string
}

/** `GET /v1/dash/releases/:id/errors`: the release's groups, most reports first, and its stored map. */
export interface ErrorsResponse {
  groups: ErrorGroup[]
  sourceMap: SourceMapInfo | null
}

/** `DELETE /v1/dash/releases/:id/errors`: how many groups were deleted. */
export interface ClearErrorsResponse {
  cleared: number
}

export interface ReleaseResponse {
  release: DashRelease
  /** The release's newest alert that is open or acknowledged, or null. */
  openAlert: OpenAlert | null
  /**
   * The Hermes bytecode version in the header of the release's bundle, or null when the bundle is gone or has no Hermes
   * header.
   */
  bytecodeVersion: number | null
  /** The release's stored source map, or null when it has none. */
  sourceMap: SourceMapInfo | null
  summary: ReleaseSummary
  days: ReleaseDay[]
  events: AuditEntry[]
  eventsTruncated: boolean
  previous: PreviousRelease | null
}

/** An experiment: arms of one channel that devices are split between (experiments.md, "Types"). */
export interface Experiment {
  id: string
  appId: string
  platform: Platform
  channel: string
  frameworkId: string
  name: string
  state: 'running' | 'ended'
  percent: number
  arms: { releaseId: string; label: number | null; weight: number; enabled: boolean; paused: boolean }[]
  outcome: 'winner' | 'none' | null
  winnerReleaseId: string | null
  createdBy: string
  startedAt: string
  endedAt: string | null
  endedBy: string | null
}

/** One release's numbers over a window. */
export interface ArmCounts {
  /** Failures, not counting `incompatible`. */
  f: number
  /** First launches: `applied` plus `f`. */
  n: number
  downloads: number
  /** `js_error` events. */
  jsErrors: number
  activeDeviceDays: number
  notMarked: number
}

/** `GET /v1/dash/compare`: two releases of one channel, counted over the same UTC days (experiments.md, section 5). */
export interface CompareResponse {
  /** UTC days, inclusive. `until` is today. */
  since: string
  until: string
  a: { release: DashRelease; counts: ArmCounts }
  b: { release: DashRelease; counts: ArmCounts }
  /** For the Activity charts: one entry per day of the window, with both releases' counts. */
  days: { day: string; releases: Record<string, ArmCounts> }[]
}

/** What the server returns for one experiment. */
export interface ExperimentData {
  experiment: Experiment
  /** UTC days, inclusive. */
  since: string
  until: string
  /** The release devices outside the experiment run: the release id, or `'embedded'` when there is none. */
  outside: { releaseId: string; label: number | null }
  arms: { releaseId: string; counts: ArmCounts }[]
  /** For the Activity charts. */
  days: { day: string; releases: Record<string, ArmCounts> }[]
}

/** What the CLI and the console show: the data plus what the shared functions compute from it. */
export interface ExperimentView extends ExperimentData {
  /** Release ids: `a` is compared against `b`. */
  verdicts: { a: string; b: string; result: CompareResult }[]
  split: { ran: false; reason: SplitReason } | { ran: true; even: boolean; shares: number[] }
}

/** Where a build's row came from: a device launched it, or only `torq binaries register` recorded it. */
export type BinarySource = 'reported' | 'registered'

export interface DashBinary {
  frameworkId: string
  binaryVersion: string
  /** The build's first launch; null while only a registration has recorded it. */
  firstSeen: string | null
  /** The release a new install of this binary gets now on the asked channel; null with no channel or no release. */
  getsNow: string | null
  /** `registered` until a device launches the build. */
  source: BinarySource
  /** When `torq binaries register` recorded the build; null for a build nobody registered. */
  registeredAt: string | null
  framework: string
  /** What computed the framework id, such as `nitro-ui@0.3.0`; null for a build nobody registered. */
  engine: string | null
  /** The embedded bundle's Hermes bytecode version, proven by `torq binaries register`; null when not registered. */
  bytecodeVersion: number | null
  /**
   * The version the first device to report one sent at launch (reported-bytecode.md). Unsigned and unproven: shown and
   * warned about, never used to refuse. Absent from servers older than schema 25.
   */
  reportedBytecodeVersion?: number | null
  bundleSha256: string | null
  /** The asked channel when the build is registered for it, else the first registration's channel. */
  channel: string | null
}

export interface DashBinariesResponse {
  binaries: DashBinary[]
}

/** `GET /v1/dash/binaries?group=framework`: one entry per framework id, with no row limit. */
export interface DashBinaryFrameworksResponse {
  frameworks: {
    frameworkId: string
    /** The earliest first launch; null when the id is only registered. */
    firstSeen: string | null
    registeredAt: string | null
    /** `reported` when any version of this id has launched. */
    source: BinarySource
    /** Sorted by `binaryVersion`, then `channel`; a version registered for several channels appears once per channel. A version with `registeredAt` set and `firstSeen` null is not launched yet. */
    versions: {
      binaryVersion: string
      firstSeen: string | null
      registeredAt: string | null
      /** The registered channel; null for a version nobody registered. */
      channel: string | null
      /** The registered commit. */
      commit: string | null
    }[]
    signedAnswers: boolean
  }[]
}

/** `POST /v1/dash/binaries`. */
export interface RegisterBinaryRequest {
  appId: string
  platform: Platform
  frameworkId: string
  binaryVersion: string
  framework: Framework
  engine: string
  bytecodeVersion: number
  bundleSha256: string
  signedAnswers: boolean
  channel: string
  /** 40 hex (SHA-1) or 64 hex (SHA-256), or null outside git. */
  commit: string | null
}

export interface RegisterBinaryResponse {
  binary: DashBinary
  /** The row's floor: the one recorded now or, for a build already known, the one it had. */
  minSeq: number
  alreadyRegistered: boolean
  /** True when this request took the floor: it inserted the build's row. False for a later channel or a launched row. */
  floorSet: boolean
  /** When the floor was taken: the build's first registration or first launch. */
  floorAt: string
  /** The other framework ids registered or reported for this app, platform and binary version. */
  sameVersion: { frameworkId: string; source: BinarySource }[]
}

/** The largest build number Play accepts is 2,100,000,000, so the server never hands out that or more. */
export const MAX_BUILD_NUMBER_FLOOR = 2_099_999_999

/** `POST /v1/dash/build-numbers` (ship.md, D7). */
export interface BuildNumberRequest {
  appId: string
  platform: Platform
  /** The highest build number the project or the store already has; the server answers with a higher one. */
  floor: number
  /** Allows a floor more than 1,000 above the server's own highest number. Needs the `build_number.raise` permission. */
  raise?: boolean
}

export interface BuildNumberResponse {
  buildNumber: number
}

/** Only moves forward: `uploading`, then `processing` (App Store only), then `ready` or `failed` (ship.md, D15). */
export type StoreUploadState = 'uploading' | 'processing' | 'ready' | 'failed'

export type StoreName = 'app_store' | 'play'

/** `POST /v1/dash/store-uploads`. */
export interface CreateStoreUploadRequest {
  appId: string
  platform: Platform
  binaryVersion: string
  buildNumber: number
  channel: string
  store: StoreName
  artifactSha256: string
  artifactSize: number
  /** 40 hex (SHA-1) or 64 hex (SHA-256), or null outside git. */
  commit: string | null
  /** True when `--force` skipped the registration check. */
  forced: boolean
}

export interface CreateStoreUploadResponse {
  id: string
}

/** `PATCH /v1/dash/store-uploads/<id>`. */
export interface UpdateStoreUploadRequest {
  state: StoreUploadState
  storeRef?: string
  /** Redacted by the CLI. The server keeps the first 1,000 characters. */
  detail?: string
}

export interface StoreUpload {
  seq: number
  id: string
  appId: string
  platform: Platform
  binaryVersion: string
  buildNumber: number
  channel: string
  store: StoreName
  state: StoreUploadState
  storeRef: string | null
  artifactSha256: string
  artifactSize: number
  commit: string | null
  forced: boolean
  actor: string
  startedAt: string
  updatedAt: string
  detail: string | null
  /** In `uploading` or `processing` with no change for more than 2 hours: the uploader may have died. */
  stale: boolean
}

/** `GET /v1/dash/store-uploads`, newest first. */
export interface StoreUploadsResponse {
  uploads: StoreUpload[]
  /** The `before` of the next page, or null on the last one. */
  nextBefore: number | null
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
  /** The running experiments a rollback to a point ended (`to` and `embedded`); empty for `newest`. */
  endedExperiments: EndedExperiment[]
}

/** One row of Settings → Members. `lastSeenAt` is the member's newest session refresh, or null with no session. */
export interface DashMember {
  id: string
  name: string
  role: Role
  /** How many passkeys the member has. */
  passkeys: number
  lastSeenAt: string | null
}

export interface MembersResponse {
  members: DashMember[]
}

/** `PATCH /v1/dash/members/:id`. The last owner can't be demoted: 409 `conflict`. */
export interface PatchMemberRequest {
  role: Role
}

export interface PatchMemberResponse {
  member: DashMember
}

/** A pending invite: unused and not expired. The link itself is never listed, because only its hash is stored. */
export interface DashInvite {
  id: string
  role: Role
  /** The id and name of the member who made it. */
  createdBy: string
  createdByName: string
  expiresAt: string
}

export interface InvitesResponse {
  invites: DashInvite[]
}

export interface CreateInviteRequest {
  role: Role
}

/** `POST /v1/dash/invites`: the link is shown once. `expiresAt` is the server's real expiry. */
export interface CreateInviteResponse {
  id: string
  url: string
  expiresAt: string
}

/** What `POST /v1/auth/invite/options` adds to the WebAuthn registration options. */
export interface InviteOptionsExtra {
  role: Role
  /** The name of the member who made the invite. */
  invitedBy: string
}

export interface DashPasskey {
  /** The credential id in base64url. */
  id: string
  createdAt: string
  lastUsedAt: string | null
}

export interface PasskeysResponse {
  passkeys: DashPasskey[]
}

export interface AddPasskeyResponse {
  passkey: DashPasskey
}

/** A token as the Tokens screen lists it. The token itself is never listed: only its SHA-256 is stored. */
export interface DashToken {
  id: string
  /** `pat` is a personal token, which acts as its member; `svc` is a service token. */
  kind: 'pat' | 'svc'
  label: string
  /** A service token's role. A personal token has none: it acts with its member's role at the time of the request. */
  role: 'viewer' | 'releaser' | 'notifier' | null
  /** The id and name of the member who made it. The name is null when that member has been removed. */
  createdBy: string
  createdByName: string | null
  createdAt: string
  lastUsedAt: string | null
}

/** `GET /v1/dash/tokens`: the caller's own personal tokens, and for an owner every service token too. Not revoked ones. */
export interface TokensResponse {
  tokens: DashToken[]
}

/** `POST /v1/dash/tokens`. A service token needs a `role`; a personal token must not have one. */
export interface CreateTokenRequest {
  kind: 'pat' | 'svc'
  label: string
  /** `notifier` holds only the notification actions and needs a Docker server running notifications. */
  role?: 'viewer' | 'releaser' | 'notifier'
}

/** The token is shown once, here, and nowhere else. */
export interface CreateTokenResponse extends DashToken {
  token: string
}

/** `GET /v1/dash/settings`. A missing row means the default. */
export interface DashSettings {
  /** The deployment's name; the console's host name until an owner sets one. */
  name: string
  retentionDays: number
  emailFrom: string | null
  feedbackDailyReports: number
  feedbackDailyBytes: number
  /** New or evicted error groups a UTC day, across the deployment (error-reports.md, E16). 0 stops new groups. */
  errorDaily: number
  /** New builds a UTC day that launches may record, across the deployment (hardening-0.5.md, 3). 1 to 100,000. */
  launchNewBinaries: number
  /** New embedded count rows a UTC day that launches may add, across the deployment. 1 to 1,000,000. */
  launchNewEmbeddedRows: number
}

/** `PATCH /v1/dash/settings` takes any subset of the keys; `emailFrom: null` clears it. */
export type PatchSettingsRequest = Partial<DashSettings>

// ---- Checks and the inbox -----------------------------------------------------------------------------------------

/** The kinds of check, in the order Settings → Checks lists them. */
export const CHECK_KINDS = [
  'failure_rate',
  'regression',
  'no_healthy_launches',
  'server_outdated',
  'server_keys',
  'rollout_waiting',
  'new_error_group',
] as const
export type CheckKind = (typeof CHECK_KINDS)[number]

/** What an item is about: a check, or (from PR 21) a feedback report. */
/** `push_credential` is the alert of a refused push credential (notifications.md); no check writes it. */
export type ItemKind = CheckKind | 'feedback' | 'ramp_held' | 'ramp_waiting' | 'push_credential'
export type ItemSeverity = 'alert' | 'reminder' | 'report'
export type ItemState = 'open' | 'acknowledged' | 'resolved'
export const ITEM_STATES: readonly ItemState[] = ['open', 'acknowledged', 'resolved']

/** The fewest first launches a sample may need: Settings → Checks refuses less. */
export const MIN_SAMPLE_FLOOR = 20

/** One row of Settings → Checks. `null` marks a field the kind has no use for. */
export interface CheckSetting {
  kind: CheckKind
  enabled: boolean
  /** `failure_rate`: a fraction (0.05 is 5%). `no_healthy_launches` and `rollout_waiting`: hours. `new_error_group`: reports. */
  threshold: number | null
  /** Launches the sample needs; `no_healthy_launches` counts downloads, `new_error_group` applied events. At least 20. */
  minSample: number | null
  /** Pause a live release when its failure-rate alert opens, once per item. Only `failure_rate` has it. */
  autoPause: boolean
}

/** The defaults. A missing `check_settings` row means these. */
export const CHECK_DEFAULTS: Record<CheckKind, CheckSetting> = {
  failure_rate: { kind: 'failure_rate', enabled: true, threshold: 0.05, minSample: 50, autoPause: false },
  regression: { kind: 'regression', enabled: true, threshold: null, minSample: 50, autoPause: false },
  no_healthy_launches: { kind: 'no_healthy_launches', enabled: true, threshold: 6, minSample: 20, autoPause: false },
  server_outdated: { kind: 'server_outdated', enabled: true, threshold: null, minSample: null, autoPause: false },
  server_keys: { kind: 'server_keys', enabled: true, threshold: null, minSample: null, autoPause: false },
  rollout_waiting: { kind: 'rollout_waiting', enabled: true, threshold: 24, minSample: 50, autoPause: false },
  new_error_group: { kind: 'new_error_group', enabled: true, threshold: 20, minSample: 50, autoPause: false },
}

/** The most reports a `new_error_group` threshold may name (error-reports.md, E18). */
export const MAX_GROUP_THRESHOLD = 10_000

/** One group in a `new_error_group` item's detail: `reports` is the group's count and `failed` the launches it ended. */
export interface NewErrorGroup {
  key: number[]
  top: number
  reports: number
  failed: number
}

/** The detail of a `new_error_group` item: up to 3 groups, most reports first, and the numbers the check used. */
export interface NewErrorGroupDetail {
  groups: NewErrorGroup[]
  /** `applied` events in the run's 14-day window. */
  applied: number
  threshold: number
  minSample: number
}

/** An inbox entry. `appId` is `*` for the one item about the deployment itself (`server_outdated`). */
export interface Item {
  appId: string
  /** Counts up per app id. */
  number: number
  kind: ItemKind
  severity: ItemSeverity
  platform: Platform | null
  channel: string | null
  releaseId: string | null
  state: ItemState
  title: string
  /** The numbers from the last run that found the condition true. */
  detail: Record<string, unknown> | null
  firstAt: string
  lastAt: string
  /** Until when a true condition does not reopen an acknowledged or resolved item. */
  quietUntil: string | null
  /** Set once the failure-rate check has paused the release for this item. It never pauses it again. */
  autoPausedAt: string | null
  assignee: string | null
  assigneeName: string | null
  /** The item's tags, sorted. The list carries them so a row can show its first two without opening the item. */
  tags: string[]
  /** `user:<id>`, `admin-token`, `pat:<id>`, `svc:<id>` or `check:<kind>`. */
  actedBy: string | null
  actedAt: string | null
}

export interface ItemsResponse {
  items: Item[]
  /** Set when the page is full: pass it as `before` for the next, older page. A server older than this never sends it. */
  nextBefore?: number
}

/** What a feedback report holds besides its item: what the app user sent, and about the install it came from. */
export interface FeedbackDetail {
  installId: string
  platform: Platform
  channel: string
  binaryVersion: string
  /** The update the app ran when it sent the report; null for the embedded bundle. */
  updateId: string | null
  message: string
  email: string | null
  screen: string | null
  locale: string | null
  os: string | null
  model: string | null
  /** The image is at `GET /v1/dash/items/:appId/:number/screenshot`. */
  hasScreenshot: boolean
  screenshotBytes: number
  createdAt: string
}

/** One line of a report's thread. `author` is `app-user`, `user:<id>` for a member, or the actor of a token. */
export interface FeedbackMessage {
  id: number
  author: string
  /** The member's name, when the author is a member who still exists. */
  authorName: string | null
  body: string
  at: string
}

/** `GET /v1/dash/items/:appId/:number`. A feedback report also carries `feedback` and its `messages`, oldest first. */
export interface ItemResponse {
  item: Item
  feedback?: FeedbackDetail
  messages?: FeedbackMessage[]
  tags: string[]
}

/** `POST /v1/dash/items/:appId/:number/messages`: a team reply to a feedback report, 1 to 4,000 characters. */
export interface ReplyRequest {
  body: string
}

export interface ReplyResponse {
  message: FeedbackMessage
}

/** `PUT /v1/dash/projects/:appId`: any subset. `name: null` clears the display name. */
export interface PutProjectRequest {
  name?: string | null
  feedbackEnabled?: boolean
  errorReports?: boolean
}

export interface ProjectResponse {
  appId: string
  name: string | null
  feedbackEnabled: boolean
  errorReports: boolean
}

/** `DELETE /v1/dash/feedback?appId&installId`: how many reports were erased, with their messages, tags and screenshots. */
export interface EraseFeedbackResponse {
  erased: number
}

/** `GET /v1/dash/feedback/:appId/:number/export`: the report, its thread and where its screenshot is. */
export interface FeedbackExport {
  item: Item
  feedback: FeedbackDetail
  messages: FeedbackMessage[]
  tags: string[]
  /** The screenshot's address on the console, or null when the report has none. */
  screenshotUrl: string | null
}

/** `POST /v1/dash/items/:appId/:number`. Any subset; a request that changes nothing gets 200 and writes no audit row. */
export interface UpdateItemRequest {
  state?: ItemState
  /** A member's id, or null to clear. */
  assignee?: string | null
  addTags?: string[]
  removeTags?: string[]
}

/** `GET`/`PUT /v1/dash/check-settings`: one entry per kind. A `PUT` replaces the kinds it lists. */
export type CheckSettingsResponse = CheckSetting[]
export type PutCheckSettingsRequest = CheckSetting[]

// ---- Announcements ------------------------------------------------------------------------------------------------

/** What an announcement may hold, which `POST /v1/dash/announcements` enforces. */
export const ANNOUNCEMENT_LIMITS = { title: 80, body: 500, url: 500 } as const

/** An announcement as the console reads it: the `announcements` columns in camelCase, and who made it. */
export interface DashAnnouncement {
  id: string
  appId: string
  /** Null for both platforms. */
  platform: Platform | null
  /** Null for every channel. */
  channel: string | null
  /** `<version>[/<build>]`; the announcement reaches binaries at or above it. Null for every binary. */
  minBinaryVersion: string | null
  title: string
  body: string
  /** An `https:` link, or null. */
  url: string | null
  startsAt: string
  /** Null when it has no end. */
  endsAt: string | null
  /** `user:<id>`, `admin-token` or `svc:<id>`. */
  createdBy: string
  /** The member's name for a `user:` author that still exists, and "Admin token" for the admin token. */
  createdByName: string | null
  createdAt: string
}

/**
 * `GET /v1/dash/announcements?appId&show=current|ended&before=&limit=`. `current` (ends after now: showing and scheduled)
 * is ordered `startsAt` newest first, then `id`; `ended` is ordered `endsAt` newest first, then `id`. `next` is the
 * `before` for the page after this one, or null on the last page.
 */
export interface AnnouncementsResponse {
  announcements: DashAnnouncement[]
  next: string | null
}

/** `GET /v1/dash/announcements/:id`, and what `POST /v1/dash/announcements` and `…/:id/end` return. */
export interface AnnouncementResponse {
  announcement: DashAnnouncement
}

/** `POST /v1/dash/announcements`. `startsAt` defaults to now and `endsAt` to no end; times are ISO 8601 with a zone. */
export interface CreateAnnouncementRequest {
  appId: string
  title: string
  body: string
  url?: string | null
  platform?: Platform | null
  channel?: string | null
  minBinaryVersion?: string | null
  startsAt?: string | null
  endsAt?: string | null
}

/** An item as a dry run would leave it. `number` is null for an item that does not exist yet. */
export interface PlannedItem {
  appId: string
  number: number | null
  kind: ItemKind
  severity: ItemSeverity
  platform: Platform | null
  channel: string | null
  releaseId: string | null
  title: string
}

/** A ramp change a dry run would make (guarded-rollouts.md, section 3). */
export interface PlannedRamp {
  appId: string
  releaseId: string
  label: number | null
  platform: Platform
  channel: string
  change: 'advance' | 'done' | 'hold' | 'move' | 'end' | 'wait' | 'refresh'
  fromPercent: number
  /** Null when the change leaves the percent as it is. */
  toPercent: number | null
  reason: RampReason | null
  endReason: RampEndReason | null
}

/** `POST /v1/dash/checks/run?dryRun=1`: what the next run would do. Nothing is written. */
export interface ChecksDryRunResponse {
  dryRun: true
  opened: PlannedItem[]
  /** Items that stay open, or are one clean run closer to resolving: they only get new numbers. */
  updated: PlannedItem[]
  resolved: PlannedItem[]
  /** Releases the failure-rate check would pause. */
  paused: { releaseId: string; appId: string; platform: Platform; channel: string; number: number | null }[]
  /** The ramp changes the run would make. */
  ramps: PlannedRamp[]
  /** Check items that would be sent to a target now: an alert that opens or reopens, or whose 24 hours are up. */
  send: PlannedItem[]
  /** Releases the run would not check, or not check for regressions. */
  skipped: number
  /** Why part of the run could not be done, such as an unreachable device Worker; null when all went well. */
  error: string | null
}
