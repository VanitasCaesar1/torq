// A fake of Google's Android Publisher API for tests. Responses come from `fixtures/play/`; a test replaces what one
// endpoint answers with `answer`. Nothing here opens a socket.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const ACCESS_TOKEN = 'ya29.test-access-token-0123456789'
export const PACKAGE = 'dev.example.app'

const fixtureDir = join(import.meta.dir, 'fixtures/play')
export const fixture = (name: string): unknown => JSON.parse(readFileSync(join(fixtureDir, `${name}.json`), 'utf8'))

export interface PlayCall {
  method: string
  /** The endpoint with the package and edit id left out, such as `POST edits/:id:commit` or `POST upload edits/:id/bundles`. */
  key: string
  url: string
  authorization: string | null
  body: string
}

export type Answer = { status?: number; fixture?: string; body?: unknown }

export function fakePlay() {
  const calls: PlayCall[] = []
  const queued = new Map<string, Answer[]>()
  let edits = 0
  const defaults: Record<string, Answer> = {
    'POST edits': { fixture: 'edit' },
    'DELETE edits/:id': { status: 204 },
    'GET edits/:id/bundles': { fixture: 'bundles' },
    'POST upload edits/:id/bundles': { fixture: 'bundle-upload' },
    'GET edits/:id/tracks/internal': { fixture: 'track-internal' },
    'PUT edits/:id/tracks/internal': { fixture: 'track-internal' },
    'POST edits/:id:commit': { fixture: 'commit' },
  }

  const respond = (answer: Answer, editId: string): Response => {
    if (answer.status === 204) return new Response(null, { status: 204 })
    let body = answer.body ?? (answer.fixture === undefined ? {} : fixture(answer.fixture))
    if (answer.fixture === 'edit' || answer.fixture === 'commit') body = { ...(body as object), id: editId }
    return Response.json(body, { status: answer.status ?? 200 })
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
      const text =
        typeof body === 'string'
          ? body
          : body instanceof Uint8Array
            ? `<${body.byteLength} bytes>`
            : body instanceof URLSearchParams
              ? body.toString()
              : ''
      const headers = new Headers(init?.headers)
      if (url === 'https://oauth2.googleapis.com/token')
        return Response.json({ access_token: ACCESS_TOKEN, token_type: 'Bearer', expires_in: 3600 })
      const match =
        /^https:\/\/androidpublisher\.googleapis\.com\/(upload\/)?androidpublisher\/v3\/applications\/([^/]+)\/(.*)$/.exec(
          url.split('?')[0] as string,
        )
      if (match === null) throw new Error(`the fake Play was asked for ${url}`)
      const path = (match[3] as string).replace(/^edits\/[^/:]+/, 'edits/:id')
      const key = `${method} ${match[1] === undefined ? '' : 'upload '}${path}`
      calls.push({ method, key, url, authorization: headers.get('authorization'), body: text })
      const line = queued.get(key)
      const answer = line === undefined ? defaults[key] : line.length > 1 ? line.shift() : line[0]
      if (answer === undefined) throw new Error(`the fake Play has no answer for ${key}`)
      if (key === 'POST edits') edits += 1
      return respond(answer, `edit-${edits}`)
    }) as typeof fetch,
  }
}
