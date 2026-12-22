// Who may ask the gate for what (docs/designs/sim-host.md, "Tokens" and "Every request"): the tokens, the checks of
// `Host` and `Origin`, and the refusal every part of the gate answers with.
import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import type { ErrorCode, OffReason } from '../protocol'

export const TOKEN_PREFIX = 'torq_sim_'

const DAY_MS = 24 * 3600_000

/** A request the gate says no to. Its message goes to the caller, so it never holds a secret. */
export class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly more: { freeAt?: string | null; reason?: OffReason | null } = {},
  ) {
    super(message)
  }
}

export const notFound = (): Refusal => new Refusal(404, 'not_found', 'There is nothing here')

export type TokenKind = 'person' | 'agent' | 'session'

export interface Token {
  id: number
  name: string
  kind: TokenKind
  createdAt: number
  expiresAt: number | null
  lastUsedAt: number | null
  revokedAt: number | null
  /** For a `session` token: its session, and the token that asked for it. */
  session: string | null
  parent: number | null
}

const COLUMNS =
  'id, name, kind, created_at AS createdAt, expires_at AS expiresAt, last_used_at AS lastUsedAt, revoked_at AS revokedAt, session, parent'

/** Only the hash is stored, and a token is found by it, so no comparison takes longer for a better guess. */
const hashOf = (token: string): Buffer => createHash('sha256').update(token).digest()

export interface NewToken {
  name: string | null
  kind: 'person' | 'agent'
  expiresDays: number | null
  now: number
  random: (bytes: number) => Uint8Array
}

/** The token itself is returned here and kept nowhere. */
export function createToken(db: Database, options: NewToken): { token: string; record: Token } {
  const { kind, now } = options
  const token = `${TOKEN_PREFIX}${Buffer.from(options.random(32)).toString('base64url')}`
  const expiresAt = options.expiresDays === null ? null : now + options.expiresDays * DAY_MS
  const record = db
    .transaction(() => {
      // Names stay unique among revoked tokens too, so a session's `startedBy` always means one token.
      const taken = (name: string): boolean => db.query('SELECT 1 FROM tokens WHERE name = ?').get(name) !== null
      let name = options.name ?? `${kind}-1`
      for (let number = 2; taken(name); number++) name = `${options.name ?? kind}-${number}`
      return db
        .query(
          `INSERT INTO tokens (name, kind, hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?) RETURNING ${COLUMNS}`,
        )
        .get(name, kind, hashOf(token), now, expiresAt) as Token
    })
    .immediate()
  return { token, record }
}

/** How many `session` tokens a session holds. The oldest makes room. */
const SESSION_TOKENS = 20

/**
 * A token for one session's agent-device routes (docs/designs/sim-host.md, "Tokens"). It remembers the token that asked
 * for it, and ends with that one or with the session.
 */
export function createSessionToken(
  db: Database,
  options: { session: string; parent: number; now: number; random: (bytes: number) => Uint8Array },
): string {
  const { session, parent, now } = options
  const token = `${TOKEN_PREFIX}${Buffer.from(options.random(32)).toString('base64url')}`
  db.transaction(() => {
    db.query(
      `DELETE FROM tokens WHERE kind = 'session' AND session = ?1 AND id NOT IN
       (SELECT id FROM tokens WHERE kind = 'session' AND session = ?1 ORDER BY id DESC LIMIT ?2)`,
    ).run(session, SESSION_TOKENS - 1)
    const name = `session-${session}-${Buffer.from(options.random(6)).toString('base64url')}`
    db.query(
      `INSERT INTO tokens (name, kind, hash, session, parent, created_at) VALUES (?, 'session', ?, ?, ?, ?)`,
    ).run(name, hashOf(token), session, parent, now)
  }).immediate()
  return token
}

/** The tokens made for people and agents, oldest first. */
export const listTokens = (db: Database): Token[] =>
  db.query(`SELECT ${COLUMNS} FROM tokens WHERE kind != 'session' ORDER BY id`).all() as Token[]

/** False when there is no such token. Revoking one twice keeps the first time. */
export const revokeToken = (db: Database, name: string, now: number): boolean =>
  db.query('UPDATE tokens SET revoked_at = coalesce(revoked_at, ?) WHERE name = ?').run(now, name).changes > 0

export const tokenById = (db: Database, id: number): Token | null =>
  db.query(`SELECT ${COLUMNS} FROM tokens WHERE id = ?`).get(id) as Token | null

export const stillGood = (token: Token | null, now: number): token is Token =>
  token !== null && token.revokedAt === null && (token.expiresAt === null || token.expiresAt > now)

/** Whether a token still works. A `session` token ends with the one that asked for it. */
function lives(db: Database, token: Token | null, now: number): token is Token {
  if (!stillGood(token, now)) return false
  return token.kind !== 'session' || stillGood(tokenById(db, token.parent as number), now)
}

export const tokenLives = (db: Database, id: number, now: number): boolean => lives(db, tokenById(db, id), now)

/** The token of an `Authorization` header, or null. A cookie is not looked at. */
export function tokenOf(db: Database, authorization: string | null, now: number): Token | null {
  const secret = /^Bearer (torq_sim_[A-Za-z0-9_-]{43})$/.exec(authorization ?? '')?.[1]
  if (secret === undefined) return null
  const found = db.query(`SELECT ${COLUMNS} FROM tokens WHERE hash = ?`).get(hashOf(secret)) as Token | null
  if (!lives(db, found, now)) return null
  // Once a minute is enough to see that a token is in use, and saves a write for every request.
  if (found.lastUsedAt === null || now - found.lastUsedAt >= 60_000)
    db.query('UPDATE tokens SET last_used_at = ? WHERE id = ?').run(now, found.id)
  return found
}

/** Who sends a request or holds a connection: a token, or a page that came in through a link. */
export type Caller = { kind: 'token'; token: Token } | { kind: 'view'; view: View }

/** One browser that entered a session's page. */
export interface View {
  id: string
  session: string
  /** A person's: it may drive. The others watch. */
  opens: boolean
  /** The token its link was made with. */
  token: number
  expiresAt: number
}

const HOST = /^(\[::1\]|[A-Za-z0-9.-]+)(:\d{1,5})?$/

/** The host and port of a URL made of this text, with a default port left out, or null. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).host
  } catch {
    return null
  }
}

/** `localhost`, `127.0.0.1` or `[::1]` with any port, or the host of the origin, so no other name reaches the gate. */
export function hostAllowed(host: string | null, origin: string | null): boolean {
  const name = HOST.exec(host ?? '')?.[1]?.toLowerCase()
  if (name === undefined) return false
  if (name === 'localhost' || name === '127.0.0.1' || name === '[::1]') return true
  if (origin === null) return false
  return hostOf(`${new URL(origin).protocol}//${host}`) === new URL(origin).host
}

/** Whether a request came to the gate's own `https` address. Else it came through localhost, without a certificate. */
export const isSecure = (host: string, origin: string | null): boolean =>
  origin !== null && origin.startsWith('https:') && hostOf(`https://${host}`) === new URL(origin).host

/**
 * An `Origin`, when there is one, is the address the request came to. A page of the same name over plain HTTP is not:
 * anybody on the way can write one, and some browsers send it the cookies.
 */
export function originAllowed(header: string | null, host: string, origin: string | null): boolean {
  if (header === null) return true
  if (isSecure(host, origin)) return header === origin
  const given = hostOf(header)
  return given !== null && header.startsWith('http://') && given === hostOf(`http://${host}`)
}
