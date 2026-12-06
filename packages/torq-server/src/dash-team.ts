// The console's team routes (dashboard.md, "Console API"): invites and members. They need an owner's browser
// session, and every change writes its audit row in the same batch.
import type {
  CreateInviteResponse,
  DashInvite,
  DashMember,
  InvitesResponse,
  MembersResponse,
  PatchMemberResponse,
  Role,
} from 'torq-protocol'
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

const MEMBER_SELECT = `SELECT u.id, u.name, m.role,
  (SELECT COUNT(*) FROM passkeys p WHERE p.user_id = u.id) AS passkeys,
  (SELECT MAX(s.refreshed_at) FROM sessions s WHERE s.user_id = u.id) AS last_seen
  FROM members m JOIN users u ON u.id = m.user_id`

interface MemberRow {
  id: string
  name: string
  role: Role
  passkeys: number
  last_seen: string | null
}

function toMember(row: MemberRow): DashMember {
  return { id: row.id, name: row.name, role: row.role, passkeys: row.passkeys, lastSeenAt: row.last_seen }
}

/** `GET /v1/dash/members`, in the order they joined. */
export async function listMembers({ env }: DashContext): Promise<Response> {
  const { results } = await env.DB.prepare(`${MEMBER_SELECT} ORDER BY m.created_at, u.id`).all<MemberRow>()
  const body: MembersResponse = { members: results.map(toMember) }
  return json(body)
}

/**
 * The last owner can't be demoted or removed. This is the one conditional that decides it, put in the `WHERE` of the
 * statement that changes the row, so two owners demoting each other at once can't leave none: the batches run one
 * after the other, and the second sees one owner.
 */
const NOT_THE_LAST_OWNER = `(role <> 'owner' OR (SELECT COUNT(*) FROM members WHERE role = 'owner') > 1)`

/**
 * `PATCH /v1/dash/members/:id`: `{ role }`. A change to the role the member already has writes nothing. The audit row
 * keeps the member's name, as `member.removed` does, so the log reads "Made Sam an owner" without a lookup.
 */
export async function changeMemberRole(
  { env, request, principal }: DashContext,
  match: RegExpExecArray,
): Promise<Response> {
  const id = decodeURIComponent(match[1] ?? '')
  const role = roleOf((await readObject(request)).role)
  const at = requestNow(env, request).toISOString()
  // Moving a member to owner can't leave the deployment without one, so only a demotion needs the guard.
  const where = `user_id = ? AND role <> ? AND (? = 'owner' OR ${NOT_THE_LAST_OWNER})`
  const binds = [id, role, role]
  const [, changed] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO audit (at, actor, action, target, detail)
       SELECT ?, ?, 'member.role', user_id, json_object('from', role, 'to', ?, 'name', (SELECT name FROM users WHERE id = members.user_id))
       FROM members WHERE ${where}`,
    ).bind(at, actorOf(principal), role, ...binds),
    env.DB.prepare(`UPDATE members SET role = ? WHERE ${where}`).bind(role, ...binds),
  ])
  const row = await env.DB.prepare(`${MEMBER_SELECT} WHERE m.user_id = ?`).bind(id).first<MemberRow>()
  if (!row) throw new HttpError('not_found', 'no such member')
  // Nothing changed: the member already has that role, or the guard refused a demotion of the last owner.
  if (changed?.meta.changes !== 1 && row.role !== role) {
    throw new HttpError('conflict', 'a deployment needs at least one owner')
  }
  const body: PatchMemberResponse = { member: toMember(row) }
  return json(body)
}

/**
 * `DELETE /v1/dash/members/:id`. The member's row goes first, under the last-owner guard; the user row follows only
 * if the member is gone, and takes the passkeys and sessions with it (`ON DELETE CASCADE`). The invites the member
 * made and no one has used go too, so a link never names a member who isn't there. The audit row keeps the name.
 */
export async function removeMember(
  { env, request, principal }: DashContext,
  match: RegExpExecArray,
): Promise<Response> {
  const id = decodeURIComponent(match[1] ?? '')
  const at = requestNow(env, request).toISOString()
  const gone = 'NOT EXISTS (SELECT 1 FROM members WHERE user_id = ?)'
  const [, removed] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO audit (at, actor, action, target, detail)
       SELECT ?, ?, 'member.removed', m.user_id, json_object('name', u.name, 'role', m.role)
       FROM members m JOIN users u ON u.id = m.user_id
       WHERE m.user_id = ? AND (m.role <> 'owner' OR (SELECT COUNT(*) FROM members WHERE role = 'owner') > 1)`,
    ).bind(at, actorOf(principal), id),
    env.DB.prepare(`DELETE FROM members WHERE user_id = ? AND ${NOT_THE_LAST_OWNER}`).bind(id),
    env.DB.prepare(`DELETE FROM invites WHERE created_by = ? AND used_at IS NULL AND ${gone}`).bind(id, id),
    env.DB.prepare(`DELETE FROM auth_challenges WHERE user_id = ? AND ${gone}`).bind(id, id),
    env.DB.prepare(`DELETE FROM users WHERE id = ? AND ${gone}`).bind(id, id),
  ])
  if (removed?.meta.changes !== 1) {
    const member = await env.DB.prepare('SELECT 1 AS found FROM members WHERE user_id = ?').bind(id).first()
    if (!member) throw new HttpError('not_found', 'no such member')
    throw new HttpError('conflict', 'a deployment needs at least one owner')
  }
  return json({ ok: true })
}
