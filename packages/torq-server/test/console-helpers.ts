import { env } from 'cloudflare:workers'
import worker from '../src/console'
import type { ConsoleEnv } from '../src/env'
import { randomToken, sha256Url } from '../src/encoding'
import { SoftwareAuthenticator } from './webauthn'

export const ORIGIN = 'https://console.test'
export const ADMIN_TOKEN = 'test-token'
export const adminHeaders = { authorization: `Bearer ${ADMIN_TOKEN}` }

let counter = 0
/** An address no other request in this file used, so the per-IP rate limit never links two tests. */
export function freshIp(): string {
  counter += 1
  return `203.0.${Math.floor(counter / 250) % 250}.${(counter % 250) + 1}`
}

/** Sends a request to the console Worker with the console project's bindings (or `overrides` of them). */
export function consoleCall(
  path: string,
  init: RequestInit = {},
  overrides: Partial<ConsoleEnv> = {},
  base = ORIGIN,
): Promise<Response> {
  const headers = new Headers(init.headers)
  if (!headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', freshIp())
  return worker.fetch(new Request(`${base}${path}`, { ...init, headers }), { ...env, ...overrides } as ConsoleEnv)
}

export interface BrowserInit {
  method?: string
  body?: unknown
  headers?: Record<string, string>
  /** Cookie header value, as `name=value; name=value`. */
  cookie?: string
  base?: string
}

/** A request the way the console's own page makes it: JSON, `X-Torq: 1` and the console's origin. */
export function browserCall(path: string, init: BrowserInit = {}, overrides: Partial<ConsoleEnv> = {}) {
  const base = init.base ?? ORIGIN
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-torq': '1',
    origin: base,
    ...(init.cookie ? { cookie: init.cookie } : {}),
    ...init.headers,
  }
  const method = init.method ?? 'POST'
  return consoleCall(
    path,
    {
      method,
      headers,
      body: init.body === undefined ? (method === 'GET' ? undefined : '{}') : JSON.stringify(init.body),
    },
    overrides,
    base,
  )
}

export interface SeededMember {
  userId: string
  name: string
  role: 'viewer' | 'releaser' | 'owner'
  /** The raw session cookie value. */
  token: string
  /** `Cookie` header value for the session. */
  cookie: string
}

/** Inserts a member and a session row directly, the way a finished sign-in leaves them. */
export async function seedMember(
  role: SeededMember['role'] = 'viewer',
  options: { name?: string; reauthAt?: string | null; now?: Date; withPasskey?: boolean } = {},
): Promise<SeededMember> {
  const userId = randomToken(16)
  const name = options.name ?? `Member ${userId.slice(0, 4)}`
  const token = randomToken(32)
  const now = options.now ?? new Date()
  const at = now.toISOString()
  const statements = [
    env.DB.prepare('INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)').bind(userId, name, at),
    env.DB.prepare('INSERT INTO members (user_id, role, created_at) VALUES (?, ?, ?)').bind(userId, role, at),
    env.DB.prepare(
      'INSERT INTO sessions (id_hash, user_id, expires_at, refreshed_at, reauth_at) VALUES (?, ?, ?, ?, ?)',
    ).bind(
      await sha256Url(token),
      userId,
      new Date(now.getTime() + 30 * 86_400_000).toISOString(),
      at,
      options.reauthAt === undefined ? at : options.reauthAt,
    ),
  ]
  if (options.withPasskey) {
    statements.push(
      env.DB.prepare(
        'INSERT INTO passkeys (id, user_id, public_key, sign_count, created_at) VALUES (?, ?, ?, 0, ?)',
      ).bind(randomToken(16), userId, new Uint8Array([1, 2, 3]).buffer, at),
    )
  }
  await env.DB.batch(statements)
  return { userId, name, role, token, cookie: `__Host-torq_session=${token}` }
}

/** Removes every member, session, claim and passkey, so a test that counts owners starts clean. */
export async function clearAccounts(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions'),
    env.DB.prepare('DELETE FROM passkeys'),
    env.DB.prepare('DELETE FROM members'),
    env.DB.prepare('DELETE FROM users'),
    env.DB.prepare('DELETE FROM claims'),
    env.DB.prepare('DELETE FROM auth_challenges'),
  ])
}

/** A browser's cookie jar and the console's own page: it keeps cookies between calls, as a browser would. */
export class Client {
  jar = new Map<string, string>()
  readonly ip = freshIp()

  constructor(
    readonly base = ORIGIN,
    readonly overrides: Partial<ConsoleEnv> = {},
  ) {}

  get rpId(): string {
    return new URL(this.base).hostname
  }

  get cookie(): string {
    return [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ')
  }

  /** The session cookie's value, under either name. */
  get sessionToken(): string | undefined {
    return this.jar.get('__Host-torq_session') ?? this.jar.get('torq_session')
  }

  async call(
    path: string,
    init: BrowserInit & { raw?: string } = {},
  ): Promise<{ status: number; body: any; response: Response }> {
    const response = await browserCall(
      path,
      {
        ...init,
        base: this.base,
        cookie: this.cookie || undefined,
        headers: { 'cf-connecting-ip': this.ip, ...init.headers },
      },
      this.overrides,
    )
    for (const header of response.headers.getSetCookie()) {
      const [pair = ''] = header.split(';')
      const at = pair.indexOf('=')
      const name = pair.slice(0, at)
      const value = pair.slice(at + 1)
      if (/Max-Age=0/i.test(header) || value === '') this.jar.delete(name)
      else this.jar.set(name, value)
    }
    const text = await response.clone().text()
    let body: any = text
    try {
      body = JSON.parse(text)
    } catch {
      // Not JSON.
    }
    return { status: response.status, body, response }
  }
}

export interface SignedUp {
  client: Client
  auth: SoftwareAuthenticator
  userId: string
  name: string
}

/**
 * A member who joined the way a person does: a seeded owner makes an invite, and a browser (a `Client` with its own
 * software passkey) walks the invite ceremony. The client then holds a session with a fresh passkey check, and
 * `reauth_at` is as old as `now`.
 */
export async function signUp(role: SeededMember['role'] = 'viewer', name = 'Sam'): Promise<SignedUp> {
  const inviter = await seedMember('owner', { name: 'Inviter' })
  const made = await browserCall('/v1/dash/invites', { body: { role }, cookie: inviter.cookie })
  const token = ((await made.json()) as { url: string }).url.slice(`${ORIGIN}/invite/`.length)
  const client = new Client()
  const auth = new SoftwareAuthenticator(client.base, client.rpId)
  const options = await client.call('/v1/auth/invite/options', { body: { token } })
  const credential = await auth.register(options.body)
  const finish = await client.call('/v1/auth/invite/finish', { body: { token, name, credential } })
  if (finish.status !== 200) throw new Error(`invite failed: ${finish.status} ${JSON.stringify(finish.body)}`)
  const me = await client.call('/v1/dash/me', { method: 'GET' })
  return { client, auth, userId: me.body.member.id, name }
}

/** Answers the member's passkey check, which sets the session's `reauth_at` to now. */
export async function recheck(who: Pick<SignedUp, 'client' | 'auth'>): Promise<number> {
  const options = await who.client.call('/v1/auth/reauth/options', { body: {} })
  const credential = await who.auth.authenticate(options.body)
  return (await who.client.call('/v1/auth/reauth/finish', { body: { credential } })).status
}
