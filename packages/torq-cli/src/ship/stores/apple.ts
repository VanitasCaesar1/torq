// The App Store Connect API (v1), for TestFlight uploads. Adapted from ShipDeck's `src/core/credentials/asc.ts` (MIT)
// and Apple's public API documentation; see ../PROVENANCE.md. Every request goes through the `fetch` it is given, and no
// message here repeats a token or a key.
import { signEs256Jwt } from 'torq-protocol'
import { CliError } from '../../errors'
import { readStore } from '../store'
import { RETRY_WAITS_MS } from './play'

const API = 'https://api.appstoreconnect.apple.com'
const REQUEST_TIMEOUT_MS = 60_000
const MAX_MESSAGE = 300
const MAX_PAGES = 5

/** A token lives 15 minutes (Apple's limit is 20) and is signed again when less than 2 minutes remain. */
const TOKEN_LIFETIME_S = 15 * 60
const TOKEN_REFRESH_S = 2 * 60

export interface AppleKey {
  keyId: string
  issuerId: string
  /** The `.p8` file's text: an unencrypted PKCS #8 P-256 key. */
  privateKey: string
}

export interface AppleDeps {
  fetch: typeof fetch
  /** Waits between retries and between polls. Tests pass one that returns at once. */
  sleep: (ms: number) => Promise<void>
  /** Seconds since the epoch. Tests pass a clock they can move. */
  now?: () => number
  /** Told about every token signed, so nothing Torq prints repeats it. */
  register?: (value: string) => void
}

/** An App Store Connect answer that is not a success. `status` is 0 when Apple could not be reached. */
export class AppleError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'AppleError'
  }
}

/** What Apple says about a build's processing, in Torq's words. */
export type BuildProcessing = 'processing' | 'ready' | 'failed'

export interface AppleBuild {
  /** The App Store Connect build id. */
  id: string
  /** Apple's `processingState`: `PROCESSING`, `FAILED`, `INVALID` or `VALID`. */
  processingState: string
  state: BuildProcessing
}

export interface AppleIssue {
  code: string
  description: string
}

export interface AppleUploadState {
  state: string
  errors: AppleIssue[]
  warnings: AppleIssue[]
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}

/** Apple's error envelope (`{ "errors": [{ "title", "detail" }] }`) as one line, cut short, or an empty string. */
function errorMessage(body: unknown): string {
  const errors = asRecord(body).errors
  if (!Array.isArray(errors)) return ''
  return errors
    .map((error) => {
      const { title, detail } = asRecord(error)
      return [title, detail].filter((part): part is string => typeof part === 'string' && part !== '').join(': ')
    })
    .filter((line) => line !== '')
    .join('; ')
    .slice(0, MAX_MESSAGE)
}

const processingOf = (state: string): BuildProcessing =>
  state === 'VALID' ? 'ready' : state === 'FAILED' || state === 'INVALID' ? 'failed' : 'processing'

export class AppleClient {
  private cached: { token: string; expires: number } | null = null

  constructor(
    private readonly key: AppleKey,
    readonly deps: AppleDeps,
  ) {}

  private now = (): number => this.deps.now?.() ?? Math.floor(Date.now() / 1000)

  /** The current token, signed again when it is about to expire (polling lasts up to 30 minutes). */
  private async token(): Promise<string> {
    const now = this.now()
    if (this.cached !== null && this.cached.expires - now > TOKEN_REFRESH_S) return this.cached.token
    let token: string
    try {
      token = await signEs256Jwt(
        { kid: this.key.keyId, typ: 'JWT' },
        { iss: this.key.issuerId, iat: now, exp: now + TOKEN_LIFETIME_S, aud: 'appstoreconnect-v1' },
        this.key.privateKey,
      )
    } catch (error) {
      throw new AppleError(error instanceof Error ? error.message : 'could not sign an App Store Connect token', 0)
    }
    this.deps.register?.(token)
    this.cached = { token, expires: now + TOKEN_LIFETIME_S }
    return token
  }

