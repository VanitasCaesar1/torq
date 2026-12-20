// The notification routes' types (docs/designs/notifications.md, section 9). Every name starts with `Notify`, so
// `export *` from the index never clashes with `alerts.ts`. The error codes are a type only: their statuses live in the
// server's notification code, so the Workers' bundles do not grow.

/** The codes a notification route answers with, beside the shared `ErrorCode`s it also uses. */
export type NotifyErrorCode =
  | 'invalid_request'
  | 'invalid_credential'
  | 'invalid_workflow'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'method_not_allowed'
  | 'unsupported_media_type'
  | 'payload_too_large'
  | 'rate_limited'
  | 'internal'
  | 'notifications_off'
  | 'install_secret'
  | 'user_token_expired'
  | 'user_token_invalid'
  | 'ticket'
  | 'too_many_keys'
  | 'workflow_inactive'
  | 'idempotency_mismatch'
  | 'app'
  | 'message'
  | 'workflow'
  | 'trigger'
  | 'schedule'
  | 'install'
  | 'run'
  | 'webhook'

export interface NotifyError {
  error: NotifyErrorCode
  message: string
}

export type NotifyProvider = 'apns' | 'fcm'
export type NotifyPlatform = 'ios' | 'android'
export type NotifyPermission = 'granted' | 'denied' | 'provisional' | 'undetermined'
/** A provider key's environment: Apple issues keys limited to one, and older keys and FCM use `all`. */
export type NotifyEnvironment = 'sandbox' | 'production' | 'all'

// ---- Device routes -----------------------------------------------------------------------------------------------

/** `POST /v1/notify/installs`. The first call for an install id sends no `X-Torq-Install-Secret`. */
export interface NotifyRegisterInstallRequest {
  appId: string
  installId: string
  platform: NotifyPlatform
  framework: 'nitro-ui' | 'react-native'
  sdkVersion: string
  provider: NotifyProvider
  /** Null or absent until the system hands the app a token. */
  deviceToken?: string | null
  /** `fid` is a Firebase Installation ID (design, section 7). */
  tokenKind?: 'token' | 'fid'
  /** iOS only. */
  apnsEnvironment?: 'production' | 'sandbox'
  permission: NotifyPermission
  locale?: string
  timezone?: string
  channel?: string
  binaryVersion?: string
}

/** The secret is returned when the server made a new one: the first registration, or a recovery. */
export interface NotifyRegisterInstallResponse {
  installSecret?: string
}

/** `POST /v1/notify/identify` (with the user token in `Authorization`) and `DELETE /v1/notify/identify`. */
export interface NotifyIdentifyRequest {
  appId: string
  installId: string
}

export interface NotifyPreferences {
  [key: string]: unknown
}
/** `GET /v1/notify/preferences?appId&installId`. */
export interface NotifyPreferencesResponse {
  preferences: NotifyPreferences
}
/** `PUT /v1/notify/preferences`. The preferences are merged into the stored ones. */
export interface NotifyPutPreferencesRequest {
  appId: string
  installId: string
  preferences: NotifyPreferences
}

/** `GET …/messages/:id`: one message and what became of each push. */
export interface NotifyMessageResponse {
  id: string
  status: string
  reason: string | null
  title: string | null
  body: string | null
  createdAt: string
  deliveries: {
    installId: string
    provider: NotifyProvider
    status: string
    reason: string | null
    attempts: number
    sentAt: string | null
  }[]
}

/** `POST …/test`. */
export interface NotifyTestRequest {
  installId: string
  title?: string
  body?: string
}
export interface NotifyTestResponse {
  messageId: string
}

/** `POST /v1/notify/opened`. */
export interface NotifyOpenedRequest {
  appId: string
  installId: string
  messageId: string
}

export type NotifyInboxStatus = 'unread' | 'all' | 'archived'
export type NotifyInboxSet = 'seen' | 'read' | 'unread' | 'archived' | 'unarchived' | 'interacted'

