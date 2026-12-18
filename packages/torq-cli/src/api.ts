import type {
  AnnouncementResponse,
  AssetPutResponse,
  AssetsMissingResponse,
  AnnouncementsResponse,
  ApiError,
  BinariesResponse,
  BuildNumberRequest,
  BuildNumberResponse,
  CreateStoreUploadRequest,
  CreateStoreUploadResponse,
  StoreUpload,
  StoreUploadsResponse,
  UpdateStoreUploadRequest,
  ChecksDryRunResponse,
  CreateAnnouncementRequest,
  CreateReleaseResponse,
  DashBinariesResponse,
  DashBinary,
  DashBinaryFrameworksResponse,
  DashAnnouncement,
  EndExperimentRequest,
  EndExperimentResponse,
  EndedExperiment,
  EraseFeedbackResponse,
  Experiment,
  ErrorsResponse,
  ExperimentResponse,
  FeedbackExport,
  InsightsResponse,
  ItemResponse,
  ItemsResponse,
  LinkResponse,
  ListExperimentsResponse,
  ListReleasesResponse,
  MeResponse,
  NotifyAddKeyResponse,
  NotifyAudience,
  NotifyAudienceCountResponse,
  NotifyCancelRequest,
  NotifyCancelResponse,
  NotifyCreateScheduleRequest,
  NotifyCreateScheduleResponse,
  NotifyCreateWebhookRequest,
  NotifyCreateWebhookResponse,
  NotifyCredentialsResponse,
  NotifyInstallsResponse,
  NotifyKeysResponse,
  NotifyMessageResponse,
  NotifyMessagesResponse,
  NotifyPutApnsCredentialRequest,
  NotifyPutCredentialResponse,
  NotifyPutFcmCredentialRequest,
  NotifyPutWorkflowResponse,
  NotifySchedulesResponse,
  NotifyTestRequest,
  NotifyTestResponse,
  NotifyTestWebhookResponse,
  NotifyTriggerRequest,
  NotifyTriggerResponse,
  NotifyTriggerStatusResponse,
  NotifyWebhooksResponse,
  NotifyWorkflowResponse,
  NotifyWorkflowsResponse,
  PatchReleaseRequest,
  Platform,
  PutRampRequest,
  PutRampResponse,
  PutSourceMapResponse,
  RampsResponse,
  CancelRampResponse,
  ResumeRampResponse,
  ReleaseResponse,
  Release,
  RegisterBinaryRequest,
  RegisterBinaryResponse,
  RollbackRequest,
  StartExperimentRequest,
  StartExperimentResponse,
} from 'torq-protocol'
import { CliError, ConsoleUnreadableError, HttpError, RampsTooOldError } from './errors'
import { RAMPS_TOO_OLD } from './health'

/** The error for a non-2xx answer. A body of the server's own JSON shape gives the code and the sentence. */
function failure(response: Response, text: string): HttpError {
  let detail = text.slice(0, 200)
  let code: string | null = null
  let sentence: string | null = null
  try {
    const body = JSON.parse(text) as ApiError
    detail = `${body.error}: ${body.message}`
    code = body.error
    sentence = body.message
    // A refused workflow lists its problems with the field of each.
    const problems = (body as { errors?: { path?: string; message?: string }[] }).errors
    if (Array.isArray(problems)) {
      const lines = problems.slice(0, 10).map((problem) => `${problem.path ?? ''}: ${problem.message ?? ''}`)
      detail += ` ${lines.join('; ')}${problems.length > 10 ? `; and ${problems.length - 10} more` : ''}`
    }
  } catch {
    // Not JSON; keep the raw text.
  }
  return new HttpError(response.status, code, `server answered ${response.status} (${detail})`, sentence)
}

/** Sends one bearer-authenticated request. A network failure is a `CliError`. */
async function send(
  base: string,
  token: string,
  doFetch: typeof fetch,
  path: string,
  init: RequestInit,
): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${token}`)
  try {
    return await doFetch(`${base}${path}`, { ...init, headers })
  } catch (error) {
    throw new CliError(`could not reach ${base}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Sends one bearer-authenticated request and returns the parsed JSON. Failures are `CliError`s (`HttpError` for a non-2xx answer). */
async function callServer<T>(
  base: string,
  token: string,
  doFetch: typeof fetch,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await send(base, token, doFetch, path, init)
  const text = await response.text()
  if (!response.ok) throw failure(response, text)
  return JSON.parse(text) as T
}

