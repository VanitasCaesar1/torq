import { env } from 'cloudflare:workers'
import type { Role } from 'torq-protocol'
import { randomToken, sha256Url } from '../src/encoding'
import { newToken, type TokenKind } from '../src/tokens'

export interface SeededToken {
  id: string
  kind: TokenKind
  /** The plaintext token, as a client would hold it. */
  token: string
  /** The member a personal token belongs to. */
  userId: string | null
  headers: { authorization: string }
}

interface SeedOptions {
  label?: string
  /** A personal token's member. A new member with this role is made when it is left out. */
  userId?: string
  lastUsedAt?: string | null
  revokedAt?: string | null
  now?: Date
}

/** A member row with no session, which is all a personal token needs. */
export async function seedBareMember(role: Role): Promise<string> {
  const userId = randomToken(16)
  const at = new Date().toISOString()
  await env.DB.batch([
    env.DB.prepare('INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)').bind(
      userId,
      `Member ${userId.slice(0, 4)}`,
      at,
    ),
    env.DB.prepare('INSERT INTO members (user_id, role, created_at) VALUES (?, ?, ?)').bind(userId, role, at),
  ])
  return userId
}

/** Inserts a token row directly, the way `POST /v1/dash/tokens` leaves it. `role` is the member's for a personal token. */
export async function seedToken(kind: TokenKind, role: Role, options: SeedOptions = {}): Promise<SeededToken> {
  if (kind === 'svc' && role === 'owner') throw new Error('a service token is never an owner')
  const userId = kind === 'pat' ? (options.userId ?? (await seedBareMember(role))) : null
  const id = randomToken(12)
  const token = newToken(kind)
  await env.DB.prepare(
    `INSERT INTO tokens (id, hash, kind, user_id, role, label, created_by, created_at, last_used_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      await sha256Url(token),
      kind,
      userId,
      kind === 'svc' ? role : null,
      options.label ?? `${kind}-${id.slice(0, 4)}`,
      userId ?? 'someone',
      (options.now ?? new Date()).toISOString(),
      options.lastUsedAt ?? null,
      options.revokedAt ?? null,
    )
    .run()
  return { id, kind, token, userId, headers: { authorization: `Bearer ${token}` } }
}

export async function lastUsed(id: string): Promise<string | null> {
  return env.DB.prepare('SELECT last_used_at FROM tokens WHERE id = ?').bind(id).first<string | null>('last_used_at')
}

export interface AuditRow {
  actor: string
  action: string
  target: string | null
  detail: Record<string, unknown> | null
}

/** The audit rows with this action whose target is one of `targets`, oldest first. */
export async function auditFor(action: string, ...targets: string[]): Promise<AuditRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT actor, action, target, detail FROM audit WHERE action = ? AND target IN (${targets.map(() => '?').join(',')}) ORDER BY id`,
  )
    .bind(action, ...targets)
    .all<Omit<AuditRow, 'detail'> & { detail: string | null }>()
  return results.map((row) => ({ ...row, detail: row.detail === null ? null : JSON.parse(row.detail) }))
}
