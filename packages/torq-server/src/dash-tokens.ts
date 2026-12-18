// Personal and service tokens under /v1/dash/tokens (dashboard.md, "Tokens and `torq login`"). Every route is session
// only, except that a token can revoke itself: a token can never make or list a token, or revoke another one. Personal
// tokens are the caller's own; service tokens need an owner. Each change writes its audit row in the same batch.
import type { CreateTokenResponse, DashToken, TokensResponse } from 'torq-protocol'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { randomToken, sha256Url } from './encoding'
import { HttpError, json } from './http'
import { actorOf, can, type Principal } from './permissions'
import { readObject } from './dash-team'
import { newToken, type TokenKind } from './tokens'

export const MAX_LABEL = 80

interface TokenRow {
  id: string
  kind: TokenKind
  label: string
  role: 'viewer' | 'releaser' | 'notifier' | null
  created_by: string
  created_by_name: string | null
  created_at: string
  last_used_at: string | null
}

// A `notifier` token is stored with the role `viewer` and a row in `notifier_tokens`, and is listed as `notifier`.
const TOKEN_SELECT = `SELECT t.id, t.kind, t.label, CASE WHEN n.token_id IS NULL THEN t.role ELSE 'notifier' END AS role,
  t.created_by, u.name AS created_by_name, t.created_at, t.last_used_at
  FROM tokens t LEFT JOIN users u ON u.id = t.created_by LEFT JOIN notifier_tokens n ON n.token_id = t.id`

function toToken(row: TokenRow): DashToken {
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    role: row.role,
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  }
}

/** The member behind a token route. The permission table already refuses everyone but a signed-in member. */
function member(principal: Principal): Extract<Principal, { kind: 'session' }> {
  if (principal.kind !== 'session') throw new HttpError('forbidden', 'sign in with a browser first')
  return principal
}

/** True for an owner: service tokens are the owner's, and are a different row of the permission table. */
const mayManageService = (principal: Principal): boolean => can('owner.settings', principal)

/** `GET /v1/dash/tokens`: the caller's personal tokens, and for an owner every service token. Revoked ones are gone. */
export async function listTokens({ env, principal }: DashContext): Promise<Response> {
  const { userId } = member(principal)
  const { results } = await env.DB.prepare(
    `${TOKEN_SELECT} WHERE t.revoked_at IS NULL AND ((t.kind = 'pat' AND t.user_id = ?) OR (t.kind = 'svc' AND ?))
     ORDER BY t.kind, t.created_at DESC, t.id`,
  )
    .bind(userId, mayManageService(principal) ? 1 : 0)
    .all<TokenRow>()
  const body: TokensResponse = { tokens: results.map(toToken) }
  return json(body)
}

function labelOf(value: unknown): string {
  const label = typeof value === 'string' ? value.trim() : ''
  if (label === '' || label.length > MAX_LABEL || /[\u0000-\u001f\u007f]/.test(label)) {
    throw new HttpError('invalid_request', `label must be 1 to ${MAX_LABEL} characters, on one line`)
  }
  return label
}

/**
 * `POST /v1/dash/tokens`: `{ kind, label, role? }`. A personal token is the caller's and has no role of its own. A
 * service token needs an owner and a role, `viewer`, `releaser` or `notifier`: never `owner`. The token is returned
 * once, and only its SHA-256 is stored. A `notifier` token needs a server that runs notifications; it is stored as a
 * `viewer` plus a row in `notifier_tokens`, both written in one batch.
 */
