// Uploads an .ipa through App Store Connect's build upload API and waits for Apple to process it. Adapted from
// ShipDeck's `src/core/submit/appstore-api.ts` (MIT); see ../PROVENANCE.md. The parts go to presigned URLs through the
// client's `fetch`, without the `Authorization` header, and no message here repeats a URL, a token or a key.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { AppleError, type AppleBuild, type AppleClient, type AppleIssue } from './apple'
import { RETRY_WAITS_MS } from './play'

const PART_TIMEOUT_MS = 10 * 60_000

/** How often Apple is asked about a build that is processing. */
export const POLL_INTERVAL_MS = 30_000

export interface Digests {
  sha256: string
  md5: string
  size: number
}

/** The file's SHA-256 (for the record), MD5 (which Apple asks for) and size, in one pass. */
export async function fileDigests(path: string): Promise<Digests> {
  const sha256 = createHash('sha256')
  const md5 = createHash('md5')
  let size = 0
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    sha256.update(chunk)
    md5.update(chunk)
    size += chunk.byteLength
  }
  return { sha256: sha256.digest('hex'), md5: md5.digest('hex'), size }
}

interface Part {
  method: string
  url: string
  offset: number
  length: number
  headers: [string, string][]
}

/** Apple's upload operations, checked: https, no credentials in the URL, and parts that cover the file exactly. */
function partsOf(operations: unknown[], size: number): Part[] {
  const invalid = new AppleError('App Store Connect answered upload operations that do not fit the file', 200)
  const parts = operations.map((operation): Part => {
    const item = operation as Record<string, unknown>
    const { method, url, offset, length, requestHeaders } = item
    if (
      typeof method !== 'string' ||
      !/^[A-Z]+$/.test(method) ||
      typeof url !== 'string' ||
      typeof offset !== 'number' ||
      typeof length !== 'number' ||
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 1
    )
      throw invalid
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw invalid
    }
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') throw invalid
    const headers: [string, string][] = []
    for (const header of Array.isArray(requestHeaders) ? requestHeaders : []) {
      const { name, value } = (header ?? {}) as Record<string, unknown>
      if (typeof name !== 'string' || typeof value !== 'string') throw invalid
      // The presigned URL is the credential; Torq's own token never goes there.
      if (name.toLowerCase() !== 'authorization') headers.push([name, value])
    }
    return { method, url, offset, length, headers }
  })
  parts.sort((a, b) => a.offset - b.offset)
  let end = 0
  for (const part of parts) {
    if (part.offset !== end) throw invalid
    end += part.length
  }
  if (end !== size || parts.length === 0) throw invalid
  return parts
}

/** One part, retried on 429, 5xx and a lost connection. The error names the status, never the URL. */
async function putPart(client: AppleClient, file: string, part: Part): Promise<void> {
  const handle = await open(file, 'r')
  let body: Uint8Array
  try {
    const buffer = Buffer.alloc(part.length)
    const { bytesRead } = await handle.read(buffer, 0, part.length, part.offset)
    if (bytesRead !== part.length) throw new AppleError('the .ipa changed while it was uploaded', 0)
    body = buffer
  } finally {
    await handle.close()
  }
  for (let attempt = 0; ; attempt++) {
    let status = 0
    try {
      const response = await client.deps.fetch(part.url, {
        method: part.method,
        headers: part.headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(PART_TIMEOUT_MS),
      })
      await response.body?.cancel().catch(() => {})
      if (response.ok) return
      status = response.status
    } catch {
      // Status stays 0: the message says the part could not be sent.
    }
    const wait = RETRY_WAITS_MS[attempt]
    if (wait === undefined || (status !== 0 && status !== 429 && status < 500))
      throw new AppleError(
        status === 0
          ? `the .ipa's bytes ${part.offset}-${part.offset + part.length} could not be sent to Apple`
          : `Apple's upload server answered ${status} for the .ipa's bytes ${part.offset}-${part.offset + part.length}`,
        status,
      )
    await client.deps.sleep(wait)
  }
}

export interface IpaUpload {
  path: string
  fileName: string
  appId: string
  /** `CFBundleShortVersionString`. */
  version: string
  /** `CFBundleVersion`. */
  buildNumber: number
  digests: Digests
}

/** Creates the build upload and its file, sends every part, and tells Apple the file is complete. Returns the upload's id. */
export async function uploadIpa(client: AppleClient, upload: IpaUpload): Promise<string> {
  const uploadId = await client.createBuildUpload(upload.appId, upload.version, upload.buildNumber)
  const file = await client.createBuildUploadFile(uploadId, upload.fileName, upload.digests.size)
  for (const part of partsOf(file.operations, upload.digests.size)) await putPart(client, upload.path, part)
  await client.markUploaded(file.id, upload.digests.md5)
  return uploadId
}

export type WaitResult =
  /** Apple finished and the build is usable. */
  | { outcome: 'ready'; build: AppleBuild }
  /** Apple refused the build, or the upload before any build existed (`build` is null then). */
  | { outcome: 'failed'; build: AppleBuild | null; detail: string }
  /** The wait ended with the build still processing, or not listed yet. */
  | { outcome: 'timeout'; build: AppleBuild | null }

const MAX_FAILURE_DETAIL = 500

/** The first few errors of a failed upload, as `code: description`, cut short. */
function failureDetail(errors: AppleIssue[]): string {
  const lines = errors
    .slice(0, 3)
    .map((error) => [error.code, error.description].filter((part) => part !== '').join(': '))
  const text = lines.length === 0 ? '' : `: ${lines.join('; ')}`
  return `Apple rejected the upload${text}`.slice(0, MAX_FAILURE_DETAIL)
}

/**
 * Asks Apple about the build every `intervalMs` until it is ready or failed, or `waitMs` has passed. The time counts
 * the waits Torq asks `sleep` for, so a test with a `sleep` that returns at once still ends.
 */
export async function waitForBuild(
  client: AppleClient,
  input: { appId: string; uploadId: string; version: string; buildNumber: number; waitMs: number },
  intervalMs: number = POLL_INTERVAL_MS,
): Promise<WaitResult> {
  let build: AppleBuild | null = null
  for (let waited = 0; ; waited += intervalMs) {
    build = await client.buildState(input.appId, input.version, input.buildNumber)
    if (build !== null && build.state === 'ready') return { outcome: 'ready', build }
    if (build !== null && build.state === 'failed')
      return { outcome: 'failed', build, detail: `Apple's processing of the build ended as ${build.processingState}` }
    // Until a build is listed, an early rejection (a duplicate number, an invalid binary) shows only on the upload.
    if (build === null) {
      const upload = await client.buildUploadState(input.uploadId).catch(() => null)
      if (upload?.state === 'FAILED') return { outcome: 'failed', build: null, detail: failureDetail(upload.errors) }
    }
    if (waited + intervalMs > input.waitMs) return { outcome: 'timeout', build }
    await client.deps.sleep(intervalMs)
  }
}
