import { useInfiniteQuery, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import type {
  NotifyAudience,
  NotifyAudienceCountResponse,
  NotifyCreateWebhookResponse,
  NotifyCredentialsResponse,
  NotifyInstallsResponse,
  NotifyKeysResponse,
  NotifyMessageResponse,
  NotifyMessagesResponse,
  NotifyEnvironment,
  NotifyPutCredentialResponse,
  NotifyRecipient,
  NotifyTestWebhookResponse,
  NotifyTriggerRequest,
  NotifyTriggerResponse,
  NotifyTriggerStatusResponse,
  NotifyWebhooksResponse,
  NotifyWorkflowResponse,
  NotifyWorkflowsResponse,
} from 'torq-protocol'
import { api, type ApiError, keys, qs } from '@/lib/api'
import type { NotifySearch } from '@/lib/notify-search'

export * from '@/lib/notify-search'

/** A path with the search that is set, so a tab or a row keeps the app and the filters it was given. */
export function notifyHref(path: string, search: NotifySearch = {}): string {
  const query = Object.entries(search)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`)
    .join('&')
  return query === '' ? path : `${path}?${query}`
}

/** The recipient filter of the log: `u:<user id>` or `i:<install id>`. */
export const validRecipientFilter = (value: string): boolean => /^[ui]:./.test(value) && value.length <= 258

// ---- Reads (docs/designs/notifications.md, section 9): the routes the backend calls, under `/v1/dash`. Kept here, not
// in `lib/api`, so only the notification pages load them. --------------------------------------------------------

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

// ---- Messages ----------------------------------------------------------------------------------------------------

/** A message's status as a badge: its tone only. The word comes from the copy, and the icon from the tone. */
export function statusTone(status: string): 'good' | 'warn' | 'crit' | 'info' | 'neutral' {
  switch (status) {
    case 'sent':
      return 'good'
    case 'bounced':
    case 'undelivered':
      return 'crit'
    case 'queued':
    case 'sending':
    case 'delivery_attempted':
      return 'info'
    default:
      return 'neutral'
  }
}

// ---- Send --------------------------------------------------------------------------------------------------------

/** The most recipients one trigger lists, and the count above which the sender must say it saw the number. */
export const MAX_RECIPIENTS = 1000
export const CONFIRM_ABOVE = 1000
/** The most JSON a trigger's data holds (`MAX_DATA_BYTES` in the server's trigger code). */
export const MAX_DATA_BYTES = 32 * 1024

const controlChars = /[\u0000-\u001f\u007f]/

export type Recipients =
  | { ok: true; list: NotifyRecipient[] }
  | { ok: false; problem: 'none' }
  | { ok: false; problem: 'many' }
  | { ok: false; problem: 'bad'; entry: string }

/**
 * Reads the recipients box: one per line (commas and spaces split too). `i:abc` is an install and anything else is a
 * user id, with an optional `u:` in front, as the log writes them. A repeat counts once.
 */
export function parseRecipients(text: string): Recipients {
  const seen = new Set<string>()
  const list: NotifyRecipient[] = []
  for (const raw of text.split(/[\s,]+/)) {
    if (raw === '' || seen.has(raw)) continue
    seen.add(raw)
    const install = raw.startsWith('i:')
    const id = raw.startsWith('u:') || install ? raw.slice(2) : raw
    if (id === '' || id.length > (install ? 64 : 255) || controlChars.test(id))
      return { ok: false, problem: 'bad', entry: raw }
    list.push(install ? { install: id } : id)
  }
  if (list.length === 0) return { ok: false, problem: 'none' }
  if (list.length > MAX_RECIPIENTS) return { ok: false, problem: 'many' }
  return { ok: true, list }
}

export interface AudienceDraft {
  platform: '' | 'ios' | 'android'
  channel: string
  binary: string
  update: string
  rolledBack: string
  users: '' | 'all' | 'identified' | 'anonymous'
}

export const emptyAudience = (): AudienceDraft => ({
  platform: '',
  channel: '',
  binary: '',
  update: '',
  rolledBack: '',
  users: '',
})

/** The range the server takes for an app version: `>=1.4.0`, `<2.0.0`, `1.4.0/41` (`RANGE` in the server's audience code). */
const RANGE = /^\s*(>=|<=|>|<|=)?\s*\d{1,6}(?:\.\d{1,6}){0,3}(?:\/\d{1,6})?\s*$/
export const validBinaryRange = (value: string): boolean => RANGE.test(value)

/** The audience the draft describes, with each blank left out. An empty audience reaches every install, so it is refused. */
export function audienceOf(draft: AudienceDraft): NotifyAudience | null {
  const audience: NotifyAudience = {}
  if (draft.platform) audience.platform = draft.platform
  if (draft.channel.trim()) audience.channel = draft.channel.trim()
  if (draft.binary.trim()) audience.binary = draft.binary.trim()
  if (draft.update.trim()) audience.update = draft.update.trim()
  if (draft.rolledBack.trim()) audience.rolledBack = draft.rolledBack.trim()
  if (draft.users) audience.users = draft.users
  return Object.keys(audience).length === 0 ? null : audience
}

export type DataDraft = { ok: true; data: Record<string, unknown> } | { ok: false; problem: 'invalid' | 'big' }

/** The data box: empty is `{}`; anything else is a JSON object of at most 32 KB. */
export function parseData(text: string): DataDraft {
  if (text.trim() === '') return { ok: true, data: {} }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, problem: 'invalid' }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, problem: 'invalid' }
  if (new TextEncoder().encode(JSON.stringify(value)).length > MAX_DATA_BYTES) return { ok: false, problem: 'big' }
  return { ok: true, data: value as Record<string, unknown> }
}

// ---- The payload preview -----------------------------------------------------------------------------------------

/**
 * A template field as the preview shows it. The server renders Liquid with liquidjs; the console doesn't carry that
 * engine, so it renders only what it can render exactly: plain outputs such as `{{ data.orderId }}`, strict as the
 * server is. A field with a tag, a filter or a value that isn't text, a number or a boolean is `unsupported`, and the
 * page says it renders on the server.
 */
export type Rendered = { text: string } | { unsupported: true } | { unknown: string }

const OUTPUT = /\{\{\s*([A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*)\s*\}\}/g

function lookup(scope: Record<string, unknown>, path: string): { found: true; value: unknown } | { found: false } {
  let value: unknown = scope
  for (const part of path.split('.')) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, part)) return { found: false }
    value = (value as Record<string, unknown>)[part]
  }
  return { found: true, value }
}

export function renderField(source: string, scope: Record<string, unknown>): Rendered {
  const issue: { found: Rendered | null } = { found: null }
  const text = source.replace(OUTPUT, (_, path: string) => {
    if (issue.found) return ''
    const found = lookup(scope, path)
    if (!found.found) {
      issue.found = { unknown: path }
      return ''
    }
    const { value } = found
    if (value === null) return ''
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
    issue.found = { unsupported: true }
    return ''
  })
  if (issue.found) return issue.found
  // What is left of the braces is a tag, a filter, a comment or whitespace control: the server's job.
  if (/\{\{|\{%|\{#/.test(text)) return { unsupported: true }
  return { text }
}

export interface PreviewStep {
  kind: 'push' | 'inbox'
  /** `steps[0]`, or `steps[2].branches[0].steps[1]`. */
  path: string
  title: Rendered | null
  body: Rendered | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The values the sample gives the templates, as `torq notify workflows check` fills them. */
export function previewScope(definition: unknown, data: Record<string, unknown>): Record<string, unknown> {
  const sample = isRecord(definition) && isRecord(definition.sample) ? definition.sample : {}
  const part = (name: string): Record<string, unknown> => (isRecord(sample[name]) ? sample[name] : {})
  return {
    data: { ...part('data'), ...data },
    recipient: { kind: 'user', id: 'sample-user', locale: 'en', timezone: 'UTC', ...part('recipient') },
    install: {
      platform: 'ios',
      channel: 'production',
      binaryVersion: '1.0.0',
      framework: 'nitro-ui',
      ...part('install'),
    },
    refs: {},
  }
}

/** The most steps the preview draws. */
export const PREVIEW_STEPS = 3

/**
 * Every push and inbox step of a workflow in the order the server walks them (a branch's steps where the branch is),
 * with its title and body rendered against the sample and the data the member typed. `more` counts the steps left out.
 */
export function previewOf(definition: unknown, data: Record<string, unknown>): { steps: PreviewStep[]; more: number } {
  const scope = previewScope(definition, data)
  const found: PreviewStep[] = []
  const walk = (steps: unknown, path: string) => {
    if (!Array.isArray(steps)) return
    steps.forEach((step, index) => {
      if (!isRecord(step)) return
      const where = `${path}[${index}]`
      if (step.type === 'push' || step.type === 'inbox') {
        const field = (value: unknown) => (typeof value === 'string' ? renderField(value, scope) : null)
        found.push({ kind: step.type, path: where, title: field(step.title), body: field(step.body) })
      } else if (step.type === 'branch') {
        if (Array.isArray(step.branches)) {
          step.branches.forEach((branch, at) => {
            if (isRecord(branch)) walk(branch.steps, `${where}.branches[${at}].steps`)
          })
        }
        if (isRecord(step.default)) walk(step.default.steps, `${where}.default.steps`)
      }
    })
  }
  walk(isRecord(definition) ? definition.steps : undefined, 'steps')
  return { steps: found.slice(0, PREVIEW_STEPS), more: Math.max(0, found.length - PREVIEW_STEPS) }
}

/** The steps a workflow definition holds, counting a branch's and its default's. */
export function stepCount(definition: unknown): number {
  const count = (steps: unknown): number =>
    Array.isArray(steps)
      ? steps.reduce<number>((total, step) => {
          if (!isRecord(step)) return total
          let n = 1
          if (step.type === 'branch') {
            if (Array.isArray(step.branches)) {
              for (const branch of step.branches) if (isRecord(branch)) n += count(branch.steps)
            }
            if (isRecord(step.default)) n += count(step.default.steps)
          }
          return total + n
        }, 0)
      : 0
  return count(isRecord(definition) ? definition.steps : undefined)
}

/** A workflow definition as the page shows it: two-space JSON. */
export const definitionText = (definition: unknown): string => JSON.stringify(definition, null, 2)

/** The category a definition names, or null. */
export const categoryOf = (definition: unknown): string | null =>
  isRecord(definition) && typeof definition.category === 'string' ? definition.category : null

export const isRequired = (definition: unknown): boolean => isRecord(definition) && definition.required === true

// ---- Credentials -------------------------------------------------------------------------------------------------

/** Reads a service account file's text. Null when it isn't a JSON object. */
export function parseServiceAccount(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

/** A provider key's name in a sentence: `APNs`, with the environment when it isn't `all`. */
export const credentialName = (credential: { provider: string; environment: NotifyEnvironment }): string =>
  `${credential.provider === 'apns' ? 'APNs' : 'FCM'}${credential.environment === 'all' ? '' : ` ${credential.environment}`}`

/** The events a webhook can listen to (`WEBHOOK_EVENTS` in the server's events code). */
export const WEBHOOK_EVENTS = [
  'message.sent',
  'message.undelivered',
  'message.bounced',
  'message.skipped',
  'message.seen',
  'message.read',
  'message.archived',
  'message.interacted',
  'run.completed',
  'run.failed',
] as const

/** A webhook URL the server will take: `https` only. It checks private addresses and redirects itself. */
export function validWebhookUrl(value: string): boolean {
  try {
    const url = new URL(value.trim())
    return url.protocol === 'https:' && url.hostname !== ''
  } catch {
    return false
  }
}

/** A public key PEM, not a private one. */
export const looksLikePublicKey = (value: string): boolean =>
  /-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----/.test(value) && !/PRIVATE KEY/.test(value)

// ---- The writes --------------------------------------------------------------------------------------------------

/**
 * Every change the notification pages make. Nothing changes on screen until the server has answered, and each write
 * refreshes what the app's pages read. A secret a write returns (a webhook's) goes to the caller and nowhere else.
 */
export function useNotifyWrites(appId: string) {
  const client = useQueryClient()
  const refresh = () => {
    void client.invalidateQueries({ queryKey: keys.notify(appId) })
  }
  const path = (rest: string) => notifyPath(appId, rest)
  const encode = encodeURIComponent
  const send = async <T>(
    method: 'POST' | 'PUT' | 'DELETE',
    rest: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<T> => {
    const answer = await api<T>(path(rest), { method, body, headers })
    refresh()
    return answer
  }
  return {
    eraseInstall: (installId: string) => send<null>('DELETE', `/installs/${encode(installId)}`),
    eraseUser: (userId: string) => send<null>('DELETE', `/users/${encode(userId)}`),
    putApns: (body: { keyP8: string; keyId: string; teamId: string; topic: string; environment: NotifyEnvironment }) =>
      send<NotifyPutCredentialResponse>('PUT', '/credentials/apns', body),
    putFcm: (serviceAccount: Record<string, unknown>) =>
      send<NotifyPutCredentialResponse>('PUT', '/credentials/fcm', { serviceAccount }),
    removeCredential: (provider: string) => send<null>('DELETE', `/credentials/${encode(provider)}`),
    addKey: (publicKeyPem: string) => send<{ kid: string }>('POST', '/keys', { publicKeyPem }),
    retireKey: (kid: string) => send<null>('POST', `/keys/${encode(kid)}/retire`, {}),
    addWebhook: (url: string, events: string[]) =>
      send<NotifyCreateWebhookResponse>('POST', '/webhooks', { url, events }),
    removeWebhook: (id: string) => send<null>('DELETE', `/webhooks/${encode(id)}`),
    testWebhook: (id: string) => send<NotifyTestWebhookResponse>('POST', `/webhooks/${encode(id)}/test`, {}),
    /** Not through `send`: counting changes nothing, so it refreshes nothing. */
    countAudience: (audience: NotifyAudience) =>
      api<NotifyAudienceCountResponse>(path('/audience/count'), { method: 'POST', body: { audience } }),
    /**
     * `idempotencyKey` is one per confirmation: a retry after a lost answer replays the first trigger instead of
     * sending again (the server keeps the key 24 hours).
     */
    trigger: (key: string, body: NotifyTriggerRequest, idempotencyKey: string) =>
      send<NotifyTriggerResponse>('POST', `/workflows/${encode(key)}/trigger`, body, {
        'idempotency-key': idempotencyKey,
      }),
    triggerStatus: (id: string) => api<NotifyTriggerStatusResponse>(path(`/triggers/${encode(id)}`)),
  }
}
