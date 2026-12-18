// Google Play's Android Publisher API v3, for uploads to the internal track. Adapted from ShipDeck's
// `src/core/submit/play.ts` (MIT) and Google's public API documentation; see ../PROVENANCE.md. Every request goes
// through the `fetch` it is given, and no message here repeats a token or a key.
import { googleServiceAccountToken } from 'torq-protocol'
import { CliError } from '../../errors'
import { readStore } from '../store'

export const PLAY_SCOPE = 'https://www.googleapis.com/auth/androidpublisher'
const API = 'https://androidpublisher.googleapis.com'
const BASE = '/androidpublisher/v3/applications'
const TRACK = 'internal'

/**
 * What Play answers (400) when a `completed` release is set on an app that is not yet published. This is Google's
 * documented text; the Q7 spike confirms it on a real unpublished app. Only an answer that contains it triggers the
 * `draft` retry: any other refusal is reported as it is.
 */
export const DRAFT_APP_MESSAGE = 'Only releases with status draft may be created on draft app.'

/** The waits before the first, second and third retry of a 429 or 5xx answer. */
export const RETRY_WAITS_MS: readonly number[] = [1_000, 4_000, 16_000]

const REQUEST_TIMEOUT_MS = 60_000
const UPLOAD_TIMEOUT_MS = 30 * 60_000
const MAX_MESSAGE = 300

export const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export interface PlayDeps {
  fetch: typeof fetch
  /** Waits between retries. Tests pass one that returns at once. */
  sleep: (ms: number) => Promise<void>
}

/** A Play answer that is not a success. `status` is 0 when Play could not be reached. */
export class PlayError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'PlayError'
  }
}

export type PlayOutcome =
  /** The release is on the internal track, `completed`. */
  | 'released'
  /** Play refused `completed` because the app is not published: the release is a draft. */
  | 'draft'
  /** The track holds a higher `versionCode`, so it was left as it is. */
  | 'not_released'

export interface PlayUploadResult {
  versionCode: number
  outcome: PlayOutcome
  /** The highest `versionCode` the track held, for `not_released`. */
  trackVersionCode?: number
}

interface PlayRelease {
  versionCodes?: string[]
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}

/** The message in Google's error envelope (`{ "error": { "message": ... } }`), cut short, or an empty string. */
function errorMessage(body: unknown): string {
  const message = asRecord(asRecord(body).error).message
  return typeof message === 'string' ? message.slice(0, MAX_MESSAGE) : ''
}

export class PlayClient {
  constructor(private readonly deps: PlayDeps) {}