/** The console Worker's routes that the CLI calls. */
export class ConsoleApi {
  constructor(
    private readonly console: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch,
  ) {}

  /** Who the token belongs to. `member` is null for the admin token and for a service token. */
  me(): Promise<MeResponse> {
    return callServer<MeResponse>(this.console, this.token, this.doFetch, '/v1/dash/me')
  }

  /** Revokes the token this client sends: `torq logout`. A personal or service token can; the admin token can't. */
  async revokeSelf(): Promise<void> {
    await callServer<{ ok: true }>(this.console, this.token, this.doFetch, '/v1/dash/tokens/self', { method: 'DELETE' })
  }

  /** Asks for a single-use owner link. `claim` is for the first owner; `recover` replaces one who lost their passkey. */
  async ownerLink(kind: 'claim' | 'recover'): Promise<string> {
    const result = await callServer<LinkResponse>(this.console, this.token, this.doFetch, `/v1/dash/${kind}`, {
      method: 'POST',
    })
    return result.url
  }

  /**
   * `PUT /v1/dash/releases/<id>/source-map?sha256=<hex of the gzip bytes>`. Publish never sends `replace=1`: a new
   * release id has no map yet; `torq source-map upload --replace` does. The id need not name a release yet, because the
   * map is stored before the release.
   */
  async putSourceMap(
    releaseId: string,
    gzip: Uint8Array<ArrayBuffer>,
    sha256: string,
    options: { replace?: boolean } = {},
  ): Promise<PutSourceMapResponse> {
    const replace = options.replace === true ? '&replace=1' : ''
    const path = `/v1/dash/releases/${encodeURIComponent(releaseId)}/source-map?sha256=${sha256}${replace}`
    const init = { method: 'PUT', headers: { 'content-type': 'application/gzip' }, body: gzip }
    return callServer<PutSourceMapResponse>(this.console, this.token, this.doFetch, path, init)
  }

  /**
   * `GET /v1/dash/releases/<id>/source-map`: the stored gzip bytes, not JSON. A release with no map is an `HttpError`
   * with status 404 and the code `not_found`; a server with no such route answers 404 with no code.
   */
  async getSourceMap(releaseId: string): Promise<Uint8Array<ArrayBuffer>> {
    const path = `/v1/dash/releases/${encodeURIComponent(releaseId)}/source-map`
    const response = await send(this.console, this.token, this.doFetch, path, {})
    if (!response.ok) throw failure(response, await response.text())
    return new Uint8Array(await response.arrayBuffer())
  }

  /**
   * `GET /v1/dash/releases/<id>/errors`: the release's error groups, most reports first, and its stored map's details.
   * A server older than error groups answers 404 with no code, which `isMissingRoute` recognises.
   */
  getErrors(releaseId: string): Promise<ErrorsResponse> {
    const path = `/v1/dash/releases/${encodeURIComponent(releaseId)}/errors`
    return callServer<ErrorsResponse>(this.console, this.token, this.doFetch, path)
  }

  /** Asks what the next run of the checks would do. Nothing is changed on the server. */
  checksDryRun(): Promise<ChecksDryRunResponse> {
    return callServer<ChecksDryRunResponse>(this.console, this.token, this.doFetch, '/v1/dash/checks/run?dryRun=1', {
      method: 'POST',
    })
  }
}

/** The console Worker's asset routes (update-assets.md, section 3). */
export class AssetsApi {
  constructor(
    private readonly console: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch,
  ) {}

  /** `POST /v1/dash/assets/missing`: which of these SHA-256 hashes the server has no stored object for. */
  async missing(sha256: string[]): Promise<string[]> {
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sha256 }),
    }
    const result = await callServer<AssetsMissingResponse>(
      this.console,
      this.token,
      this.doFetch,
      '/v1/dash/assets/missing',
      init,
    )
    return result.missing
  }

  /** `PUT /v1/dash/assets/<sha256>`: one file. 201 when stored now, 200 when it already was. A wrong hash is a 400 `hash_mismatch`. */
  putFile(sha256: string, bytes: Uint8Array<ArrayBuffer>): Promise<AssetPutResponse> {
    const init = { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: bytes }
    return callServer<AssetPutResponse>(this.console, this.token, this.doFetch, `/v1/dash/assets/${sha256}`, init)
  }

  /** `PUT /v1/dash/assets/<sha256>?kind=list`: the canonical list. 201 when stored now, 200 when it already was. */
  putList(sha256: string, bytes: Uint8Array<ArrayBuffer>): Promise<AssetPutResponse> {
    const init = { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: bytes }
    return callServer<AssetPutResponse>(
      this.console,
      this.token,
      this.doFetch,
      `/v1/dash/assets/${sha256}?kind=list`,
      init,
    )
  }
}