  /** One request, retried on 429 and 5xx. Returns the answer's JSON, `{}` when it has no body. */
  private async call(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
    // A pagination link is absolute; it must stay on Apple's host.
    const url = path.startsWith('/') ? `${API}${path}` : path
    if (!url.startsWith(`${API}/`)) throw new AppleError('App Store Connect answered a link to another host', 0)
    const label = `${method} ${path.split('?')[0]?.replace(API, '')}`
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { authorization: `Bearer ${await this.token()}` }
      if (body !== undefined) headers['content-type'] = 'application/json'
      let response: Response
      try {
        response = await this.deps.fetch(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        })
      } catch {
        throw new AppleError(`App Store Connect ${label} could not be reached`, 0)
      }
      const wait = RETRY_WAITS_MS[attempt]
      if ((response.status === 429 || response.status >= 500) && wait !== undefined) {
        await response.body?.cancel().catch(() => {})
        await this.deps.sleep(wait)
        continue
      }
      let parsed: unknown = {}
      try {
        const text = await response.text()
        if (text !== '') parsed = JSON.parse(text)
      } catch {
        if (response.ok)
          throw new AppleError(`App Store Connect ${label} answered with text that is not JSON`, response.status)
      }
      if (!response.ok) {
        const message = errorMessage(parsed)
        throw new AppleError(
          `App Store Connect ${label} answered ${response.status}${message === '' ? '' : `: ${message}`}`,
          response.status,
        )
      }
      return asRecord(parsed)
    }
  }

  /** The App Store Connect id of the app with this bundle id, or null when the key can see none. */
  async appExists(bundleId: string): Promise<string | null> {
    const found = await this.call(
      'GET',
      `/v1/apps?${new URLSearchParams({ 'filter[bundleId]': bundleId, limit: '2' })}`,
    )
    const apps = Array.isArray(found.data) ? found.data : []
    const id = apps.map((app) => asRecord(app)).find((app) => asRecord(app.attributes).bundleId === bundleId)?.id
    return typeof id === 'string' && id !== '' ? id : null
  }

  /** Every build of one app and marketing version, following Apple's pagination links a few pages deep. */
  private async builds(appId: string, version: string, build?: number): Promise<Record<string, unknown>[]> {
    const query = new URLSearchParams({
      'filter[app]': appId,
      'filter[preReleaseVersion.version]': version,
      sort: '-uploadedDate',
      limit: '200',
    })
    if (build !== undefined) query.set('filter[version]', String(build))
    const found: Record<string, unknown>[] = []
    let next: string | undefined = `/v1/builds?${query}`
    for (let page = 0; next !== undefined && page < MAX_PAGES; page++) {
      const answer: Record<string, unknown> = await this.call('GET', next)
      for (const item of Array.isArray(answer.data) ? answer.data : []) found.push(asRecord(item))
      const link = asRecord(answer.links).next
      next = typeof link === 'string' && link !== '' ? link : undefined
    }
    return found
  }

  /** The highest build number Apple holds for the marketing version, 0 when it holds none. */
  async highestBuild(appId: string, version: string): Promise<number> {
    return (await this.builds(appId, version))
      .map((item) => String(asRecord(item.attributes).version ?? ''))
      .filter((text) => /^\d+$/.test(text))
      .map(Number)
      .reduce((a, b) => Math.max(a, b), 0)
  }

  /** The build as Apple lists it, or null while Apple has not listed it yet (an upload takes a while to appear). */
  async buildState(appId: string, version: string, build: number): Promise<AppleBuild | null> {
    const item = (await this.builds(appId, version, build))[0]
    if (item === undefined) return null
    const attributes = asRecord(item.attributes)
    const processingState = typeof attributes.processingState === 'string' ? attributes.processingState : 'PROCESSING'
    if (typeof item.id !== 'string' || item.id === '')
      throw new AppleError('App Store Connect answered a build without an id', 200)
    return { id: item.id, processingState, state: processingOf(processingState) }
  }

  /** Creates the build upload, which Apple wants before any file. Returns its id. */
  async createBuildUpload(appId: string, version: string, build: number): Promise<string> {
    const created = await this.call('POST', '/v1/buildUploads', {
      data: {
        type: 'buildUploads',
        attributes: { cfBundleShortVersionString: version, cfBundleVersion: String(build), platform: 'IOS' },
        relationships: { app: { data: { type: 'apps', id: appId } } },
      },
    })
    return idOf(created, 'build upload')
  }

  /** Registers the `.ipa` as a file of the upload. Apple answers where each part goes. */
  async createBuildUploadFile(
    uploadId: string,
    fileName: string,
    fileSize: number,
  ): Promise<{ id: string; operations: unknown[] }> {
    const created = await this.call('POST', '/v1/buildUploadFiles', {
      data: {
        type: 'buildUploadFiles',
        attributes: { fileName, fileSize, uti: 'com.apple.ipa', assetType: 'ASSET' },
        relationships: { buildUpload: { data: { type: 'buildUploads', id: uploadId } } },
      },
    })
    const operations = asRecord(asRecord(created.data).attributes).uploadOperations
    return { id: idOf(created, 'build upload file'), operations: Array.isArray(operations) ? operations : [] }
  }

  /**
   * The state of a build upload (`GET /v1/buildUploads/{id}`): `AWAITING_UPLOAD`, `PROCESSING`, `COMPLETE` or `FAILED`,
   * with the errors Apple gives. A shape or value Torq does not know counts as still processing.
   */
  async buildUploadState(uploadId: string): Promise<AppleUploadState> {
    const answer = await this.call('GET', `/v1/buildUploads/${encodeURIComponent(uploadId)}`)
    const state = asRecord(asRecord(asRecord(answer.data).attributes).state)
    const known = ['AWAITING_UPLOAD', 'PROCESSING', 'COMPLETE', 'FAILED']
    const issues = (value: unknown): AppleIssue[] =>
      (Array.isArray(value) ? value : []).flatMap((item) => {
        const { code, description } = asRecord(item)
        return typeof description === 'string' || typeof code === 'string'
          ? [
              {
                code: typeof code === 'string' ? code : '',
                description: typeof description === 'string' ? description : '',
              },
            ]
          : []
      })
    return {
      state: typeof state.state === 'string' && known.includes(state.state) ? state.state : 'PROCESSING',
      errors: issues(state.errors),
      warnings: issues(state.warnings),
    }
  }

  /** Tells Apple every part is in place, with the file's MD5, so it starts processing. */
  async markUploaded(fileId: string, md5: string): Promise<void> {
    await this.call('PATCH', `/v1/buildUploadFiles/${encodeURIComponent(fileId)}`, {
      data: {
        type: 'buildUploadFiles',
        id: fileId,
        attributes: { uploaded: true, sourceFileChecksums: { file: { hash: md5, algorithm: 'MD5' } } },
      },
    })
  }
}

