import {
  MutationCache,
  QueryCache,
  QueryClient,
  useInfiniteQuery,
  useQuery,
  type UseQueryResult,
} from '@tanstack/react-query'
import type {
  AlertTargetsResponse,
  AuditResponse,
  ChannelDaysResponse,
  CompareResponse,
  CheckSettingsResponse,
  DashBinariesResponse,
  DashSettings,
  ErrorsResponse,
  ExperimentData,
  InvitesResponse,
  ItemResponse,
  ItemsResponse,
  ListExperimentsResponse,
  MeResponse,
  MembersResponse,
  NotifyCredentialsResponse,
  NotifyInstallsResponse,
  NotifyKeysResponse,
  NotifyMessageResponse,
  NotifyMessagesResponse,
  NotifyWebhooksResponse,
  NotifyWorkflowResponse,
  NotifyWorkflowsResponse,
  PasskeysResponse,
  ProjectsResponse,
  RampsResponse,
  ReleaseResponse,
  ReleasesResponse,
  TokensResponse,
} from 'torq-protocol'
import { motion } from '@/motion.generated'

/** An answer that wasn't a 2xx: the API's own `{ error, message }`, or a stand-in when the network failed. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/**
 * Reads and writes the console API. The session cookie rides along on its own (same origin, `SameSite=Strict`), and
 * so does the signed cache cookie the server sets to save a database read. A POST, PUT, PATCH or DELETE carries the headers the request
 * rules ask of a browser: a JSON content type and `X-Torq: 1`. The browser adds the origin.
 */
export async function api<T>(
  path: string,
  /** `keepalive`: the request still goes out if the page closes while it is on its way (a deferred revoke). */
  init: {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
    body?: unknown
    keepalive?: boolean
    /** Extra request headers, such as a notification trigger's `Idempotency-Key`. */
    headers?: Record<string, string>
  } = {},
): Promise<T> {
  let response: Response
  try {
    response = await fetch(path, {
      method: init.method ?? 'GET',
      credentials: 'same-origin',
      headers: {
        ...init.headers,
        ...(init.method === undefined || init.method === 'GET'
          ? { accept: 'application/json' }
          : { 'content-type': 'application/json', 'x-torq': '1' }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      keepalive: init.keepalive,
    })
  } catch {
    throw new ApiError(0, 'offline', 'The network is down.')
  }
  const text = await response.text()
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    // A body that isn't JSON is treated as no body.
  }
  if (!response.ok) {
    const body = (parsed ?? {}) as { error?: string; message?: string }
    throw new ApiError(
      response.status,
      body.error ?? 'error',
      body.message ?? `The server answered with ${response.status}.`,
    )
  }
  return parsed as T
}

/** Only a path that starts with `/` and not `//` is a place to go back to after signing in. */
export function safeNext(value: string | null | undefined): string | null {
  return value && value.startsWith('/') && !value.startsWith('//') ? value : null
}

let onUnauthorized: (() => void) | null = null
/** The router registers what to do when the session is gone: go to sign-in, and come back afterwards. */
export function setUnauthorizedHandler(handler: () => void): void {
  onUnauthorized = handler
}

const lostSession = (error: unknown) => {
  if (error instanceof ApiError && error.status === 401) onUnauthorized?.()
}

/** Query data stays fresh for 30 s, so moving between views doesn't refetch. A 4xx is never retried. */
export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: lostSession }),
  mutationCache: new MutationCache({ onError: lostSession }),
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 10 * 60_000,
      refetchOnWindowFocus: true,
      retryDelay: (attempt) => Math.min(500 * 2 ** attempt, 4000),
      retry: (count, error) => !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 2,
    },
  },
})