/** The most items `torq inbox` and `torq feedback list` collect in one list. */
export const ITEMS_CAP = 5000
const ITEMS_PAGE = 100

/** Items from `/v1/dash/items`, and why the list stops short of every item the console holds: `cap` or `old-server`. */
export interface ItemList {
  items: ItemsResponse['items']
  cut: 'cap' | 'old-server' | null
}

/** The one line printed on stderr when a list is cut. */
export function cutNotice(cut: NonNullable<ItemList['cut']>): string {
  return cut === 'cap'
    ? `warning: only the newest ${ITEMS_CAP.toLocaleString('en-US')} items are listed. Narrow the list with --state or --app.`
    : `warning: only the newest ${ITEMS_PAGE} items are listed, and this console's server cannot page further. Run \`torq deploy\` to update it.`
}

/** Follows `nextBefore` until a short page, or the cap. A server that sends a full page but no cursor is older than it. */
async function listItems(call: <T>(path: string) => Promise<T>, params: URLSearchParams): Promise<ItemList> {
  const items: ItemsResponse['items'] = []
  for (let before: number | undefined; ;) {
    const page = new URLSearchParams(params)
    if (before !== undefined) page.set('before', String(before))
    const answer = await call<ItemsResponse>(`/v1/dash/items?${page}`)
    items.push(...answer.items)
    // The page after exactly 5,000 may be empty, so the cap only cuts once a 5,001st item turns up.
    if (items.length > ITEMS_CAP) return { items: items.slice(0, ITEMS_CAP), cut: 'cap' }
    if (answer.items.length < ITEMS_PAGE) return { items, cut: null }
    if (typeof answer.nextBefore !== 'number') return { items, cut: 'old-server' }
    before = answer.nextBefore
  }
}

/** The inbox routes, on the same console: list items, and change one's state. */
export class InboxApi {
  constructor(
    private readonly console: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch,
  ) {}

  private call<T>(path: string, init: RequestInit = {}): Promise<T> {
    return callServer<T>(this.console, this.token, this.doFetch, path, init)
  }

  /** Items in one state (or any), newest first, in pages of 100 up to the cap. */
  list(query: { state?: string; appId?: string }): Promise<ItemList> {
    const params = new URLSearchParams({ limit: String(ITEMS_PAGE) })
    if (query.state !== undefined) params.set('state', query.state)
    if (query.appId !== undefined) params.set('appId', query.appId)
    return listItems((path) => this.call(path), params)
  }

  /** `POST /v1/dash/items/:appId/:number` with a new state. */
  async setState(appId: string, number: number, state: 'acknowledged' | 'resolved'): Promise<ItemResponse['item']> {
    const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state }) }
    return (await this.call<ItemResponse>(`/v1/dash/items/${encodeURIComponent(appId)}/${number}`, init)).item
  }
}

/** The feedback routes, on the same console. Each takes the app id, which the CLI reads from torq.json or `--app`. */
export class FeedbackApi {
  constructor(
    private readonly console: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch,
  ) {}

  private call<T>(path: string, init: RequestInit = {}): Promise<T> {
    return callServer<T>(this.console, this.token, this.doFetch, path, init)
  }

  list(query: { appId: string; state?: string }): Promise<ItemList> {
    const params = new URLSearchParams({ kind: 'feedback', appId: query.appId, limit: String(ITEMS_PAGE) })
    if (query.state !== undefined) params.set('state', query.state)
    return listItems((path) => this.call(path), params)
  }

  show(appId: string, number: number): Promise<ItemResponse> {
    return this.call<ItemResponse>(`/v1/dash/items/${encodeURIComponent(appId)}/${number}`)
  }

  export(appId: string, number: number): Promise<FeedbackExport> {
    return this.call<FeedbackExport>(`/v1/dash/feedback/${encodeURIComponent(appId)}/${number}/export`)
  }

  erase(appId: string, installId: string): Promise<EraseFeedbackResponse> {
    const params = new URLSearchParams({ appId, installId })
    return this.call<EraseFeedbackResponse>(`/v1/dash/feedback?${params}`, { method: 'DELETE' })
  }
}