  /** One request, retried on 429 and 5xx. Returns the answer's JSON, `{}` when it has no body. */
  private async call(
    token: string,
    method: string,
    path: string,
    options: { body?: string | Uint8Array; contentType?: string; upload?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const endpoint = path.split('?')[0] as string
    const label = `${method} ${endpoint}`
    const headers: Record<string, string> = { authorization: `Bearer ${token}` }
    if (options.body !== undefined) headers['content-type'] = options.contentType ?? 'application/json'
    const url = `${API}${options.upload === true ? '/upload' : ''}${path}`
    for (let attempt = 0; ; attempt++) {
      let response: Response
      try {
        response = await this.deps.fetch(url, {
          method,
          headers,
          body: options.body,
          redirect: 'error',
          signal: AbortSignal.timeout(options.upload === true ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS),
        })
      } catch {
        throw new PlayError(`Google Play ${label} could not be reached`, 0)
      }
      const wait = RETRY_WAITS_MS[attempt]
      if ((response.status === 429 || response.status >= 500) && wait !== undefined) {
        await response.body?.cancel().catch(() => {})
        await this.deps.sleep(wait)
        continue
      }
      let body: unknown = {}
      try {
        const text = await response.text()
        if (text !== '') body = JSON.parse(text)
      } catch {
        if (response.ok)
          throw new PlayError(`Google Play ${label} answered with text that is not JSON`, response.status)
      }
      if (!response.ok) {
        const message = errorMessage(body)
        throw new PlayError(
          `Google Play ${label} answered ${response.status}${message === '' ? '' : `: ${message}`}`,
          response.status,
        )
      }
      return asRecord(body)
    }
  }

  private editsPath = (packageName: string): string => `${BASE}/${encodeURIComponent(packageName)}/edits`

  private async insertEdit(token: string, packageName: string): Promise<string> {
    const { id } = await this.call(token, 'POST', this.editsPath(packageName), { body: '{}' })
    if (typeof id !== 'string' || id === '') throw new PlayError('Google Play answered an edit without an id', 200)
    return id
  }

  /** Deletes an edit that is no longer needed. A failure to delete one is not worth reporting: edits expire. */
  private async deleteEdit(token: string, packageName: string, editId: string): Promise<void> {
    await this.call(token, 'DELETE', `${this.editsPath(packageName)}/${encodeURIComponent(editId)}`).catch(() => {})
  }

  /** The `versionCode` of every bundle Play holds for the app, from `edits.bundles.list` in a throwaway edit. */
  async versionCodes(token: string, packageName: string): Promise<number[]> {
    const editId = await this.insertEdit(token, packageName)
    try {
      const list = await this.call(token, 'GET', `${this.editsPath(packageName)}/${encodeURIComponent(editId)}/bundles`)
      const bundles = Array.isArray(list.bundles) ? list.bundles : []
      return bundles
        .map((bundle) => asRecord(bundle).versionCode)
        .filter((code): code is number => typeof code === 'number' && Number.isSafeInteger(code))
    } finally {
      await this.deleteEdit(token, packageName, editId)
    }
  }

  /** The highest `versionCode` among the app's bundles, 0 when it has none. */
  async highestVersionCode(token: string, packageName: string): Promise<number> {
    return (await this.versionCodes(token, packageName)).reduce((a, b) => Math.max(a, b), 0)
  }

  /**
   * Checks that the key can open an edit for the app, which is what a release needs. A 403 names the Play Console
   * permission to grant, and a 404 says the app must exist. Anything else is reported as Play said it.
   */
  async canRelease(token: string, packageName: string): Promise<void> {
    try {
      await this.deleteEdit(token, packageName, await this.insertEdit(token, packageName))
    } catch (error) {
      if (error instanceof PlayError && error.status === 403) {
        throw new PlayError(
          `${error.message}. In the Play Console, open Users and permissions, invite the service account's email, and give it access to ${packageName} with the "Release to testing tracks" permission. If the message says the Google Play Android Developer API is not enabled, enable it in the service account's Google Cloud project`,
          403,
        )
      }
      if (error instanceof PlayError && error.status === 404) {
        throw new PlayError(
          `${error.message}. Play has no app ${packageName} that this service account can see: create the app in the Play Console, make its first upload by hand, and give the service account access to it`,
          404,
        )
      }
      throw error
    }
  }

  /**
   * Puts `aab` on the internal track: insert an edit, upload the bundle, read the track, set the release, commit. The
   * release is `completed`, or `draft` after Play refuses a completed one because the app is not published. A track
   * that holds a higher `versionCode` is left as it is (the bundle is still committed). On a 409 the whole flow is
   * tried once more in a new edit.
   */
  async uploadToInternal(token: string, packageName: string, aab: Uint8Array): Promise<PlayUploadResult> {
    try {
      return await this.attempt(token, packageName, aab)
    } catch (error) {
      if (error instanceof PlayError && error.status === 409) return this.attempt(token, packageName, aab)
      throw error
    }
  }

  private async attempt(token: string, packageName: string, aab: Uint8Array): Promise<PlayUploadResult> {
    const editId = await this.insertEdit(token, packageName)
    const edit = `${this.editsPath(packageName)}/${encodeURIComponent(editId)}`
    try {
      const uploaded = await this.call(token, 'POST', `${edit}/bundles?uploadType=media`, {
        body: aab,
        contentType: 'application/octet-stream',
        upload: true,
      })
      const versionCode = uploaded.versionCode
      if (typeof versionCode !== 'number' || !Number.isSafeInteger(versionCode) || versionCode <= 0)
        throw new PlayError('Google Play answered the upload without a versionCode', 200)

      const track = await this.call(token, 'GET', `${edit}/tracks/${TRACK}`).catch(
        (error: unknown): Record<string, unknown> => {
          // A track nobody has released to yet may answer 404.
          if (error instanceof PlayError && error.status === 404) return {}
          throw error
        },
      )
      const held = (Array.isArray(track.releases) ? track.releases : [])
        .flatMap((release: PlayRelease) => (Array.isArray(release.versionCodes) ? release.versionCodes : []))
        .map(Number)
        .filter((code: number) => Number.isSafeInteger(code))
      const trackVersionCode = held.reduce((a: number, b: number) => Math.max(a, b), 0)

      let outcome: PlayOutcome = 'released'
      if (trackVersionCode > versionCode) {
        outcome = 'not_released'
      } else {
        const setRelease = (status: 'completed' | 'draft') =>
          this.call(token, 'PUT', `${edit}/tracks/${TRACK}`, {
            body: JSON.stringify({ track: TRACK, releases: [{ versionCodes: [String(versionCode)], status }] }),
          })
        try {
          await setRelease('completed')
        } catch (error) {
          if (!(error instanceof PlayError) || error.status !== 400 || !error.message.includes(DRAFT_APP_MESSAGE))
            throw error
          await setRelease('draft')
          outcome = 'draft'
        }
      }
      await this.call(token, 'POST', `${edit}:commit`)
      return outcome === 'not_released' ? { versionCode, outcome, trackVersionCode } : { versionCode, outcome }
    } catch (error) {
      await this.deleteEdit(token, packageName, editId)
      throw error
    }
  }
}

/**
 * Reads the Play key from the store and trades it for an access token. Returns null when no key is stored. The key and
 * the token are passed to `registerSecret`, so nothing Torq prints repeats either.
 */
export async function connectPlay(
  input: {
    root: string
    env: Record<string, string | undefined>
    fetch: typeof fetch
    registerSecret?: (value: string) => void
  },
  sleep: PlayDeps['sleep'],
): Promise<{ client: PlayClient; token: string } | null> {
  const register = input.registerSecret ?? (() => {})
  const store = await readStore(input.root, 'android', input.env, register)
  const key = store.files.get('play.json')
  if (key === undefined) return null
  let token: string
  try {
    token = await googleServiceAccountToken(key.toString('utf8'), PLAY_SCOPE, input.fetch)
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : 'could not get a Google access token')
  }
  register(token)
  return { client: new PlayClient({ fetch: input.fetch, sleep }), token }
}
