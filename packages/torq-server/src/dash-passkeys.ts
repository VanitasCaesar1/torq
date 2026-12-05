// A member's own passkeys under /v1/dash/passkeys (dashboard.md, "Sign-in"). Adding and removing one needs a passkey
// check in the last 5 minutes, read from the session's row and never from the cache cookie.
import { verifyRegistrationResponse } from '@simplewebauthn/server'
import type { RegistrationResponseJSON } from '@simplewebauthn/server'
import type { AddPasskeyResponse, DashPasskey, PasskeysResponse } from 'torq-protocol'
import { credentialOf, readBody, registrationOptions, relyingParty, storeChallenge, takeChallenge } from './ceremony'
import { isDevRequest, requestNow } from './clock'
import { clearCookie, cookieNames, withCookies } from './cookies'
import type { DashContext } from './dash'
import { fromBase64Url, toArrayBuffer } from './encoding'
import { HttpError, json } from './http'
import { actorOf } from './permissions'
import { REAUTH_WINDOW_MS, type Session } from './session'

/** A member can have up to 10 passkeys. */
export const MAX_PASSKEYS = 10
const TOO_MANY = `a member can have up to ${MAX_PASSKEYS} passkeys`

/** The session of a request that came with a cookie. Every route here is session only. */
function ownSession({ principal, session }: DashContext): Session {
  if (principal.kind !== 'session' || !session) throw new HttpError('forbidden', 'sign in with a browser first')
  return session
}

/** 403 `reauth_required` unless this session's last passkey check was within 5 minutes. */
async function requireRecentPasskeyCheck({ env, request }: DashContext, session: Session): Promise<void> {
  const row = await env.DB.prepare('SELECT reauth_at FROM sessions WHERE id_hash = ? AND user_id = ?')
    .bind(session.hash, session.userId)
    .first<{ reauth_at: string | null }>()
  const checked = row?.reauth_at ? Date.parse(row.reauth_at) : Number.NaN
  if (!(checked >= requestNow(env, request).getTime() - REAUTH_WINDOW_MS)) {
    throw new HttpError('reauth_required', 'confirm with your passkey first')
  }
}

/** `GET /v1/dash/passkeys`: the caller's own, oldest first. */
export async function listPasskeys(context: DashContext): Promise<Response> {
  const session = ownSession(context)
  const { results } = await context.env.DB.prepare(
    'SELECT id, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at, rowid',
  )
    .bind(session.userId)
    .all<{ id: string; created_at: string; last_used_at: string | null }>()
  const passkeys: DashPasskey[] = results.map((row) => ({
    id: row.id,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  }))
  const body: PasskeysResponse = { passkeys }
  return json(body)
}

/** `POST /v1/dash/passkeys/options`: registration options for another passkey of the signed-in member. */
export async function addPasskeyOptions(context: DashContext): Promise<Response> {
  const { env, request } = context
  const session = ownSession(context)
  await requireRecentPasskeyCheck(context, session)
  const { results: existing } = await env.DB.prepare('SELECT id, transports FROM passkeys WHERE user_id = ?')
    .bind(session.userId)
    .all<{ id: string; transports: string | null }>()
  if (existing.length >= MAX_PASSKEYS) throw new HttpError('conflict', TOO_MANY)
  // The member id is the user handle, so the new passkey belongs to the same account as the old ones.
  const handle = fromBase64Url(session.userId) ?? new Uint8Array(new TextEncoder().encode(session.userId))
  const options = await registrationOptions(env, request, handle, existing)
  const cookie = await storeChallenge(env, request, {
    kind: 'registration',
    value: options.challenge,
    // Tied to this session, so no other session and no claim or invite can use it.
    tokenHash: `passkey:${session.hash}`,
    userId: session.userId,
  })
  return withCookies(json(options), [cookie])
}

/** `POST /v1/dash/passkeys/finish`: `{ credential }`. Verifies it, then stores the passkey and its audit row together. */
export async function addPasskeyFinish(context: DashContext): Promise<Response> {
  const { env, request, principal } = context
  const session = ownSession(context)
  const credential = credentialOf(await readBody(request))
  await requireRecentPasskeyCheck(context, session)
  const challenge = await takeChallenge(env, request, 'registration')
  if (!challenge || challenge.token_hash !== `passkey:${session.hash}` || challenge.user_id !== session.userId) {
    throw new HttpError('invalid_request', 'the passkey request expired; start again')
  }
  const { rpID, origin } = relyingParty(request)
  const verified = await verifyRegistrationResponse({
    response: credential as unknown as RegistrationResponseJSON,
    expectedChallenge: challenge.challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
  }).catch(() => null)
  if (!verified?.verified) throw new HttpError('invalid_request', 'the passkey could not be verified')

  const passkey = verified.registrationInfo.credential
  const at = requestNow(env, request).toISOString()
  let stored: number | undefined
  try {
    const results = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO passkeys (id, user_id, public_key, sign_count, transports, created_at)
         SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM passkeys WHERE user_id = ?) < ${MAX_PASSKEYS}
           AND EXISTS (SELECT 1 FROM members WHERE user_id = ?)`,
      ).bind(
        passkey.id,
        session.userId,
        toArrayBuffer(passkey.publicKey),
        passkey.counter,
        (passkey.transports ?? []).join(','),
        at,
        session.userId,
        session.userId,
      ),
      env.DB.prepare(
        `INSERT INTO audit (at, actor, action, target, detail)
         SELECT ?, ?, 'passkey.added', id, NULL FROM passkeys WHERE id = ? AND user_id = ?`,
      ).bind(at, actorOf(principal), passkey.id, session.userId),
    ])
    stored = results[0]?.meta.changes
  } catch {
    // The batch rolled back: this passkey is already registered here.
    throw new HttpError('conflict', 'this passkey is already registered')
  }
  if (stored !== 1) throw new HttpError('conflict', TOO_MANY)
  const dev = isDevRequest(env, request)
  const body: AddPasskeyResponse = { passkey: { id: passkey.id, createdAt: at, lastUsedAt: null } }
  return withCookies(json(body), [clearCookie(cookieNames(dev).challenge, dev)])
}

/**
 * `DELETE /v1/dash/passkeys/:id`: one of the caller's own (`WHERE id = ? AND user_id = ?`, so another member's id is
 * 404 and nothing is removed). The member's last passkey can't be removed: the count is in the same statement, so two
 * removals racing can't take the last two.
 */
export async function removePasskey(context: DashContext, match: RegExpExecArray): Promise<Response> {
  const { env, request, principal } = context
  const session = ownSession(context)
  await requireRecentPasskeyCheck(context, session)
  const id = decodeURIComponent(match[1] ?? '')
  const at = requestNow(env, request).toISOString()
  const where = 'id = ? AND user_id = ? AND (SELECT COUNT(*) FROM passkeys WHERE user_id = ?) > 1'
  const binds = [id, session.userId, session.userId]
  const [, removed] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO audit (at, actor, action, target, detail) SELECT ?, ?, 'passkey.removed', id, NULL FROM passkeys WHERE ${where}`,
    ).bind(at, actorOf(principal), ...binds),
    env.DB.prepare(`DELETE FROM passkeys WHERE ${where}`).bind(...binds),
  ])
  if (removed?.meta.changes !== 1) {
    const own = await env.DB.prepare('SELECT 1 AS found FROM passkeys WHERE id = ? AND user_id = ?')
      .bind(id, session.userId)
      .first()
    if (!own) throw new HttpError('not_found', 'no such passkey')
    throw new HttpError('conflict', 'you can’t remove your only passkey')
  }
  return json({ ok: true })
}