/** The announcement routes, on the same console. */
export class AnnouncementsApi {
  constructor(
    private readonly console: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch,
  ) {}

  private call<T>(path: string, init: RequestInit = {}): Promise<T> {
    return callServer<T>(this.console, this.token, this.doFetch, path, init)
  }

  async create(request: CreateAnnouncementRequest): Promise<DashAnnouncement> {
    const body = JSON.stringify(request)
    const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body }
    return (await this.call<AnnouncementResponse>('/v1/dash/announcements', init)).announcement
  }

  /** Every announcement of the app that is showing or scheduled (`current`) or has ended, following the pages. */
  async list(appId: string, show: 'current' | 'ended'): Promise<DashAnnouncement[]> {
    const all: DashAnnouncement[] = []
    let next: string | null = null
    // A page holds up to 100 and each is its own request, so a runaway server can't keep this running.
    for (let page = 0; page < 20; page++) {
      const params = new URLSearchParams({ appId, show, limit: '100' })
      if (next !== null) params.set('before', next)
      const result: AnnouncementsResponse = await this.call<AnnouncementsResponse>(`/v1/dash/announcements?${params}`)
      all.push(...result.announcements)
      next = result.next
      if (next === null) break
    }
    return all
  }

  async end(id: string): Promise<DashAnnouncement> {
    const path = `/v1/dash/announcements/${encodeURIComponent(id)}/end`
    return (await this.call<AnnouncementResponse>(path, { method: 'POST' })).announcement
  }
}

/**
 * The notification routes (notifications.md, section 9), on the same server, under `/v1/notify/apps/<app>/`. They take
 * a bearer token: the admin token, a personal token of an owner, or a `notifier` token where the route allows it.
 */
export class NotifyApi {
  constructor(
    private readonly console: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch,
    private readonly appId: string,
  ) {}

  private path(rest: string): string {
    return `/v1/notify/apps/${encodeURIComponent(this.appId)}${rest}`
  }

  private json(method: string, body: unknown): RequestInit {
    return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  }

  /** A request whose success answer has no body (204). */
  private async none(path: string, init: RequestInit): Promise<void> {
    const response = await send(this.console, this.token, this.doFetch, path, init)
    if (!response.ok) throw failure(response, await response.text())
  }

  listCredentials(): Promise<NotifyCredentialsResponse> {
    return callServer(this.console, this.token, this.doFetch, this.path('/credentials'))
  }

  putApns(request: NotifyPutApnsCredentialRequest): Promise<NotifyPutCredentialResponse> {
    return callServer(this.console, this.token, this.doFetch, this.path('/credentials/apns'), this.json('PUT', request))
  }

  putFcm(request: NotifyPutFcmCredentialRequest): Promise<NotifyPutCredentialResponse> {
    return callServer(this.console, this.token, this.doFetch, this.path('/credentials/fcm'), this.json('PUT', request))
  }

  removeCredential(provider: 'apns' | 'fcm'): Promise<void> {
    return this.none(this.path(`/credentials/${provider}`), { method: 'DELETE' })
  }

  listKeys(): Promise<NotifyKeysResponse> {
    return callServer(this.console, this.token, this.doFetch, this.path('/keys'))
  }

  addKey(publicKeyPem: string): Promise<NotifyAddKeyResponse> {
    return callServer(this.console, this.token, this.doFetch, this.path('/keys'), this.json('POST', { publicKeyPem }))
  }

  retireKey(kid: string): Promise<void> {
    return this.none(this.path(`/keys/${encodeURIComponent(kid)}/retire`), { method: 'POST' })
  }

  /** `POST …/test`: queues a push to one install and returns the id of its message. */
  test(request: NotifyTestRequest): Promise<NotifyTestResponse> {
    return callServer(this.console, this.token, this.doFetch, this.path('/test'), this.json('POST', request))
  }

  /** One message and what became of each of its pushes. */
  message(id: string): Promise<NotifyMessageResponse> {
    return callServer(this.console, this.token, this.doFetch, this.path(`/messages/${encodeURIComponent(id)}`))
  }

  /** `GET …/workflows`. */
  listWorkflows(): Promise<NotifyWorkflowsResponse> {
    return callServer(this.console, this.token, this.doFetch, this.path('/workflows'))
  }

  /** `GET …/workflows/:key`: the head and every version. */
  workflow(key: string): Promise<NotifyWorkflowResponse> {
    return callServer(this.console, this.token, this.doFetch, this.path(`/workflows/${encodeURIComponent(key)}`))
  }

