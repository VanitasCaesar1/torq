/**
 * A stand-in for `/v1/dash/tokens`, for the Settings → Tokens tests. It answers the way the server does: a member's own
 * personal tokens, and service tokens only for an owner, a token returned once by a create, and a revoke that removes
 * the row. Every request it sees is kept in `calls`. All the values here are made up.
 */
import type { Page, Route } from '@playwright/test'
import type { CreateTokenRequest, CreateTokenResponse, DashToken } from 'torq-protocol'

/** A value shaped like a token, and worth nothing. A test looks for it everywhere it must not be. */
export const FAKE_TOKEN = 'torq_pat_FAKE0fake1FAKE2fake3FAKE4fake5FAKE6fake7FAKE8fa'
export const FAKE_SERVICE_TOKEN = 'torq_svc_FAKE0fake1FAKE2fake3FAKE4fake5FAKE6fake7FAKE8fa'

export const PERSONAL: DashToken[] = [
  {
    id: 'tok-laptop',
    kind: 'pat',
    label: 'laptop',
    role: null,
    createdBy: 'u-sam',
    createdByName: 'Sam Rivera',
    createdAt: '2026-11-12T09:00:00.000Z',
    lastUsedAt: '2026-12-05T10:00:00.000Z',
  },
  {
    id: 'tok-work-mac',
    kind: 'pat',
    label: 'work-mac',
    role: null,
    createdBy: 'u-sam',
    createdByName: 'Sam Rivera',
    createdAt: '2026-11-20T09:00:00.000Z',
    lastUsedAt: null,
  },
]

export const SERVICE: DashToken[] = [
  {
    id: 'tok-github',
    kind: 'svc',
    label: 'github-actions',
    role: 'releaser',
    createdBy: 'u-sam',
    createdByName: 'Sam Rivera',
    createdAt: '2026-11-14T09:00:00.000Z',
    lastUsedAt: '2026-12-05T10:00:00.000Z',
  },
  {
    id: 'tok-dashboard',
    kind: 'svc',
    label: 'dashboard-read',
    role: 'viewer',
    createdBy: 'u-priya',
    createdByName: 'Priya Nair',
    createdAt: '2026-11-18T09:00:00.000Z',
    lastUsedAt: '2026-11-25T09:00:00.000Z',
  },
]

export interface Call {
  method: string
  path: string
  body: unknown
}

export interface TokensMock {
  calls: Call[]
  rows: DashToken[]
  /** What the next create, revoke or list answers instead, once. */
  fail: { list?: number; create?: number; revoke?: number; revoke404?: boolean }
}

const answer = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
})

/** Routes the tokens API on `page`. `role` decides whether service tokens are listed, as the server does. */
export async function mockTokens(
  page: Page,
  options: { role?: 'owner' | 'viewer'; personal?: DashToken[]; service?: DashToken[] } = {},
): Promise<TokensMock> {
  const role = options.role ?? 'owner'
  const state: TokensMock = {
    calls: [],
    rows: [...(options.personal ?? PERSONAL), ...(role === 'owner' ? (options.service ?? SERVICE) : [])],
    fail: {},
  }
  let next = 1
  await page.route(/\/v1\/dash\/tokens(\/[^/?]+)?$/, async (route: Route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const body = request.postData() ? (JSON.parse(request.postData()!) as unknown) : null
    state.calls.push({ method: request.method(), path, body })

    if (request.method() === 'GET') {
      if (state.fail.list) {
        const status = state.fail.list
        state.fail.list = undefined
        return route.fulfill(answer({ error: 'internal', message: 'The database is busy.' }, status))
      }
      return route.fulfill(answer({ tokens: state.rows }))
    }

    if (request.method() === 'POST') {
      if (state.fail.create) {
        const status = state.fail.create
        state.fail.create = undefined
        return route.fulfill(answer({ error: 'unavailable', message: 'the database is busy' }, status))
      }
      const input = body as CreateTokenRequest
      const row: DashToken = {
        id: `tok-new-${next++}`,
        kind: input.kind,
        label: input.label,
        role: input.kind === 'svc' ? (input.role ?? null) : null,
        createdBy: 'u-sam',
        createdByName: 'Sam Rivera',
        createdAt: '2026-12-05T12:00:00.000Z',
        lastUsedAt: null,
      }
      state.rows = [row, ...state.rows]
      const created: CreateTokenResponse = {
        ...row,
        token: input.kind === 'svc' ? FAKE_SERVICE_TOKEN : FAKE_TOKEN,
      }
      return route.fulfill(answer(created))
    }

    if (request.method() === 'DELETE') {
      const id = decodeURIComponent(path.split('/').pop()!)
      if (state.fail.revoke) {
        const status = state.fail.revoke
        state.fail.revoke = undefined
        return route.fulfill(answer({ error: 'unavailable', message: 'the database is busy' }, status))
      }
      if (state.fail.revoke404) {
        state.fail.revoke404 = false
        state.rows = state.rows.filter((row) => row.id !== id)
        return route.fulfill(answer({ error: 'not_found', message: 'no such token' }, 404))
      }
      state.rows = state.rows.filter((row) => row.id !== id)
      return route.fulfill(answer({ ok: true }))
    }
    return route.fallback()
  })
  return state
}