export interface NotifyInboxItem {
  id: string
  workflow: string | null
  title: string | null
  body: string | null
  url: string | null
  data: Record<string, unknown> | null
  seenAt: string | null
  readAt: string | null
  archivedAt: string | null
  interactedAt: string | null
  createdAt: string
}
/** `GET /v1/notify/inbox?appId&installId&status&before&limit`. */
export interface NotifyInboxResponse {
  items: NotifyInboxItem[]
  unread: number
  unseen: number
  next: string | null
}
/** `POST /v1/notify/inbox/status`. */
export interface NotifyInboxStatusRequest {
  appId: string
  installId: string
  ids?: string[]
  all?: boolean
  set: NotifyInboxSet
}
export interface NotifyInboxStatusResponse {
  unread: number
}
/** `POST /v1/notify/inbox/ticket`. The ticket opens `GET /v1/notify/inbox/socket?ticket=` within 60 seconds. */
export interface NotifyInboxTicketRequest {
  appId: string
  installId: string
}
export interface NotifyInboxTicketResponse {
  ticket: string
  expiresAt: string
}

// ---- Backend and console routes (`/v1/notify/apps/:appId/…`, and the same under `/v1/dash/notify/apps/:appId/…`) ----

/** An audience: the installs a trigger reaches, by what Torq knows about them. */
export interface NotifyAudience {
  platform?: NotifyPlatform
  channel?: string
  /** A range such as `>=1.4.0`. */
  binary?: string
  update?: string
  rolledBack?: string
  users?: 'all' | 'identified' | 'anonymous'
}

export type NotifyRecipient = string | { user: string; properties?: Record<string, unknown> } | { install: string }

/** `POST …/workflows/:key/trigger`. Exactly one of `recipients` and `audience`. */
export interface NotifyTriggerRequest {
  recipients?: NotifyRecipient[]
  audience?: NotifyAudience
  data?: Record<string, unknown>
  actor?: string
  cancellationKey?: string
  confirm?: number
}
export interface NotifyTriggerResponse {
  triggerId: string
  runs?: number
  skipped?: { unknownUser: number; noInstall: number }
}
export interface NotifyCancelRequest {
  cancellationKey: string
  recipients?: NotifyRecipient[]
}
export interface NotifyCancelResponse {
  cancelled: number
}
export interface NotifyTriggerStatusResponse {
  status: 'resolving' | 'ready' | 'refused'
  counts: { recipients: number; installs: number; unknownUsers: number; noInstalls: number } | null
  reason?: string
}
export interface NotifyAudienceCountRequest {
  audience: NotifyAudience
}
export interface NotifyAudienceCountResponse {
  recipients: number
  installs: number
}

export interface NotifyWorkflowSummary {
  key: string
  version: number
  active: boolean
  category: string | null
}
export interface NotifyWorkflowsResponse {
  items: NotifyWorkflowSummary[]
}
export interface NotifyWorkflowVersion {
  version: number
  hash: string
  definition: unknown
  createdAt: string
}
export interface NotifyWorkflowResponse {
  head: { version: number; active: boolean }
  versions: NotifyWorkflowVersion[]
}
export interface NotifyPutWorkflowRequest {
  definition: unknown
}
export interface NotifyPutWorkflowResponse {
  version: number
  created: boolean
}

export interface NotifyScheduleRepeat {
  frequency: 'hourly' | 'daily' | 'weekly' | 'monthly'
  interval?: number
  days?: string[]
  dayOfMonth?: number
  hours?: number
  minutes?: number
}
export interface NotifyCreateScheduleRequest {
  workflow: string
  recipients: NotifyRecipient[]
  data?: Record<string, unknown>
  scheduledAt: string
  repeats?: NotifyScheduleRepeat[]
  endingAt?: string
}
export interface NotifyCreateScheduleResponse {
  id: string
  nextAt: string | null
}
export interface NotifySchedule {
  id: string
  workflow: string
  recipients: NotifyRecipient[]
  scheduledAt: string
  repeats: NotifyScheduleRepeat[]
  endingAt: string | null
  nextAt: string | null
  lastAt: string | null
}
export interface NotifySchedulesResponse {
  items: NotifySchedule[]
}