  /** `PUT …/workflows/:key`: adds a version when the content changed. */
  putWorkflow(key: string, definition: unknown): Promise<NotifyPutWorkflowResponse> {
    return callServer(
      this.console,
      this.token,
      this.doFetch,
      this.path(`/workflows/${encodeURIComponent(key)}`),
      this.json('PUT', { definition }),
    )
  }

  /** `POST …/workflows/:key/activate` or `…/deactivate`. */
  setWorkflowActive(key: string, active: boolean): Promise<void> {
    const action = active ? 'activate' : 'deactivate'
    return this.none(this.path(`/workflows/${encodeURIComponent(key)}/${action}`), { method: 'POST' })
  }

  /** `POST …/audience/count`. */
  audienceCount(audience: NotifyAudience): Promise<NotifyAudienceCountResponse> {
    return callServer(
      this.console,
      this.token,
      this.doFetch,
      this.path('/audience/count'),
      this.json('POST', { audience }),
    )
  }

  /** `POST …/workflows/:key/trigger`. */
  trigger(key: string, request: NotifyTriggerRequest, idempotencyKey?: string): Promise<NotifyTriggerResponse> {
    const init = this.json('POST', request)
    if (idempotencyKey !== undefined)
      init.headers = { ...(init.headers as Record<string, string>), 'idempotency-key': idempotencyKey }
    return callServer(
      this.console,
      this.token,
      this.doFetch,
      this.path(`/workflows/${encodeURIComponent(key)}/trigger`),
      init,
    )
  }

  /** `POST …/workflows/:key/cancel`. */
  cancel(key: string, request: NotifyCancelRequest): Promise<NotifyCancelResponse> {
    return callServer(
      this.console,
      this.token,
      this.doFetch,
      this.path(`/workflows/${encodeURIComponent(key)}/cancel`),
      this.json('POST', request),
    )
  }

  /** `POST …/schedules`. */
  createSchedule(request: NotifyCreateScheduleRequest): Promise<NotifyCreateScheduleResponse> {
    return callServer(this.console, this.token, this.doFetch, this.path('/schedules'), this.json('POST', request))
  }

  /** `GET …/schedules`. */
  listSchedules(): Promise<NotifySchedulesResponse> {
    return callServer(this.console, this.token, this.doFetch, this.path('/schedules'))
  }

  /** `DELETE …/schedules/:id`. */
  deleteSchedule(id: string): Promise<void> {
    return this.none(this.path(`/schedules/${encodeURIComponent(id)}`), { method: 'DELETE' })
  }

  /** `GET …/messages`: one page of the log, newest first. */
  messages(filter: {
    workflow?: string
    recipient?: string
    status?: string
    cursor?: string
  }): Promise<NotifyMessagesResponse> {
    const query = new URLSearchParams()
    for (const [name, value] of Object.entries(filter)) if (value !== undefined) query.set(name, value)
    const suffix = query.size === 0 ? '' : `?${query}`
    return callServer(this.console, this.token, this.doFetch, this.path(`/messages${suffix}`))
  }

  /** `DELETE …/users/:userId` or `…/installs/:installId`: erases everything Torq holds about them. */
  erase(kind: 'user' | 'install', id: string): Promise<void> {
    return this.none(this.path(`/${kind}s/${encodeURIComponent(id)}`), { method: 'DELETE' })
  }

  /** `GET …/webhooks`. */
  listWebhooks(): Promise<NotifyWebhooksResponse> {
    return callServer(this.console, this.token, this.doFetch, this.path('/webhooks'))
  }

  /** `POST …/webhooks`: the answer holds the secret, which the server shows only this once. */
  createWebhook(request: NotifyCreateWebhookRequest): Promise<NotifyCreateWebhookResponse> {
    return callServer(this.console, this.token, this.doFetch, this.path('/webhooks'), this.json('POST', request))
  }

  /** `DELETE …/webhooks/:id`. */
  removeWebhook(id: string): Promise<void> {
    return this.none(this.path(`/webhooks/${encodeURIComponent(id)}`), { method: 'DELETE' })
  }

  /** `POST …/webhooks/:id/test`: one signed test event, sent now. */
  testWebhook(id: string): Promise<NotifyTestWebhookResponse> {
    return callServer(this.console, this.token, this.doFetch, this.path(`/webhooks/${encodeURIComponent(id)}/test`), {
      method: 'POST',
    })
  }

