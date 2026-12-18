// A fake of App Store Connect's API for tests. Responses come from `fixtures/apple/`; a test replaces what one endpoint
// answers with `answer`. Nothing here opens a socket.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const BUNDLE_ID = 'dev.example.app'
export const PART_HOST = 'upload.example-apple.test'
/** The query of every presigned URL: the credential Apple's storage checks, which Torq must never print. */
export const PRESIGNED_QUERY = 'X-Signature=presigned-secret-0123456789'

const fixtureDir = join(import.meta.dir, 'fixtures/apple')
export const fixture = (name: string): unknown => JSON.parse(readFileSync(join(fixtureDir, `${name}.json`), 'utf8'))

export interface AppleCall {
  method: string
  /** The endpoint with ids left out, such as `GET builds`, `PATCH buildUploadFiles/:id` or `PUT part`. */
  key: string
  url: string
  authorization: string | null
  headers: Headers
  body: string
  /** The number of bytes a PUT carried. */
  bytes: number
}

/** `respond` builds the body from the request, for answers that depend on it (a certificate for the request sent). */
export type Answer = { status?: number; fixture?: string; body?: unknown; respond?: (call: AppleCall) => unknown }

export function fakeApple(options: { parts?: number } = {}) {
  const calls: AppleCall[] = []
  const queued = new Map<string, Answer[]>()
  const parts = options.parts ?? 2
  const defaults: Record<string, Answer> = {
    'GET apps': { fixture: 'apps' },
    'GET builds': { fixture: 'builds' },
    'POST buildUploads': { fixture: 'build-upload' },
    'GET buildUploads/:id': { fixture: 'build-upload' },
    'POST buildUploadFiles': { fixture: 'build-upload-file' },
    'PATCH buildUploadFiles/:id': { fixture: 'build-upload-file-uploaded' },
    'PUT part': { status: 200, body: {} },
  }

  /** `fileSize` split in `parts` pieces, each with a presigned URL and the headers Apple names. */
  const operationsFor = (fileSize: number) => {
    const size = Math.ceil(fileSize / parts)
    const ops = []
    for (let offset = 0, n = 1; offset < fileSize; offset += size, n++) {
      ops.push({
        method: 'PUT',
        url: `https://${PART_HOST}/ipa/part-${n}?${PRESIGNED_QUERY}`,
        offset,
        length: Math.min(size, fileSize - offset),
        requestHeaders: [
          { name: 'Content-Type', value: 'application/octet-stream' },
          { name: 'x-amz-meta-part', value: String(n) },
        ],
      })
    }
    return ops
  }

  return {
    calls,
    /** The next answers of `key`, one per call; the last repeats. */
    answer(key: string, ...answers: Answer[]): void {
      queued.set(key, answers)
    },
    count: (key: string): number => calls.filter((call) => call.key === key).length,
    fetch: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body
      const text = typeof body === 'string' ? body : ''
      const bytes = body instanceof Uint8Array ? body.byteLength : 0
      const headers = new Headers(init?.headers)
      let key: string
      if (new URL(url).host === PART_HOST) {
        key = `${method} part`
      } else {
        const match =
          /^https:\/\/api\.appstoreconnect\.apple\.com\/v1\/([A-Za-z]+)(?:\/([^/?]+))?(?:\/([A-Za-z]+))?(\?.*)?$/.exec(
            url,
          )
        if (match === null) throw new Error(`the fake App Store Connect was asked for ${url}`)
        key = `${method} ${match[1]}${match[2] === undefined ? '' : '/:id'}${match[3] === undefined ? '' : `/${match[3]}`}`
      }
      const call: AppleCall = {
        method,
        key,
        url,
        authorization: headers.get('authorization'),
        headers,
        body: text,
        bytes,
      }
      calls.push(call)
      const line = queued.get(key)
      const answer = line === undefined ? defaults[key] : line.length > 1 ? line.shift() : line[0]
      if (answer === undefined) throw new Error(`the fake App Store Connect has no answer for ${key}`)
      const json =
        answer.respond?.(call) ?? answer.body ?? (answer.fixture === undefined ? {} : fixture(answer.fixture))
      if (key === 'POST buildUploadFiles' && answer.fixture === 'build-upload-file') {
        const { fileSize } = (JSON.parse(text) as { data: { attributes: { fileSize: number } } }).data.attributes
        const file = json as { data: { attributes: Record<string, unknown> } }
        file.data.attributes = { ...file.data.attributes, fileSize, uploadOperations: operationsFor(fileSize) }
      }
      return Response.json(json, { status: answer.status ?? 200 })
    }) as typeof fetch,
  }
}
