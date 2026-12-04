// The console's team routes (dashboard.md, "Console API"): invites, and later members. They need an owner's browser
// session, and every change writes its audit row in the same batch.
import type { CreateInviteResponse, DashInvite, InvitesResponse, Role } from 'torq-protocol'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { randomToken, sha256Url } from './encoding'
import { HttpError, json, readJson } from './http'
import { actorOf } from './permissions'

export const ROLES: readonly Role[] = ['viewer', 'releaser', 'owner']
/** An invite is good for 7 days ("Works once. Expires in 7 days."). */
export const INVITE_DAYS = 7

/** The body of a request that changes something: a JSON object, sent as JSON. */
export async function readObject(request: Request): Promise<Record<string, unknown>> {
  const body = await readJson(request, { requireJsonType: true })
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HttpError('invalid_request', 'body must be an object')
  }
  return body as Record<string, unknown>
}

export function roleOf(value: unknown): Role {
  if (typeof value !== 'string' || !ROLES.includes(value as Role)) {
    throw new HttpError('invalid_request', 'role must be viewer, releaser or owner')
  }
  return value as Role
}

/** `POST /v1/dash/invites`: `{ role }`. Returns the link once; only its SHA-256 is stored. */
export async function createInvite({ env, request, url, principal }: DashContext): Promise<Response> {
  if (principal.kind !== 'session') throw new HttpError('forbidden', 'only a signed-in owner can invite')
  const role = roleOf((await readObject(request)).role)
  const now = requestNow(env, request)
  const at = now.toISOString()
  const id = randomToken(12)
  const token = randomToken(32)
  const expiresAt = new Date(now.getTime() + INVITE_DAYS * 86_400_000).toISOString()
  await env.DB.batch([
    // Invites that expired unused are of no use to anyone. Used ones stay, as the record of who joined by which.
    env.DB.prepare('DELETE FROM invites WHERE used_at IS NULL AND expires_at < ?').bind(at),
    env.DB.prepare('INSERT INTO invites (id, token_hash, role, created_by, expires_at) VALUES (?, ?, ?, ?, ?)').bind(
      id,
      await sha256Url(token),
      role,
      principal.userId,
      expiresAt,
    ),
    env.DB.prepare('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').bind(
      at,
      actorOf(principal),
      'member.invited',
      id,
      JSON.stringify({ role }),
    ),
  ])
  const body: CreateInviteResponse = { id, url: `${url.origin}/invite/${token}`, expiresAt }
  return json(body)
}

/** `GET /v1/dash/invites`: the invites that are unused and not expired, the one that expires last first. */
export async function listInvites({ env, request }: DashContext): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT i.id, i.role, i.created_by, u.name AS created_by_name, i.expires_at FROM invites i
     JOIN users u ON u.id = i.created_by WHERE i.used_at IS NULL AND i.expires_at > ?
     ORDER BY i.expires_at DESC, i.id`,
  )
    .bind(requestNow(env, request).toISOString())
    .all<{ id: string; role: Role; created_by: string; created_by_name: string; expires_at: string }>()
  const invites: DashInvite[] = results.map((row) => ({
    id: row.id,
    role: row.role,
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    expiresAt: row.expires_at,
  }))
  const body: InvitesResponse = { invites }
  return json(body)
}

/** `DELETE /v1/dash/invites/:id`: kills a pending invite, so its link gets the dead-link answer. */
export async function revokeInvite(
  { env, request, principal }: DashContext,
  match: RegExpExecArray,
): Promise<Response> {
  const id = decodeURIComponent(match[1] ?? '')
  const now = requestNow(env, request).toISOString()
  const live = 'id = ? AND used_at IS NULL AND expires_at > ?'
  const [, removed] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO audit (at, actor, action, target, detail)
       SELECT ?, ?, 'member.invite_revoked', id, json_object('role', role) FROM invites WHERE ${live}`,
    ).bind(now, actorOf(principal), id, now),
    env.DB.prepare(`DELETE FROM invites WHERE ${live}`).bind(id, now),
  ])
  if (removed?.meta.changes !== 1) throw new HttpError('not_found', 'no such invite')
  return json({ ok: true })
}