  triggerStatus(id: string): Promise<NotifyTriggerStatusResponse> {
    return callServer(this.console, this.token, this.doFetch, this.path(`/triggers/${encodeURIComponent(id)}`))
  }

  /** One page of installs. `next` is the cursor of the following page, or null. */
  listInstalls(filter: { user?: string; install?: string; cursor?: string }): Promise<NotifyInstallsResponse> {
    const params = new URLSearchParams()
    for (const [name, value] of Object.entries(filter)) if (value !== undefined) params.set(name, value)
    const query = params.size > 0 ? `?${params}` : ''
    return callServer(this.console, this.token, this.doFetch, this.path(`/installs${query}`))
  }
}

/** The store-build routes, on the same console: register, unregister, and the read `publish` and `unregister` make. */
export class BinariesApi {
  constructor(
    private readonly console: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch,
  ) {}

  private call<T>(path: string, init: RequestInit = {}): Promise<T> {
    return callServer<T>(this.console, this.token, this.doFetch, path, init)
  }

  /** `POST /v1/dash/binaries`. `alreadyRegistered` tells a 200 from a 201. */
  register(request: RegisterBinaryRequest): Promise<RegisterBinaryResponse> {
    const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) }
    return this.call<RegisterBinaryResponse>('/v1/dash/binaries', init)
  }

  /** `DELETE /v1/dash/binaries`: removes a registered build no device has launched. */
  async unregister(key: {
    appId: string
    platform: Platform
    frameworkId: string
    binaryVersion: string
  }): Promise<void> {
    const params = new URLSearchParams(key)
    await this.call<{ ok: true }>(`/v1/dash/binaries?${params}`, { method: 'DELETE' })
  }

  /**
   * `GET /v1/dash/binaries?group=framework`: every framework id known for the app and platform. No answer, a timeout,
   * a 5xx and a body that is not JSON are one `ConsoleUnreadableError`; a 401 or 403 stays an `HttpError`. Null means
   * the console answered without `frameworks`: a 0.4 console.
   */
  async binaryFrameworks(
    appId: string,
    platform: Platform,
  ): Promise<DashBinaryFrameworksResponse['frameworks'] | null> {
    const params = new URLSearchParams({ appId, platform, group: 'framework' })
    const body = await this.read<Partial<DashBinaryFrameworksResponse>>(`/v1/dash/binaries?${params}`)
    return Array.isArray(body?.frameworks) ? body.frameworks : null
  }

  /**
   * `GET /v1/dash/binaries`: the newest 100 builds of the app and platform, each with its `framework` and, for a
   * registered build, its `bytecodeVersion`, which the grouped read leaves out. Errors are `binaryFrameworks`'s. Null
   * means the console answered without `binaries`.
   */
  async binaryRows(appId: string, platform: Platform, channel?: string): Promise<DashBinary[] | null> {
    const params = new URLSearchParams({ appId, platform })
    // With a channel, a build registered for it answers with that channel instead of its first registration's.
    if (channel !== undefined) params.set('channel', channel)
    const body = await this.read<Partial<DashBinariesResponse>>(`/v1/dash/binaries?${params}`)
    return Array.isArray(body?.binaries) ? body.binaries : null
  }

  private async read<T>(path: string): Promise<T | null> {
    try {
      return await this.call<T | null>(path, { signal: AbortSignal.timeout(10_000) })
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status >= 500) throw new ConsoleUnreadableError(this.console, `the console answered ${error.status}`)
        throw error
      }
      if (error instanceof SyntaxError) throw new ConsoleUnreadableError(this.console, 'it did not answer with JSON')
      if (error instanceof CliError) throw new ConsoleUnreadableError(this.console, error.message)
      throw error
    }
  }
}

/** The Ship routes, on the same console: build numbers, and the records of uploads to a store. */
export class ShipApi {
  constructor(
    private readonly console: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch,
  ) {}

  private call<T>(path: string, init: RequestInit = {}): Promise<T> {
    return callServer<T>(this.console, this.token, this.doFetch, path, init)
  }

  private json(method: string, body: unknown): RequestInit {
    return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  }

  readonly buildNumbers = {
    /** `POST /v1/dash/build-numbers`: the next number, one above the floor and everything the server knows. */
    take: (request: BuildNumberRequest): Promise<BuildNumberResponse> =>
      this.call<BuildNumberResponse>('/v1/dash/build-numbers', this.json('POST', request)),
  }

