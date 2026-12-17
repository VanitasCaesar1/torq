// Sessions: the cookie, its database row, and the signed cache cookie that saves a read on most GET requests.
import type { Role } from 'torq-protocol'
import { requestNow, isDevRequest } from './clock'
import { cookieNames, readCookies, setCookie } from './cookies'
import { fromBase64Url, hmacSign, hmacVerify, randomToken, sha256Url, toBase64Url } from './encoding'
import type { ConsoleEnv } from './env'
import type { Principal } from './permissions'
import { authenticateBearer } from './tokens'

export const SESSION_SECONDS = 30 * 24 * 60 * 60
const DAY_MS = 24 * 60 * 60 * 1000
export const CACHE_SECONDS = 5 * 60
/** A passkey change needs a passkey check this recent. */
export const REAUTH_WINDOW_MS = 5 * 60 * 1000

const encoder = new TextEncoder()
const decoder = new TextDecoder()

interface CachePayload {
  /** The session's hash, so the cache only vouches for the session cookie it was made for. */
  h: string
  /** The member id. */
  m: string
  /** The role. */
  r: Role
  /** When it stops being valid, in milliseconds. */
  e: number
}

/** `<payload>.<HMAC-SHA256 under TORQ_AUTH_SECRET>`: the session hash, member id, role and an expiry 5 minutes ahead. */
async function makeCache(secret: string, payload: CachePayload): Promise<string> {
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)))
  return `${body}.${await hmacSign(secret, body)}`
}

async function readCache(secret: string, value: string | undefined, now: Date): Promise<CachePayload | null> {
  const [body, signature] = (value ?? '').split('.')
  if (!body || !signature || !(await hmacVerify(secret, body, signature))) return null
  const bytes = fromBase64Url(body)
  if (!bytes) return null
  try {
    const payload = JSON.parse(decoder.decode(bytes)) as CachePayload
    return payload.e > now.getTime() ? payload : null
  } catch {
    return null
  }
}

export interface Session {
  /** The SHA-256 of the cookie's value: the key of the `sessions` row. */
  hash: string
  userId: string
  role: Role
}

export interface Authenticated {
  principal: Principal
  /** `Set-Cookie` values to add to the response: the refreshed cache cookie. */
  cookies: string[]
  /** The browser session behind a cookie request; absent for a bearer request. */
  session?: Session
}

/**
 * Finds the signed-in member for a cookie request.
 *
 * A GET with a valid cache cookie, made for this very session cookie, needs no database read. Everything else reads
 * the `sessions` row joined to `members`, so a writer always sees the member's current role and a removed member (no
 * `members` row) is refused at once. A removed member's GET requests can run for 5 minutes on the cache alone.
 */
export async function readSession(
  env: Pick<ConsoleEnv, 'DB' | 'TORQ_AUTH_SECRET' | 'TORQ_DEV'>,
  request: Request,
  options: { fresh: boolean },
): Promise<{ session: Session; cookies: string[] } | null> {
  const dev = isDevRequest(env, request)
  const names = cookieNames(dev)
  const jar = readCookies(request)
  const raw = jar[names.session]
  if (!raw) return null
  const hash = await sha256Url(raw)
  const now = requestNow(env, request)

  if (!options.fresh) {
    const cached = await readCache(env.TORQ_AUTH_SECRET, jar[names.cache], now)
    if (cached && cached.h === hash) return { session: { hash, userId: cached.m, role: cached.r }, cookies: [] }
  }

  const row = await env.DB.prepare(
    `SELECT s.user_id, s.refreshed_at, m.role FROM sessions s JOIN members m ON m.user_id = s.user_id
     WHERE s.id_hash = ? AND s.expires_at > ?`,
  )
    .bind(hash, now.toISOString())
    .first<{ user_id: string; refreshed_at: string; role: Role }>()
  if (!row) return null

  const cookies: string[] = []
  // The expiry slides, but at most once a day: one write, and only when the last refresh is a day old. When the write
  // changes the row, the session cookie is sent again with a fresh Max-Age, so the browser keeps it as long as the row.
  const staleBefore = new Date(now.getTime() - DAY_MS).toISOString()
  if (row.refreshed_at < staleBefore) {
    const slid = await env.DB.prepare(
      'UPDATE sessions SET expires_at = ?, refreshed_at = ? WHERE id_hash = ? AND refreshed_at < ?',
    )
      .bind(new Date(now.getTime() + SESSION_SECONDS * 1000).toISOString(), now.toISOString(), hash, staleBefore)
      .run()
    if (slid.meta.changes > 0) cookies.push(sessionCookie(env, request, raw))
  }

  if (!options.fresh) {
    const cache = await makeCache(env.TORQ_AUTH_SECRET, {
      h: hash,
      m: row.user_id,
      r: row.role,
      e: now.getTime() + CACHE_SECONDS * 1000,
    })
    cookies.push(setCookie(names.cache, cache, CACHE_SECONDS, dev))
  }
  return { session: { hash, userId: row.user_id, role: row.role }, cookies }
}

/**
 * Who is calling `/v1/dash/*`. With an `Authorization` header the request is a bearer request and cookies are never
 * read: the bearer is the admin token, or a personal or service token (`tokens.ts`). Otherwise the session cookie
 * decides, and a write (anything but GET) reads the role fresh from the database.
 */
export async function authenticate(
  env: Pick<ConsoleEnv, 'DB' | 'TORQ_AUTH_SECRET' | 'TORQ_ADMIN_TOKEN' | 'TORQ_DEV'>,
  request: Request,
): Promise<Authenticated | null> {
  if (request.headers.has('authorization')) {
    const principal = await authenticateBearer(env, request, requestNow(env, request))
    return principal ? { principal, cookies: [] } : null
  }
  const found = await readSession(env, request, { fresh: request.method !== 'GET' })
  if (!found) return null
  const { session } = found
  return {
    principal: { kind: 'session', userId: session.userId, role: session.role },
    cookies: found.cookies,
    session,
  }
}

/**
 * The statement that opens a session for a member: the cookie's value is returned, and only its SHA-256 is stored.
 * `reauth_at` starts at `now`, because every route that creates a session has just verified a passkey. The row is
 * written only while the member exists, so a removed member can't get a session.
 */
export async function sessionInsert(
  db: D1Database,
  userId: string,
  now: Date,
): Promise<{ token: string; statement: D1PreparedStatement }> {
  const token = randomToken(32)
  const at = now.toISOString()
  const statement = db
    .prepare(
      `INSERT INTO sessions (id_hash, user_id, expires_at, refreshed_at, reauth_at)
       SELECT ?1, ?2, ?3, ?4, ?4 WHERE EXISTS (SELECT 1 FROM members WHERE user_id = ?2)`,
    )
    .bind(await sha256Url(token), userId, new Date(now.getTime() + SESSION_SECONDS * 1000).toISOString(), at)
  return { token, statement }
}

/** The cookie that carries a new session. */
export function sessionCookie(env: Pick<ConsoleEnv, 'TORQ_DEV'>, request: Request, token: string): string {
  const dev = isDevRequest(env, request)
  return setCookie(cookieNames(dev).session, token, SESSION_SECONDS, dev)
}
