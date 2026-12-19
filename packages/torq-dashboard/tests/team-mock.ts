/**
 * A stand-in for the team routes, for the Settings → Members and Passkeys tests: `/v1/dash/members`, `/v1/dash/invites`,
 * `/v1/dash/passkeys`, the reauth routes and `PATCH /v1/dash/settings`. It answers the way the server does: a role
 * change that would leave no owner is a 409, a member's last passkey can't be removed, a passkey change without a
 * passkey check is a 403 `reauth_required`. Every request it sees is kept in `calls`. All the values here are made up.
 */
import type { Page, Route } from '@playwright/test'
import type { DashInvite, DashMember, DashPasskey, DashSettings } from 'torq-protocol'

export const INVITE_URL = 'http://localhost/invite/FAKE0fake1FAKE2fake3FAKE4fake5FAKE6fake7FAKE8fa'

/** The signed-in owner is the fixture's `u-sam`, so the "(you)" mark lands on this row. */
export const MEMBERS: DashMember[] = [
  { id: 'u-sam', name: 'Sam Rivera', role: 'owner', passkeys: 2, lastSeenAt: '2026-12-05T11:59:30.000Z' },
  { id: 'u-alex', name: 'Alex Chen', role: 'releaser', passkeys: 1, lastSeenAt: '2026-12-05T10:00:00.000Z' },
  { id: 'u-priya', name: 'Priya Nair', role: 'viewer', passkeys: 1, lastSeenAt: '2026-12-03T09:00:00.000Z' },
]

export const INVITES: DashInvite[] = [
  {
    id: 'inv-releaser',
    role: 'releaser',
    createdBy: 'u-sam',
    createdByName: 'Sam Rivera',
    expiresAt: '2026-12-11T12:00:00.000Z',
  },
  {
    id: 'inv-viewer',
    role: 'viewer',
    createdBy: 'u-alex',
    createdByName: 'Alex Chen',
    expiresAt: '2026-12-07T12:00:00.000Z',
  },
]

export const PASSKEYS: DashPasskey[] = [
  { id: 'pk-laptop', createdAt: '2026-11-12T09:00:00.000Z', lastUsedAt: '2026-12-05T10:00:00.000Z' },
  { id: 'pk-phone', createdAt: '2026-12-03T09:00:00.000Z', lastUsedAt: null },
]

export interface Call {
  method: string
  path: string
  body: unknown
}

export interface TeamMock {
  calls: Call[]
  members: DashMember[]
  invites: DashInvite[]
  passkeys: DashPasskey[]
  /** Whether the session has had a passkey check in the last 5 minutes. `reauth/finish` sets it. */
  checked: boolean
  /** What the next request of that kind answers instead, once: a status. */
  fail: Partial<
    Record<
      'members' | 'invites' | 'passkeys' | 'role' | 'remove' | 'invite' | 'revoke' | 'rename' | 'addPasskey',
      number
    >
  >
  /** The names the settings PATCH was sent. */
  names: string[]
  /** Answers the invite create once with this link. */
  inviteUrl: string
}

const answer = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
})

const refuse = (message: string, error = 'unavailable', status = 503) => answer({ error, message }, status)