/** `PUT …/users/:userId`. The properties are merged and are at most 4 KB. */
export interface NotifyPutUserRequest {
  timezone?: string
  locale?: string
  properties?: Record<string, unknown>
}
export interface NotifyUser {
  userId: string
  timezone: string | null
  locale: string | null
  properties: Record<string, unknown>
  createdAt: string
  updatedAt: string
}
export interface NotifyPutUserResponse {
  user: NotifyUser
}

/** An install as the console and `torq notify installs` list it. The device token and the secret are never returned. */
export interface NotifyInstall {
  installId: string
  platform: NotifyPlatform
  framework: string
  sdkVersion: string
  provider: NotifyProvider
  hasToken: boolean
  tokenKind: 'token' | 'fid'
  apnsEnvironment: string | null
  userId: string | null
  permission: NotifyPermission
  locale: string | null
  timezone: string | null
  channel: string | null
  binaryVersion: string | null
  updateId: string | null
  createdAt: string
  updatedAt: string
  lastLaunchDay: string | null
  tokenError: string | null
}
/** `GET …/installs?user&install&cursor`. */
export interface NotifyInstallsResponse {
  items: NotifyInstall[]
  next: string | null
}

export interface NotifyMessage {
  id: string
  runId: string | null
  workflow: string | null
  channel: 'push' | 'inbox'
  recipient: string
  status: string
  reason: string | null
  title: string | null
  createdAt: string
  /** When the push was first tapped, or the inbox message first marked `interacted`. Null until then. */
  openedAt: string | null
}
export interface NotifyMessagesResponse {
  items: NotifyMessage[]
  next: string | null
}
export interface NotifyRunResponse {
  run: Record<string, unknown>
  messages: NotifyMessage[]
}
export interface NotifyTestRequest {
  installId: string
  title?: string
  body?: string
}
export interface NotifyTestResponse {
  messageId: string
}

/** `PUT …/credentials/apns`. `environment` defaults to `all`. */
export interface NotifyPutApnsCredentialRequest {
  /** The text of the `.p8` file. */
  keyP8: string
  keyId: string
  teamId: string
  /** The app's bundle id. */
  topic: string
  environment?: NotifyEnvironment
}
/** `PUT …/credentials/fcm`: the service account file's own object. */
export interface NotifyPutFcmCredentialRequest {
  serviceAccount: Record<string, unknown>
}
export interface NotifyPutCredentialResponse {
  fingerprint: string
}
export interface NotifyBreaker {
  state: 'closed' | 'open'
  /** Why it is open, such as `credential_unreadable`. */
  reason: string | null
}
/** A credential as listed. The key and the service account's private key are never returned. */
export interface NotifyCredential {
  provider: NotifyProvider
  environment: NotifyEnvironment
  /** APNs: `keyId`, `teamId`, `topic`. FCM: `projectId`, `clientEmail`. */
  meta: Record<string, string>
  fingerprint: string
  breaker: NotifyBreaker
  /** True when `TORQ_SECRETS_KEY` changed and the key can not be opened: upload it again. */
  unreadable: boolean
  createdAt: string
}
export interface NotifyCredentialsResponse {
  items: NotifyCredential[]
}

/** `POST …/keys`. The public half of the key the team's backend signs user tokens with. */
export interface NotifyAddKeyRequest {
  publicKeyPem: string
}
export interface NotifyAddKeyResponse {
  kid: string
}
export interface NotifyUserKey {
  kid: string
  createdAt: string
  retiredAt: string | null
}
export interface NotifyKeysResponse {
  items: NotifyUserKey[]
}

export interface NotifyWebhook {
  id: string
  url: string
  events: string[]
  enabled: boolean
  lastError: string | null
  lastErrorAt: string | null
  createdAt: string
}
export interface NotifyWebhooksResponse {
  items: NotifyWebhook[]
}
export interface NotifyCreateWebhookRequest {
  url: string
  events: string[]
}
/** The secret is shown once. */
export interface NotifyCreateWebhookResponse {
  id: string
  secret: string
}
export interface NotifyTestWebhookResponse {
  status: number
}
