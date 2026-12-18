// The public keys that verify a team's user tokens (notifications.md, section 2, item 4). The team's backend holds the
// private half; Torq stores only the public half as base64 SPKI. At most two keys per app are live, so a key can be
// rotated with an overlap: add the new one, switch the backend, retire the old one.
import type { Database } from 'bun:sqlite'
import type { NotifyAddKeyResponse, NotifyKeysResponse } from 'torq-protocol'
import { keyIdOf, pemToDer } from 'torq-protocol'
import { NotifyHttpError } from './errors'

export const MAX_LIVE_KEYS = 2

const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' } as const

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/** Reads a public key PEM and proves it is a P-256 key. The error never repeats the text it was given. */
async function parsePublicKey(pem: unknown): Promise<{ spki: Uint8Array<ArrayBuffer>; base64: string }> {
  if (typeof pem !== 'string' || pem.length > 2000) {
    throw new NotifyHttpError('invalid_request', 'publicKeyPem must be a PEM public key')
  }
  let spki: Uint8Array<ArrayBuffer>
  try {
    spki = pemToDer(pem, 'PUBLIC KEY')
    await crypto.subtle.importKey('spki', spki, ECDSA, false, ['verify'])
  } catch {
    throw new NotifyHttpError(
      'invalid_request',
      'publicKeyPem must be a P-256 public key in PEM form (BEGIN PUBLIC KEY)',
    )
  }
  return { spki, base64: toBase64(spki) }
}

/** `POST …/keys`. Adding a key that is already live answers with its kid and changes nothing. */
export async function addKey(
  db: Database,
  appId: string,
  publicKeyPem: unknown,
  actor: string,
  now: Date,
): Promise<NotifyAddKeyResponse> {
  const { spki, base64 } = await parsePublicKey(publicKeyPem)
  const kid = await keyIdOf(spki)
  const at = now.toISOString()
  return db.transaction(() => {
    const existing = db
      .query('SELECT retired_at FROM notify_user_keys WHERE app_id = ? AND kid = ?')
      .get(appId, kid) as {
      retired_at: string | null
    } | null
    if (existing) {
      if (existing.retired_at !== null) {
        throw new NotifyHttpError('conflict', 'this key was retired; make a new key pair instead of adding it again')
      }
      return { kid }
    }
    const live = db
      .query('SELECT COUNT(*) AS n FROM notify_user_keys WHERE app_id = ? AND retired_at IS NULL')
      .get(appId) as {
      n: number
    }
    if (live.n >= MAX_LIVE_KEYS) {
      throw new NotifyHttpError('too_many_keys', `an app can have ${MAX_LIVE_KEYS} live user keys; retire one first`)
    }
    db.query('INSERT INTO notify_user_keys (app_id, kid, public_key, created_at) VALUES (?, ?, ?, ?)').run(
      appId,
      kid,
      base64,
      at,
    )
    db.query('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(
      at,
      actor,
      'notify.key.added',
      `${appId}:${kid}`,
      null,
    )
    return { kid }
  })()
}

/** `GET …/keys`: the kid and dates. The key itself is public, but nothing needs it back. */
export function listKeys(db: Database, appId: string): NotifyKeysResponse {
  const rows = db
    .query('SELECT kid, created_at, retired_at FROM notify_user_keys WHERE app_id = ? ORDER BY created_at, kid')
    .all(appId) as { kid: string; created_at: string; retired_at: string | null }[]
  return { items: rows.map((row) => ({ kid: row.kid, createdAt: row.created_at, retiredAt: row.retired_at })) }
}

/** `POST …/keys/:kid/retire`. Tokens signed with the key are refused from now on. Retiring twice is not an error. */
export function retireKey(db: Database, appId: string, kid: string, actor: string, now: Date): void {
  const at = now.toISOString()
  db.transaction(() => {
    const row = db.query('SELECT retired_at FROM notify_user_keys WHERE app_id = ? AND kid = ?').get(appId, kid) as {
      retired_at: string | null
    } | null
    if (!row) throw new NotifyHttpError('not_found', 'no such user key')
    if (row.retired_at !== null) return
    db.query('UPDATE notify_user_keys SET retired_at = ? WHERE app_id = ? AND kid = ?').run(at, appId, kid)
    db.query('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(
      at,
      actor,
      'notify.key.retired',
      `${appId}:${kid}`,
      null,
    )
  })()
}