export async function mockTeam(
  page: Page,
  options: { members?: DashMember[]; invites?: DashInvite[]; passkeys?: DashPasskey[]; checked?: boolean } = {},
): Promise<TeamMock> {
  const state: TeamMock = {
    calls: [],
    members: [...(options.members ?? MEMBERS)],
    invites: [...(options.invites ?? INVITES)],
    passkeys: [...(options.passkeys ?? PASSKEYS)],
    checked: options.checked ?? false,
    fail: {},
    names: [],
    inviteUrl: INVITE_URL,
  }
  let next = 1
  const failure = (kind: keyof TeamMock['fail']) => {
    const status = state.fail[kind]
    state.fail[kind] = undefined
    return status ? refuse('the database is busy', 'unavailable', status) : null
  }
  const body = (route: Route) => {
    const text = route.request().postData()
    return text ? (JSON.parse(text) as unknown) : null
  }
  const note = (route: Route) => {
    const request = route.request()
    state.calls.push({ method: request.method(), path: new URL(request.url()).pathname, body: body(route) })
  }

  await page.route(/\/v1\/dash\/members(\/[^/?]+)?$/, async (route) => {
    note(route)
    const request = route.request()
    const id = decodeURIComponent(new URL(request.url()).pathname.split('/').pop()!)
    if (request.method() === 'GET') {
      return route.fulfill(failure('members') ?? answer({ members: state.members }))
    }
    const owners = state.members.filter((m) => m.role === 'owner').length
    const member = state.members.find((m) => m.id === id)
    if (!member) return route.fulfill(answer({ error: 'not_found', message: 'no such member' }, 404))
    const lastOwner = member.role === 'owner' && owners === 1
    if (request.method() === 'PATCH') {
      const refused = failure('role')
      if (refused) return route.fulfill(refused)
      const { role } = body(route) as { role: DashMember['role'] }
      if (lastOwner && role !== 'owner') {
        return route.fulfill(answer({ error: 'conflict', message: 'a deployment needs at least one owner' }, 409))
      }
      member.role = role
      return route.fulfill(answer({ member }))
    }
    if (request.method() === 'DELETE') {
      const refused = failure('remove')
      if (refused) return route.fulfill(refused)
      if (lastOwner) {
        return route.fulfill(answer({ error: 'conflict', message: 'a deployment needs at least one owner' }, 409))
      }
      state.members = state.members.filter((m) => m.id !== id)
      state.invites = state.invites.filter((i) => i.createdBy !== id)
      return route.fulfill(answer({ ok: true }))
    }
    return route.fallback()
  })

  await page.route(/\/v1\/dash\/invites(\/[^/?]+)?$/, async (route) => {
    note(route)
    const request = route.request()
    const id = decodeURIComponent(new URL(request.url()).pathname.split('/').pop()!)
    if (request.method() === 'GET') {
      return route.fulfill(failure('invites') ?? answer({ invites: state.invites }))
    }
    if (request.method() === 'POST') {
      const refused = failure('invite')
      if (refused) return route.fulfill(refused)
      const { role } = body(route) as { role: DashInvite['role'] }
      const created: DashInvite = {
        id: `inv-new-${next++}`,
        role,
        createdBy: 'u-sam',
        createdByName: 'Sam Rivera',
        // The server's real expiry: 7 days after now.
        expiresAt: '2026-12-12T12:00:00.000Z',
      }
      state.invites = [created, ...state.invites]
      return route.fulfill(answer({ id: created.id, url: state.inviteUrl, expiresAt: created.expiresAt }))
    }
    if (request.method() === 'DELETE') {
      const refused = failure('revoke')
      if (refused) return route.fulfill(refused)
      if (!state.invites.some((i) => i.id === id)) {
        return route.fulfill(answer({ error: 'not_found', message: 'no such invite' }, 404))
      }
      state.invites = state.invites.filter((i) => i.id !== id)
      return route.fulfill(answer({ ok: true }))
    }
    return route.fallback()
  })

  await page.route(/\/v1\/dash\/passkeys(\/[^/?]+)?$/, async (route) => {
    note(route)
    const request = route.request()
    const path = new URL(request.url()).pathname
    const id = decodeURIComponent(path.split('/').pop()!)
    if (request.method() === 'GET') {
      return route.fulfill(failure('passkeys') ?? answer({ passkeys: state.passkeys }))
    }
    if (!state.checked) {
      return route.fulfill(answer({ error: 'reauth_required', message: 'confirm with your passkey first' }, 403))
    }
    if (request.method() === 'POST' && path.endsWith('/options')) {
      return route.fulfill(
        answer({
          challenge: 'ZmFrZS1jaGFsbGVuZ2U',
          rp: { name: 'Torq', id: 'localhost' },
          user: { id: 'dS1zYW0', name: 'Sam Rivera', displayName: 'Sam Rivera' },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
          timeout: 60000,
          attestation: 'none',
          excludeCredentials: [],
          authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        }),
      )
    }
    if (request.method() === 'POST' && path.endsWith('/finish')) {
      const refused = failure('addPasskey')
      if (refused) return route.fulfill(refused)
      const passkey: DashPasskey = { id: `pk-new-${next++}`, createdAt: '2026-12-05T12:00:00.000Z', lastUsedAt: null }
      state.passkeys = [...state.passkeys, passkey]
      return route.fulfill(answer({ passkey }))
    }
    if (request.method() === 'DELETE') {
      const refused = failure('remove')
      if (refused) return route.fulfill(refused)
      if (!state.passkeys.some((p) => p.id === id)) {
        return route.fulfill(answer({ error: 'not_found', message: 'no such passkey' }, 404))
      }
      if (state.passkeys.length === 1) {
        return route.fulfill(answer({ error: 'conflict', message: 'you can’t remove your only passkey' }, 409))
      }
      state.passkeys = state.passkeys.filter((p) => p.id !== id)
      return route.fulfill(answer({ ok: true }))
    }
    return route.fallback()
  })

  await page.route(/\/v1\/auth\/reauth\/(options|finish)$/, async (route) => {
    note(route)
    if (route.request().url().endsWith('/options')) {
      return route.fulfill(
        answer({
          challenge: 'ZmFrZS1yZWF1dGg',
          rpId: 'localhost',
          timeout: 60000,
          userVerification: 'required',
          // Credential ids are base64url, as the browser decodes them.
          allowCredentials: state.passkeys.map(() => ({ id: 'ZmFrZS1jcmVkZW50aWFs', type: 'public-key' })),
        }),
      )
    }
    state.checked = true
    return route.fulfill(answer({ ok: true }))
  })

  await page.route(/\/v1\/dash\/settings$/, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    note(route)
    const refused = failure('rename')
    if (refused) return route.fulfill(refused)
    const { name } = body(route) as { name: string }
    state.names.push(name)
    const settings: DashSettings = {
      name,
      retentionDays: 180,
      emailFrom: null,
      feedbackDailyReports: 500,
      feedbackDailyBytes: 209_715_200,
      errorDaily: 2000,
      launchNewBinaries: 1000,
      launchNewEmbeddedRows: 5000,
    }
    return route.fulfill(answer(settings))
  })

  return state
}