  readonly storeUploads = {
    /** `POST /v1/dash/store-uploads`. */
    create: (request: CreateStoreUploadRequest): Promise<CreateStoreUploadResponse> =>
      this.call<CreateStoreUploadResponse>('/v1/dash/store-uploads', this.json('POST', request)),
    /** `PATCH /v1/dash/store-uploads/<id>`. */
    update: (id: string, request: UpdateStoreUploadRequest): Promise<StoreUpload> =>
      this.call<StoreUpload>(`/v1/dash/store-uploads/${encodeURIComponent(id)}`, this.json('PATCH', request)),
    /** `GET /v1/dash/store-uploads`: every page of the app's uploads, newest first, by following `nextBefore`. */
    list: async (appId: string, platform?: Platform): Promise<StoreUpload[]> => {
      const uploads: StoreUpload[] = []
      for (let before: number | undefined; ;) {
        const params = new URLSearchParams({ appId, limit: '100' })
        if (platform !== undefined) params.set('platform', platform)
        if (before !== undefined) params.set('before', String(before))
        const page = await this.call<StoreUploadsResponse>(`/v1/dash/store-uploads?${params}`)
        uploads.push(...page.uploads)
        if (typeof page.nextBefore !== 'number') return uploads
        before = page.nextBefore
      }
    },
  }
}

/** The ramp routes, on the same console. A route the console does not have is a console older than ramps. */
export class RampApi {
  constructor(
    private readonly console: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch,
  ) {}

  private async call<T>(path: string, init: RequestInit = {}): Promise<T> {
    try {
      return await callServer<T>(this.console, this.token, this.doFetch, path, init)
    } catch (error) {
      // "no such release" is a 404 too: then the release is missing, not the route.
      if (
        error instanceof HttpError &&
        error.status === 404 &&
        (error.code === null || error.detail === 'no such route')
      ) {
        throw new RampsTooOldError(RAMPS_TOO_OLD)
      }
      throw error
    }
  }

  private json(method: string, body: unknown): RequestInit {
    return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  }

  /** The current ramps on the channel (one framework id with `frameworkId`), and the ramps of the listed releases. */
  ramps(query: {
    appId: string
    platform: Platform
    channel: string
    frameworkId?: string
    releases?: string[]
  }): Promise<RampsResponse> {
    const params = new URLSearchParams({ appId: query.appId, platform: query.platform, channel: query.channel })
    if (query.frameworkId !== undefined) params.set('frameworkId', query.frameworkId)
    if (query.releases !== undefined) params.set('releases', query.releases.join(','))
    return this.call<RampsResponse>(`/v1/dash/ramps?${params}`)
  }

  /** The release as the console shows it, with its ramp. */
  release(id: string): Promise<ReleaseResponse> {
    return this.call<ReleaseResponse>(`/v1/dash/releases/${encodeURIComponent(id)}`)
  }

  /** Starts a ramp, or edits the active one. */
  put(id: string, request: PutRampRequest): Promise<PutRampResponse> {
    return this.call<PutRampResponse>(`/v1/dash/releases/${encodeURIComponent(id)}/ramp`, this.json('PUT', request))
  }

  cancel(id: string): Promise<CancelRampResponse> {
    return this.call<CancelRampResponse>(`/v1/dash/releases/${encodeURIComponent(id)}/ramp`, { method: 'DELETE' })
  }

  resume(id: string): Promise<ResumeRampResponse> {
    return this.call<ResumeRampResponse>(`/v1/dash/releases/${encodeURIComponent(id)}/ramp/resume`, {
      method: 'POST',
    })
  }
}

/** One row of `GET /v1/admin/server-statements`: the latest statement an app uploaded, without its text. */
export interface ServerStatementRow {
  appId: string
  seq: number
  keyId: string
  /** The release key that signed the statement. An older server does not send it. */
  signerKeyId?: string
  uploadedAt: string
}

/** A thin wrapper over the admin endpoints. */
export class AdminApi {
  constructor(
    private readonly server: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch,
  ) {}

  private call<T>(path: string, init: RequestInit = {}): Promise<T> {
    return callServer<T>(this.server, this.token, this.doFetch, path, init)
  }

  private json(method: string, body: unknown): RequestInit {
    return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  }