function idOf(answer: Record<string, unknown>, what: string): string {
  const id = asRecord(answer.data).id
  if (typeof id !== 'string' || !/^[\w-]+$/.test(id))
    throw new AppleError(`App Store Connect answered a ${what} without a usable id`, 200)
  return id
}

/** Parses the stored key (`asc-upload.json`) into an `AppleKey`. */
function parseKey(text: string): AppleKey {
  try {
    const { keyId, issuerId, privateKey } = JSON.parse(text) as Record<string, unknown>
    if (typeof keyId === 'string' && typeof issuerId === 'string' && typeof privateKey === 'string')
      return { keyId, issuerId, privateKey }
  } catch {
    // Falls through to the message.
  }
  throw new CliError(
    'the stored App Store Connect key is not valid. Import it again with `torq credentials import-asc-key`',
  )
}

/**
 * Reads the App Store Connect key from the store. Returns null when none is stored. The key is registered as a secret
 * by the store, and each token the client signs is registered when it is made.
 */
export async function connectApple(
  input: {
    root: string
    env: Record<string, string | undefined>
    fetch: typeof fetch
    registerSecret?: (value: string) => void
  },
  sleep: AppleDeps['sleep'],
  now?: () => number,
): Promise<{ client: AppleClient } | null> {
  const register = input.registerSecret ?? (() => {})
  const store = await readStore(input.root, 'ios', input.env, register)
  const file = store.files.get('asc-upload.json')
  if (file === undefined) return null
  return { client: new AppleClient(parseKey(file.toString('utf8')), { fetch: input.fetch, sleep, now, register }) }
}
