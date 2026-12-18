// Personal and service tokens (dashboard.md, "Tokens and `torq login`"): their format, and the check both Workers make
// on a bearer request. The device Worker and the console Worker both import this file.
import { bearerOf, constantTimeEqual, isAuthorized } from './auth'
import { randomToken, sha256Url } from './encoding'
import type { Env } from './env'
import type { Principal } from './permissions'

export type TokenKind = 'pat' | 'svc'

export const TOKEN_PREFIX: Record<TokenKind, string> = { pat: 'torq_pat_', svc: 'torq_svc_' }

/** `last_used_at` is written at most this often per token. */
export const LAST_USED_EVERY_MS = 60 * 60 * 1000

/** A new token: the kind's prefix and 32 random bytes in base64url. Only its SHA-256 is stored. */
export function newToken(kind: TokenKind): string {
  return `${TOKEN_PREFIX[kind]}${randomToken(32)}`
}

function kindOf(bearer: string): TokenKind | null {
  if (bearer.startsWith(TOKEN_PREFIX.pat)) return 'pat'
  if (bearer.startsWith(TOKEN_PREFIX.svc)) return 'svc'
  return null
}

interface TokenRow {
  id: string
  hash: string
  kind: TokenKind
  token_role: 'viewer' | 'releaser' | null
  /** Set when the token is listed in `notifier_tokens`: it then acts as `notifier`, whatever its role says. */
  notifier: string | null
  last_used_at: string | null
  /** The owner of a personal token's current role; null when the token has no member or the member is gone. */
  member_role: 'viewer' | 'releaser' | 'owner' | null
  user_id: string | null
}

/**
 * Finds the principal behind a personal or service token, or null.
 *
 * One query reads the token joined to `members`, so a personal token of a removed member finds no role and is refused
 * on the very next request, and a member's role change applies at once. A revoked token is refused the same way. The
 * lookup is by the SHA-256 of the given token; the stored hash is then compared to it in constant time as well.
 *
 * `last_used_at` is written at most once an hour: the row just read says whether it is stale, so a request that finds
 * it fresh does no write and there is no extra read. The `UPDATE` repeats the test, so racing requests write once.
 */
export async function authenticateToken(
  env: Pick<Env, 'DB'>,
  bearer: string,
  now: Date,
): Promise<Extract<Principal, { kind: 'personal' | 'service' }> | null> {
  const kind = kindOf(bearer)
  if (!kind) return null
  const hash = await sha256Url(bearer)
  const row = await env.DB.prepare(
    `SELECT t.id, t.hash, t.kind, t.role AS token_role, t.last_used_at, t.user_id, m.role AS member_role,
       n.token_id AS notifier
     FROM tokens t LEFT JOIN members m ON m.user_id = t.user_id LEFT JOIN notifier_tokens n ON n.token_id = t.id
     WHERE t.hash = ? AND t.revoked_at IS NULL`,
  )
    .bind(hash)
    .first<TokenRow>()
  if (!row || row.kind !== kind || !constantTimeEqual(row.hash, hash)) return null

  let principal: Extract<Principal, { kind: 'personal' | 'service' }>
  if (row.kind === 'pat') {
    // A personal token acts as its member, and with no member it acts as no one.
    if (!row.user_id || !row.member_role) return null
    principal = { kind: 'personal', tokenId: row.id, userId: row.user_id, role: row.member_role }
  } else {
    if (!row.token_role) return null
    principal = { kind: 'service', tokenId: row.id, role: row.notifier ? 'notifier' : row.token_role }
  }

  const staleBefore = new Date(now.getTime() - LAST_USED_EVERY_MS).toISOString()
  if (row.last_used_at === null || row.last_used_at < staleBefore) {
    try {
      await env.DB.prepare(
        'UPDATE tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)',
      )
        .bind(now.toISOString(), row.id, staleBefore)
        .run()
    } catch {
      // The stamp only tells people when a token was last used. It must not fail a request that is allowed.
    }
  }
  return principal
}

/**
 * Who sent a request that carries an `Authorization: Bearer` header: the admin token, or a personal or service token.
 * The admin token is checked first and needs no database, so it keeps working whatever state the tokens table is in.
 */
export async function authenticateBearer(
  env: Pick<Env, 'DB' | 'TORQ_ADMIN_TOKEN'>,
  request: Request,
  now: Date,
): Promise<Principal | null> {
  if (await isAuthorized(request, env.TORQ_ADMIN_TOKEN)) return { kind: 'admin' }
  return authenticateToken(env, bearerOf(request), now)
}