const qs = (params: Record<string, string | number | undefined>) =>
  Object.entries(params)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`)
    .join('&')

export type ChannelKey = { appId: string; platform: string; channel: string }

/** The most days any chart can show. Every range (7, 14, 30, 90) is cut from one fetch, so switching never waits. */
export const MAX_DAYS = 90

export const keys = {
  me: ['me'] as const,
  projects: ['projects'] as const,
  releases: (c: ChannelKey) => ['releases', c.appId, c.platform, c.channel] as const,
  channelDays: (c: ChannelKey) => ['channel-days', c.appId, c.platform, c.channel] as const,
  release: (id: string) => ['release', id] as const,
  errors: (releaseId: string) => ['errors', releaseId] as const,
  compare: (a: string, b: string, days: number) => ['compare', a, b, days] as const,
  experiments: (c: ChannelKey) => ['experiments', c.appId, c.platform, c.channel] as const,
  ramps: (c: ChannelKey, frameworkId: string) => ['ramps', c.appId, c.platform, c.channel, frameworkId] as const,
  experiment: (id: string) => ['experiment', id] as const,
  binaries: (c: ChannelKey) => ['binaries', c.appId, c.platform, c.channel] as const,
  audit: (target: string) => ['audit', target] as const,
  tokens: ['tokens'] as const,
  /** Every list of items. `open` and `acknowledged` are what the Open view and the top bar's count read. */
  items: ['items'] as const,
  item: (appId: string, number: number) => ['item', appId, number] as const,
  checkSettings: ['check-settings'] as const,
  settings: ['settings'] as const,
  members: ['members'] as const,
  invites: ['invites'] as const,
  passkeys: ['passkeys'] as const,
  targets: ['alert-targets'] as const,
  /** Everything the notification pages read for one app, so one invalidation refreshes a tab. */
  notify: (appId: string | undefined) => ['notify', appId ?? ''] as const,
}

export const meQuery = () => ({ queryKey: keys.me, queryFn: () => api<MeResponse>('/v1/dash/me') })

export const useMe = (): UseQueryResult<MeResponse, ApiError> => useQuery(meQuery())

export const useProjects = (): UseQueryResult<ProjectsResponse, ApiError> =>
  useQuery({ queryKey: keys.projects, queryFn: () => api<ProjectsResponse>('/v1/dash/projects') })

export const useReleases = (c: ChannelKey, enabled = true): UseQueryResult<ReleasesResponse, ApiError> =>
  useQuery({
    queryKey: keys.releases(c),
    queryFn: () => api<ReleasesResponse>(`/v1/dash/releases?${qs({ ...c, limit: 100 })}`),
    enabled,
  })

export const useChannelDays = (c: ChannelKey): UseQueryResult<ChannelDaysResponse, ApiError> =>
  useQuery({
    queryKey: keys.channelDays(c),
    queryFn: () => api<ChannelDaysResponse>(`/v1/dash/channel-days?${qs({ ...c, days: MAX_DAYS })}`),
  })

export const releaseQuery = (id: string) => ({
  queryKey: keys.release(id),
  queryFn: () => api<ReleaseResponse>(`/v1/dash/releases/${encodeURIComponent(id)}?${qs({ days: MAX_DAYS })}`),
})

export const useRelease = (id: string): UseQueryResult<ReleaseResponse, ApiError> => useQuery(releaseQuery(id))

/** A release's error groups, most reports first, and its map's details (`GET /v1/dash/releases/:id/errors`). */
export const useErrors = (releaseId: string): UseQueryResult<ErrorsResponse, ApiError> =>
  useQuery({
    queryKey: keys.errors(releaseId),
    queryFn: () => api<ErrorsResponse>(`/v1/dash/releases/${encodeURIComponent(releaseId)}/errors`),
  })

/** Two releases of one channel, counted over the same days (`days` is the range toggle's choice). */
export const useCompare = (a: string, b: string, days: number): UseQueryResult<CompareResponse, ApiError> =>
  useQuery({
    queryKey: keys.compare(a, b, days),
    queryFn: () => api<CompareResponse>(`/v1/dash/compare?${qs({ a, b, days })}`),
  })

/** The channel's experiments, newest first (at most 50): the running one, then the past ones. */
export const useExperiments = (c: ChannelKey, enabled = true): UseQueryResult<ListExperimentsResponse, ApiError> =>
  useQuery({
    queryKey: keys.experiments(c),
    queryFn: () => api<ListExperimentsResponse>(`/v1/dash/experiments?${qs(c)}`),
    enabled,
  })

/**
 * The current ramp for a framework id on the channel (`current` is one entry at most): what the Set up dialog reads to
 * warn that starting a ramp ends another release's.
 */
export const useRamps = (c: ChannelKey, frameworkId: string, enabled = true): UseQueryResult<RampsResponse, ApiError> =>
  useQuery({
    queryKey: keys.ramps(c, frameworkId),
    queryFn: () => api<RampsResponse>(`/v1/dash/ramps?${qs({ ...c, frameworkId })}`),
    enabled,
  })

/** One experiment's numbers: its arms' counts over its window and a row for each day. */
export const useExperiment = (id: string): UseQueryResult<ExperimentData, ApiError> =>
  useQuery({
    queryKey: keys.experiment(id),
    queryFn: () => api<ExperimentData>(`/v1/dash/experiments/${encodeURIComponent(id)}`),
  })

export const useBinaries = (c: ChannelKey): UseQueryResult<DashBinariesResponse, ApiError> =>
  useQuery({
    queryKey: keys.binaries(c),
    queryFn: () => api<DashBinariesResponse>(`/v1/dash/binaries?${qs(c)}`),
  })

export const useAudit = (target: string): UseQueryResult<AuditResponse, ApiError> =>
  useQuery({
    queryKey: keys.audit(target),
    queryFn: () => api<AuditResponse>(`/v1/dash/audit?${qs({ target, limit: 5 })}`),
  })

/**
 * The release's newest `ramp.ended` row, fetched on its own so the panel's sentence about who ended a ramp doesn't
 * depend on the newest five rows. Off until the ramp has ended. The key sits under `['audit', target]`, so the
 * writes that invalidate a release's audit rows refresh it too.
 */
export const useRampEnded = (target: string, enabled: boolean): UseQueryResult<AuditResponse, ApiError> =>
  useQuery({
    queryKey: [...keys.audit(target), 'ramp.ended'] as const,
    queryFn: () => api<AuditResponse>(`/v1/dash/audit?${qs({ target, action: 'ramp.ended', limit: 1 })}`),
    enabled,
  })

/** Settings → Tokens: the member's own personal tokens, and for an owner every service token. */
export const useTokens = (): UseQueryResult<TokensResponse, ApiError> =>
  useQuery({ queryKey: keys.tokens, queryFn: () => api<TokensResponse>('/v1/dash/tokens') })

/** Settings → Checks: one entry per kind, with the settings in force. */
export const useCheckSettings = (enabled = true): UseQueryResult<CheckSettingsResponse, ApiError> =>
  useQuery({
    queryKey: keys.checkSettings,
    queryFn: () => api<CheckSettingsResponse>('/v1/dash/check-settings'),
    enabled,
  })

/** Settings → Feedback: the deployment's settings (retention and the daily caps). Only an owner can read them. */
export const useSettings = (enabled = true): UseQueryResult<DashSettings, ApiError> =>
  useQuery({ queryKey: keys.settings, queryFn: () => api<DashSettings>('/v1/dash/settings'), enabled })

/** The members, for the Assign dialog. Only an owner can read them. */
export const useMembers = (enabled: boolean): UseQueryResult<MembersResponse, ApiError> =>
  useQuery({ queryKey: keys.members, queryFn: () => api<MembersResponse>('/v1/dash/members'), enabled })

/** Settings → Members' pending invites: unused and not expired. */
export const useInvites = (): UseQueryResult<InvitesResponse, ApiError> =>
  useQuery({ queryKey: keys.invites, queryFn: () => api<InvitesResponse>('/v1/dash/invites') })

/** Settings → Alerts: every target, in the order they were added. Only an owner can read them. */
export const useTargets = (): UseQueryResult<AlertTargetsResponse, ApiError> =>
  useQuery({ queryKey: keys.targets, queryFn: () => api<AlertTargetsResponse>('/v1/dash/alert-targets') })

/** Settings → Passkeys: the signed-in member's own, oldest first. */
export const usePasskeys = (): UseQueryResult<PasskeysResponse, ApiError> =>
  useQuery({ queryKey: keys.passkeys, queryFn: () => api<PasskeysResponse>('/v1/dash/passkeys') })

/** One item, with its tags (and a report's thread). */
export const itemQuery = (appId: string, number: number) => ({
  queryKey: keys.item(appId, number),
  queryFn: () => api<ItemResponse>(`/v1/dash/items/${encodeURIComponent(appId)}/${number}`),
})
export const useItem = (appId: string, number: number): UseQueryResult<ItemResponse, ApiError> =>
  useQuery(itemQuery(appId, number))

/** A list of items from the server: `scope` names it in the cache, `params` is the query string. */
export const itemsQuery = (scope: string, params: Record<string, string | number | undefined> = {}) => ({
  queryKey: [...keys.items, scope] as const,
  queryFn: () => api<ItemsResponse>(`/v1/dash/items?${qs({ ...params, limit: ITEMS_LIMIT })}`),
  // The inbox is fetched again every five minutes, and only while the page is visible: the default pauses a hidden tab.
  refetchInterval: motion.inboxRefresh,
  refetchIntervalInBackground: false,
})

/** The server's page size. An item has no id to page by, so each list shows the newest this many. */
export const ITEMS_LIMIT = 100

/** Settings → Audit: pages of 50, newest first, optionally one release's rows. `Load older` fetches the next page. */
export const AUDIT_PAGE = 50
export const useAuditLog = (target: string | undefined) =>
  useInfiniteQuery({
    queryKey: ['audit-log', target ?? ''] as const,
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) =>
      api<AuditResponse>(`/v1/dash/audit?${qs({ target, before: pageParam, limit: AUDIT_PAGE })}`),
    getNextPageParam: (last) =>
      last.entries.length < AUDIT_PAGE ? undefined : last.entries[last.entries.length - 1]?.id,
  })

/**
 * The time of the oldest fetch among the queries on screen, for "Showing data from 10:42". Falls back to now.
 */
export function oldestFetch(results: { dataUpdatedAt: number }[]): Date {
  const times = results.map((r) => r.dataUpdatedAt).filter((t) => t > 0)
  return new Date(times.length > 0 ? Math.min(...times) : Date.now())
}

// ---- Notifications (docs/designs/notifications.md, section 9). The same routes the backend calls, under `/v1/dash`. ----

/** `/v1/dash/notify/apps/:appId` plus a path. */
export const notifyPath = (appId: string, rest: string) => `/v1/dash/notify/apps/${encodeURIComponent(appId)}${rest}`

/** The notification calls are off until an app is chosen: a deployment with no project has nothing to read. */
const notifyKey = (appId: string | undefined, ...rest: unknown[]) => [...keys.notify(appId), ...rest] as const

/** The app's workflows: key, current version, whether it is switched on, and its category. */
export const useNotifyWorkflows = (appId: string | undefined): UseQueryResult<NotifyWorkflowsResponse, ApiError> =>
  useQuery({
    queryKey: notifyKey(appId, 'workflows'),
    queryFn: () => api<NotifyWorkflowsResponse>(notifyPath(appId!, '/workflows')),
    enabled: Boolean(appId),
  })

/** One workflow: its head, and every version with its definition. */
export const useNotifyWorkflow = (
  appId: string | undefined,
  key: string,
): UseQueryResult<NotifyWorkflowResponse, ApiError> =>
  useQuery({
    queryKey: notifyKey(appId, 'workflow', key),
    queryFn: () => api<NotifyWorkflowResponse>(notifyPath(appId!, `/workflows/${encodeURIComponent(key)}`)),
    enabled: Boolean(appId) && key !== '',
  })

/** The message log, newest first. `Load more` asks for the page after `next`. */
export const useNotifyMessages = (
  appId: string | undefined,
  filter: { workflow?: string; recipient?: string; status?: string },
) =>
  useInfiniteQuery({
    queryKey: notifyKey(appId, 'messages', filter),
    enabled: Boolean(appId),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api<NotifyMessagesResponse>(notifyPath(appId!, `/messages?${qs({ ...filter, cursor: pageParam })}`)),
    getNextPageParam: (last) => last.next ?? undefined,
  })

/** One message and what became of each push. */
export const useNotifyMessage = (
  appId: string | undefined,
  id: string,
): UseQueryResult<NotifyMessageResponse, ApiError> =>
  useQuery({
    queryKey: notifyKey(appId, 'message', id),
    queryFn: () => api<NotifyMessageResponse>(notifyPath(appId!, `/messages/${encodeURIComponent(id)}`)),
    enabled: Boolean(appId) && id !== '',
  })

/** The installs, found by user or by install id. */
export const useNotifyInstalls = (appId: string | undefined, filter: { user?: string; install?: string }) =>
  useInfiniteQuery({
    queryKey: notifyKey(appId, 'installs', filter),
    enabled: Boolean(appId),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api<NotifyInstallsResponse>(notifyPath(appId!, `/installs?${qs({ ...filter, cursor: pageParam })}`)),
    getNextPageParam: (last) => last.next ?? undefined,
  })

/** Settings → Credentials. Only an owner can read them. */
export const useNotifyCredentials = (
  appId: string | undefined,
  enabled = true,
): UseQueryResult<NotifyCredentialsResponse, ApiError> =>
  useQuery({
    queryKey: notifyKey(appId, 'credentials'),
    queryFn: () => api<NotifyCredentialsResponse>(notifyPath(appId!, '/credentials')),
    enabled: Boolean(appId) && enabled,
  })

/** Settings → User keys. Only an owner can read them. */
export const useNotifyKeys = (
  appId: string | undefined,
  enabled = true,
): UseQueryResult<NotifyKeysResponse, ApiError> =>
  useQuery({
    queryKey: notifyKey(appId, 'keys'),
    queryFn: () => api<NotifyKeysResponse>(notifyPath(appId!, '/keys')),
    enabled: Boolean(appId) && enabled,
  })

/** Settings → Webhooks. Only an owner can read them. The list shows each URL's host, never the path. */
export const useNotifyWebhooks = (
  appId: string | undefined,
  enabled = true,
): UseQueryResult<NotifyWebhooksResponse, ApiError> =>
  useQuery({
    queryKey: notifyKey(appId, 'webhooks'),
    queryFn: () => api<NotifyWebhooksResponse>(notifyPath(appId!, '/webhooks')),
    enabled: Boolean(appId) && enabled,
  })