/**
 * Stands in for the browser's passkey prompt, which WebKit can't answer on its own: `create` and `get` resolve with a
 * made-up credential, or reject as the browser does when the member closes the prompt (`cancel`). Nothing is checked
 * here: the server's own tests check the signatures. What these tests read is the screen and the requests it sends.
 */
export async function stubPasskeyPrompt(page: Page, mode: { cancel?: 'create' | 'get' | 'both' } = {}): Promise<void> {
  await page.addInitScript((cancel) => {
    const bytes = (text: string) => new TextEncoder().encode(text).buffer
    const fake = (kind: 'create' | 'get') => {
      const response =
        kind === 'create'
          ? {
              clientDataJSON: bytes('{"type":"webauthn.create"}'),
              attestationObject: bytes('fake-attestation'),
              getTransports: () => ['internal'],
              getPublicKeyAlgorithm: () => -7,
              getPublicKey: () => bytes('fake-key'),
              getAuthenticatorData: () => bytes('fake-data'),
            }
          : {
              clientDataJSON: bytes('{"type":"webauthn.get"}'),
              authenticatorData: bytes('fake-data'),
              signature: bytes('fake-signature'),
              userHandle: bytes('fake-user'),
            }
      return {
        id: 'ZmFrZS1jcmVkZW50aWFs',
        rawId: bytes('fake-credential'),
        type: 'public-key',
        authenticatorAttachment: 'platform',
        response,
        getClientExtensionResults: () => ({}),
      }
    }
    const answer = (kind: 'create' | 'get') =>
      cancel === 'both' || cancel === kind
        ? Promise.reject(new DOMException('The operation was cancelled.', 'NotAllowedError'))
        : Promise.resolve(fake(kind))
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { create: () => answer('create'), get: () => answer('get') },
    })
  }, mode.cancel ?? null)
}