export async function createToken({ env, request, principal }: DashContext): Promise<Response> {
  const { userId } = member(principal)
  const body = await readObject(request)
  const kind = body.kind
  if (kind !== 'pat' && kind !== 'svc') throw new HttpError('invalid_request', 'kind must be pat or svc')
  const label = labelOf(body.label)
  let role: 'viewer' | 'releaser' | 'notifier' | null = null
  if (kind === 'pat') {
    if (body.role !== undefined) {
      throw new HttpError('invalid_request', 'a personal token acts with your role; it takes no role')
    }
  } else {
    if (!mayManageService(principal)) throw new HttpError('forbidden', 'only an owner can make a service token')
    if (body.role !== 'viewer' && body.role !== 'releaser' && body.role !== 'notifier') {
      throw new HttpError('invalid_request', 'a service token needs a role, viewer, releaser or notifier')
    }
    if (body.role === 'notifier' && !env.NOTIFY_ENABLED) {
      // Not an `ErrorCode`: the shared table is bundled into the device Worker, which has no use for this one.
      return json(
        {
          error: 'notifications_off',
          message: 'this server does not run notifications, so it makes no notifier token',
        },
        400,
      )
    }
    role = body.role
  }

  const at = requestNow(env, request).toISOString()
  const id = randomToken(12)
  const token = newToken(kind)
  const detail = JSON.stringify(role === null ? { kind, label } : { kind, label, role })
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO tokens (id, hash, kind, user_id, role, label, created_by, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE EXISTS (SELECT 1 FROM members WHERE user_id = ?7)`,
    ).bind(
      id,
      await sha256Url(token),
      kind,
      kind === 'pat' ? userId : null,
      role === 'notifier' ? 'viewer' : role,
      label,
      userId,
      at,
    ),
    // The `tokens` table's role check allows only viewer and releaser, so a notifier is a viewer that is listed here.
    ...(role === 'notifier'
      ? [env.DB.prepare('INSERT INTO notifier_tokens (token_id) SELECT id FROM tokens WHERE id = ?').bind(id)]
      : []),
    env.DB.prepare(
      `INSERT INTO audit (at, actor, action, target, detail) SELECT ?, ?, 'token.created', id, ? FROM tokens WHERE id = ?`,
    ).bind(at, actorOf(principal), detail, id),
  ])
  const row = await env.DB.prepare(`${TOKEN_SELECT} WHERE t.id = ?`).bind(id).first<TokenRow>()
  // No row means the member was removed in the moment between sign-in and this write.
  if (!row) throw new HttpError('forbidden', 'you are no longer a member')
  const created: CreateTokenResponse = { ...toToken(row), token }
  return json(created)
}

/**
 * `DELETE /v1/dash/tokens/:id`: revokes one of the caller's personal tokens, or for an owner any service token. The
 * token's row stays with `revoked_at` set, so the audit row's target still means something; it gets a 401 from then
 * on. The audit row is written from the row about to change, before the `UPDATE`, with the same `WHERE`.
 */
export async function revokeToken({ env, request, principal }: DashContext, match: RegExpExecArray): Promise<Response> {
  const { userId } = member(principal)
  const id = decodeURIComponent(match[1] ?? '')
  const at = requestNow(env, request).toISOString()
  const where = `id = ? AND revoked_at IS NULL AND ((kind = 'pat' AND user_id = ?) OR (kind = 'svc' AND ?))`
  const binds = [id, userId, mayManageService(principal) ? 1 : 0]
  const [, revoked] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO audit (at, actor, action, target, detail)
       SELECT ?, ?, 'token.revoked', id, CASE WHEN role IS NULL THEN json_object('kind', kind, 'label', label)
         ELSE json_object('kind', kind, 'label', label, 'role', role) END FROM tokens WHERE ${where}`,
    ).bind(at, actorOf(principal), ...binds),
    env.DB.prepare(`UPDATE tokens SET revoked_at = ? WHERE ${where}`).bind(at, ...binds),
  ])
  if (revoked?.meta.changes !== 1) {
    const row = await env.DB.prepare('SELECT kind FROM tokens WHERE id = ? AND revoked_at IS NULL')
      .bind(id)
      .first<{ kind: TokenKind }>()
    // A member may know a service token exists; someone else's personal token is as good as missing.
    if (row?.kind === 'svc') throw new HttpError('forbidden', 'only an owner can revoke a service token')
    throw new HttpError('not_found', 'no such token')
  }
  return json({ ok: true })
}

/**
 * `DELETE /v1/dash/tokens/self`: a personal or service token revokes itself, which is what `torq logout` does. The
 * audit row `token.revoked` names the token as its actor (`pat:<id>` or `svc:<id>`) and as its target, and is written in
 * the same batch as the `UPDATE`. It can reach no other token: the id comes from the credential, never from the request.
 * A browser session has no token of its own and is refused, and so is the admin token (the permission table).
 *
 * The token was valid when this request was authenticated, so a miss here means a racing request revoked it first: 401,
 * the same answer every later request with this token gets.
 */
export async function revokeOwnToken({ env, request, principal }: DashContext): Promise<Response> {
  if (principal.kind !== 'personal' && principal.kind !== 'service') {
    throw new HttpError('forbidden', 'only a token can revoke itself here. Revoke a token under Settings → Tokens')
  }
  const at = requestNow(env, request).toISOString()
  const [, revoked] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO audit (at, actor, action, target, detail)
       SELECT ?, ?, 'token.revoked', id, CASE WHEN role IS NULL THEN json_object('kind', kind, 'label', label)
         ELSE json_object('kind', kind, 'label', label, 'role', role) END FROM tokens WHERE id = ? AND revoked_at IS NULL`,
    ).bind(at, actorOf(principal), principal.tokenId),
    env.DB.prepare('UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(at, principal.tokenId),
  ])
  if (revoked?.meta.changes !== 1) throw new HttpError('unauthorized', 'this token is already revoked')
  return json({ ok: true })
}