  async createRelease(input: {
    manifest: string
    signature: string
    bundle: Uint8Array<ArrayBuffer>
    rolloutPercent: number
    /** Stored stopped (`stopped: "1"`), offered to no device: an arm of an experiment. It sends no rollout percent. */
    stopped?: boolean
  }): Promise<Release> {
    const form = new FormData()
    form.set('manifest', input.manifest)
    form.set('signature', input.signature)
    if (input.stopped === true) form.set('stopped', '1')
    else form.set('rolloutPercent', String(input.rolloutPercent))
    form.set('bundle', new Blob([input.bundle]), 'main.hbc')
    const result = await this.call<CreateReleaseResponse>('/v1/admin/releases', { method: 'POST', body: form })
    return result.release
  }

  async listReleases(query: {
    appId: string
    platform: Platform
    channel: string
    limit?: number
    /** Ask for enabled releases only. An older server ignores this and returns every release. */
    enabled?: boolean
    /** Only releases of these bytes, each with `failedCount`. An older server ignores it. */
    bundleSha256?: string
  }): Promise<Release[]> {
    const params = new URLSearchParams({ appId: query.appId, platform: query.platform, channel: query.channel })
    if (query.bundleSha256 !== undefined) params.set('bundleSha256', query.bundleSha256)
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    if (query.enabled === true) params.set('enabled', '1')
    return (await this.call<ListReleasesResponse>(`/v1/admin/releases?${params}`)).releases
  }

  async patchRelease(id: string, patch: PatchReleaseRequest): Promise<Release> {
    const result = await this.call<CreateReleaseResponse>(
      `/v1/admin/releases/${encodeURIComponent(id)}`,
      this.json('PATCH', patch),
    )
    return result.release
  }

  /** `endedExperiments` is absent from a server older than 0.4.1. */
  rollback(
    request: RollbackRequest,
  ): Promise<{ disabled: number; enabledId: string | null; endedExperiments?: EndedExperiment[] }> {
    return this.call('/v1/admin/rollback', this.json('POST', request))
  }

  async binaries(query: { appId: string; platform: Platform }): Promise<BinariesResponse['binaries']> {
    const params = new URLSearchParams(query)
    return (await this.call<BinariesResponse>(`/v1/admin/binaries?${params}`)).binaries
  }

  /** Every app's latest statement: its `seq` and the server key it names. */
  async serverStatements(): Promise<ServerStatementRow[]> {
    return (await this.call<{ statements: ServerStatementRow[] }>('/v1/admin/server-statements')).statements
  }

  /** Uploads an app's statement. Only the admin token may. The server refuses a key other than its current one. */
  putServerStatement(appId: string, body: { statement: string; signature: string }): Promise<{ seq: number }> {
    return this.call(`/v1/admin/server-statements/${encodeURIComponent(appId)}`, this.json('PUT', body))
  }

  async insights(query: {
    appId: string
    platform: Platform
    channel: string
    days: number
  }): Promise<InsightsResponse['rows']> {
    const params = new URLSearchParams({
      appId: query.appId,
      platform: query.platform,
      channel: query.channel,
      days: String(query.days),
    })
    return (await this.call<InsightsResponse>(`/v1/admin/insights?${params}`)).rows
  }

  /** A channel's experiments, newest first, at most 50. `running` keeps the running ones. */
  async listExperiments(query: {
    appId: string
    channel: string
    platform?: Platform
    name?: string
    running?: boolean
  }): Promise<Experiment[]> {
    const params = new URLSearchParams({ appId: query.appId, channel: query.channel })
    if (query.platform !== undefined) params.set('platform', query.platform)
    if (query.name !== undefined) params.set('name', query.name)
    if (query.running === true) params.set('running', '1')
    return (await this.call<ListExperimentsResponse>(`/v1/admin/experiments?${params}`)).experiments
  }

  async getExperiment(id: string): Promise<Experiment> {
    return (await this.call<ExperimentResponse>(`/v1/admin/experiments/${encodeURIComponent(id)}`)).experiment
  }

  startExperiment(request: StartExperimentRequest): Promise<StartExperimentResponse> {
    return this.call('/v1/admin/experiments', this.json('POST', request))
  }

  async raiseExperiment(id: string, percent: number): Promise<Experiment> {
    const path = `/v1/admin/experiments/${encodeURIComponent(id)}/raise`
    return (await this.call<ExperimentResponse>(path, this.json('POST', { percent }))).experiment
  }

  endExperiment(id: string, request: EndExperimentRequest): Promise<EndExperimentResponse> {
    return this.call(`/v1/admin/experiments/${encodeURIComponent(id)}/end`, this.json('POST', request))
  }
}
