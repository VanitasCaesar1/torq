// The sign-in routes under /v1/auth/ (dashboard.md, "Sign-in"), on @simplewebauthn/server.
//
// Everything that changes state is one D1 batch, so a claim, its passkey, its member, its session and its audit row
// commit together or not at all. Nothing is written until the passkey has been verified: a cancelled passkey prompt
// leaves the link usable until it expires.
import { generateAuthenticationOptions, verifyRegistrationResponse } from '@simplewebauthn/server'
import type { RegistrationResponseJSON } from '@simplewebauthn/server'
import type { InviteOptionsExtra, Role } from 'torq-protocol'
import { isDevRequest, requestNow } from './clock'
import {
  CEREMONY_TIMEOUT_MS,
  credentialOf,
  findPasskey,
  memberName,
  readBody,
  registrationOptions,
  relyingParty,
  storeChallenge,
  takeChallenge,
  transportsOf,
  verifyAssertion,
} from './ceremony'
import { clearCookie, cookieNames, readCookies, withCookies } from './cookies'
import { sha256Url, toArrayBuffer, toBase64Url } from './encoding'
import type { ConsoleEnv } from './env'
import { HttpError, errorResponse, json, methodNotAllowed } from './http'
import { limitAuth } from './rate-limit'
import { requireBrowserRules } from './request-rules'
import { readSession, sessionCookie, sessionInsert } from './session'

type Handler = (request: Request, env: ConsoleEnv) => Promise<Response>

const OWNER_WITH_PASSKEY = `EXISTS (SELECT 1 FROM members m JOIN passkeys p ON p.user_id = m.user_id WHERE m.role = 'owner')`
const LINK_UNUSED = `EXISTS (SELECT 1 FROM claims WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?)`
const USER_EXISTS = `EXISTS (SELECT 1 FROM users WHERE id = ?)`
const MEMBER_EXISTS = `EXISTS (SELECT 1 FROM members WHERE user_id = ?)`

/** The claim or recovery link a token names, while it is unused and unexpired. */
async function usableLink(
  env: ConsoleEnv,
  tokenHash: string,
  now: Date,
): Promise<{ purpose: 'owner' | 'recover' } | null> {
  return env.DB.prepare('SELECT purpose FROM claims WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?')
    .bind(tokenHash, now.toISOString())
    .first<{ purpose: 'owner' | 'recover' }>()
}

async function ownerWithPasskeyExists(env: ConsoleEnv): Promise<boolean> {
  return (await env.DB.prepare(`SELECT ${OWNER_WITH_PASSKEY} AS found`).first<{ found: number }>())?.found === 1
}

const DEAD_LINK = 'this link has expired or was already used'
const OWNER_EXISTS = 'this deployment already has an owner'

/**
 * `POST /v1/auth/claim/options`: registration options for a claim or recovery link. A link that is unknown, used or
 * expired is 404, and the server can't tell which. A claim (not a recovery) is 409 once an owner with a passkey exists.
 */
async function claimOptions(request: Request, env: ConsoleEnv): Promise<Response> {
  const body = await readBody(request)
  if (typeof body.token !== 'string' || body.token === '') throw new HttpError('invalid_request', 'token is required')
  const tokenHash = await sha256Url(body.token)
  const link = await usableLink(env, tokenHash, requestNow(env, request))
  if (!link) throw new HttpError('not_found', DEAD_LINK)
  if (link.purpose === 'owner' && (await ownerWithPasskeyExists(env))) throw new HttpError('conflict', OWNER_EXISTS)

  const handle = crypto.getRandomValues(new Uint8Array(16))
  const userId = toBase64Url(handle)
  const options = await registrationOptions(env, request, handle)
  const cookie = await storeChallenge(env, request, {
    kind: 'registration',
    value: options.challenge,
    tokenHash: `claim:${tokenHash}`,
    userId,
  })
  return withCookies(json(options), [cookie])
}

/**
 * `POST /v1/auth/claim/finish`: verifies the passkey, then in one batch creates the member (an owner), stores the
 * passkey, writes the audit row, creates the session and marks the link used. A recovery link also removes every owner
 * that has no passkey. The cookie is set only when the whole batch committed.
 */
async function claimFinish(request: Request, env: ConsoleEnv): Promise<Response> {
  const body = await readBody(request)
  if (typeof body.token !== 'string' || body.token === '') throw new HttpError('invalid_request', 'token is required')
  const name = memberName(body.name)
  const credential = credentialOf(body)
  const now = requestNow(env, request)
  const at = now.toISOString()
  const tokenHash = await sha256Url(body.token)

  const link = await usableLink(env, tokenHash, now)
  if (!link) throw new HttpError('not_found', DEAD_LINK)
  if (link.purpose === 'owner' && (await ownerWithPasskeyExists(env))) throw new HttpError('conflict', OWNER_EXISTS)

  const challenge = await takeChallenge(env, request, 'registration')
  if (!challenge || challenge.token_hash !== `claim:${tokenHash}` || !challenge.user_id) {
    throw new HttpError('invalid_request', 'the passkey request expired; open the link again')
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

  const userId = challenge.user_id
  const passkey = verified.registrationInfo.credential
  const session = await sessionInsert(env.DB, userId, now)
  const recovering = link.purpose === 'recover'
  const statements: D1PreparedStatement[] = [
    // The only statement that checks the link and the owner rule. Every later one runs only if this created the user.
    env.DB.prepare(
      `INSERT INTO users (id, name, created_at) SELECT ?, ?, ? WHERE ${LINK_UNUSED}${
        recovering ? '' : ` AND NOT ${OWNER_WITH_PASSKEY}`
      }`,
    ).bind(userId, name, at, tokenHash, at),
    env.DB.prepare(
      `INSERT INTO passkeys (id, user_id, public_key, sign_count, transports, created_at)
       SELECT ?, ?, ?, ?, ?, ? WHERE ${USER_EXISTS}`,
    ).bind(
      passkey.id,
      userId,
      toArrayBuffer(passkey.publicKey),
      passkey.counter,
      (passkey.transports ?? []).join(','),
      at,
      userId,
    ),
  ]
  if (recovering) {
    // Recovery removes every owner without a passkey: their user row (and sessions) and their membership.
    statements.push(
      env.DB.prepare(
        `DELETE FROM users WHERE ${USER_EXISTS} AND id IN (
           SELECT m.user_id FROM members m WHERE m.role = 'owner'
             AND NOT EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id = m.user_id))`,
      ).bind(userId),
      env.DB.prepare(
        `DELETE FROM members WHERE role = 'owner' AND ${USER_EXISTS}
           AND NOT EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id = members.user_id)`,
      ).bind(userId),
    )
  }
  const spend = statements.length + 4
  statements.push(
    env.DB.prepare(`INSERT INTO members (user_id, role, created_at) SELECT ?, 'owner', ? WHERE ${USER_EXISTS}`).bind(
      userId,
      at,
      userId,
    ),
    session.statement,
    env.DB.prepare(
      `INSERT INTO audit (at, actor, action, target, detail) SELECT ?, 'admin-token', ?, ?, ? WHERE ${MEMBER_EXISTS}`,
    ).bind(at, recovering ? 'owner.recovered' : 'owner.claimed', userId, JSON.stringify({ name }), userId),
    // Marks the link used only if the member now exists, so a refused claim never spends its link.
    env.DB.prepare(
      `UPDATE claims SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? AND ${MEMBER_EXISTS}`,
    ).bind(at, tokenHash, at, userId),
  )

  let changes: number | undefined
  try {
    changes = (await env.DB.batch(statements))[spend - 1]?.meta.changes
  } catch {
    // The batch rolled back, so the link is still usable: a passkey that is already registered here, for one.
    throw new HttpError('conflict', 'this passkey is already registered')
  }
  if (changes !== 1) {
    // Nothing was written. Either the link was spent while this ran, or an owner appeared.
    if (!recovering && (await ownerWithPasskeyExists(env))) throw new HttpError('conflict', OWNER_EXISTS)
    throw new HttpError('not_found', DEAD_LINK)
  }
  const dev = isDevRequest(env, request)
  return withCookies(json({ ok: true }), [
    sessionCookie(env, request, session.token),
    clearCookie(cookieNames(dev).challenge, dev),
  ])
}

const INVITE_UNUSED = `EXISTS (SELECT 1 FROM invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?)`
const DEAD_INVITE = 'this invite has expired or was already used'

interface UsableInvite {
  id: string
  role: Role
  created_by: string
  invited_by: string
}

/** The invite a token names, while it is unused and unexpired, with the name of the member who made it. */
async function usableInvite(env: ConsoleEnv, tokenHash: string, now: Date): Promise<UsableInvite | null> {
  return env.DB.prepare(
    `SELECT i.id, i.role, i.created_by, u.name AS invited_by FROM invites i JOIN users u ON u.id = i.created_by
     WHERE i.token_hash = ? AND i.used_at IS NULL AND i.expires_at > ?`,
  )
    .bind(tokenHash, now.toISOString())
    .first<UsableInvite>()
}

/**
 * `POST /v1/auth/invite/options`: registration options as for a claim, plus `{ role, invitedBy }` for the invite card.
 * An invite that is unknown, used, revoked or expired is 404, and the server can't tell which. A browser that is
 * already signed in gets the same answer: the page decides what to show, and nothing here reads the session cookie.
 */
async function inviteOptions(request: Request, env: ConsoleEnv): Promise<Response> {
  const body = await readBody(request)
  if (typeof body.token !== 'string' || body.token === '') throw new HttpError('invalid_request', 'token is required')
  const tokenHash = await sha256Url(body.token)
  const invite = await usableInvite(env, tokenHash, requestNow(env, request))
  if (!invite) throw new HttpError('not_found', DEAD_INVITE)

  const handle = crypto.getRandomValues(new Uint8Array(16))
  const userId = toBase64Url(handle)
  const options = await registrationOptions(env, request, handle)
  const cookie = await storeChallenge(env, request, {
    kind: 'registration',
    value: options.challenge,
    tokenHash: `invite:${tokenHash}`,
    userId,
  })
  const extra: InviteOptionsExtra = { role: invite.role, invitedBy: invite.invited_by }
  return withCookies(json({ ...options, ...extra }), [cookie])
}

/**
 * `POST /v1/auth/invite/finish`: verifies the passkey, then in one batch creates the member with the invite's role,
 * stores the passkey, writes `member.joined`, creates the session and marks the invite used. The invite is spent only
 * if the member now exists, and every statement after the first runs only if it did, so two requests with one link
 * can't both get in. The cookie is set only when the whole batch committed.
 */
async function inviteFinish(request: Request, env: ConsoleEnv): Promise<Response> {
  const body = await readBody(request)
  if (typeof body.token !== 'string' || body.token === '') throw new HttpError('invalid_request', 'token is required')
  const name = memberName(body.name)
  const credential = credentialOf(body)
  const now = requestNow(env, request)
  const at = now.toISOString()
  const tokenHash = await sha256Url(body.token)

  const invite = await usableInvite(env, tokenHash, now)
  if (!invite) throw new HttpError('not_found', DEAD_INVITE)
  const challenge = await takeChallenge(env, request, 'registration')
  if (!challenge || challenge.token_hash !== `invite:${tokenHash}` || !challenge.user_id) {
    throw new HttpError('invalid_request', 'the passkey request expired; open the link again')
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

  const userId = challenge.user_id
  const passkey = verified.registrationInfo.credential
  const session = await sessionInsert(env.DB, userId, now)
  let changes: number | undefined
  try {
    const results = await env.DB.batch([
      // The only statement that checks the invite. Every later one runs only if this created the user.
      env.DB.prepare(`INSERT INTO users (id, name, created_at) SELECT ?, ?, ? WHERE ${INVITE_UNUSED}`).bind(
        userId,
        name,
        at,
        tokenHash,
        at,
      ),
      env.DB.prepare(
        `INSERT INTO passkeys (id, user_id, public_key, sign_count, transports, created_at)
         SELECT ?, ?, ?, ?, ?, ? WHERE ${USER_EXISTS}`,
      ).bind(
        passkey.id,
        userId,
        toArrayBuffer(passkey.publicKey),
        passkey.counter,
        (passkey.transports ?? []).join(','),
        at,
        userId,
      ),
      env.DB.prepare(`INSERT INTO members (user_id, role, created_at) SELECT ?, ?, ? WHERE ${USER_EXISTS}`).bind(
        userId,
        invite.role,
        at,
        userId,
      ),
      session.statement,
      env.DB.prepare(
        `INSERT INTO audit (at, actor, action, target, detail) SELECT ?, ?, 'member.joined', ?, ? WHERE ${MEMBER_EXISTS}`,
      ).bind(
        at,
        `user:${userId}`,
        userId,
        JSON.stringify({ name, role: invite.role, invitedBy: invite.created_by }),
        userId,
      ),
      env.DB.prepare(
        `UPDATE invites SET used_at = ?, used_by = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
           AND ${MEMBER_EXISTS}`,
      ).bind(at, userId, tokenHash, at, userId),
    ])
    changes = results[5]?.meta.changes
  } catch {
    // The batch rolled back, so the invite is still usable: a passkey that is already registered here, for one.
    throw new HttpError('conflict', 'this passkey is already registered')
  }
  // Nothing was written: the invite was spent, revoked or expired while this ran.
  if (changes !== 1) throw new HttpError('not_found', DEAD_INVITE)
  const dev = isDevRequest(env, request)
  return withCookies(json({ ok: true }), [
    sessionCookie(env, request, session.token),
    clearCookie(cookieNames(dev).challenge, dev),
  ])
}

/** `POST /v1/auth/signin/options`: authentication options with no `allowCredentials`, for discoverable passkeys. */
async function signInOptions(request: Request, env: ConsoleEnv): Promise<Response> {
  await readBody(request)
  const options = await generateAuthenticationOptions({
    rpID: relyingParty(request).rpID,
    userVerification: 'required',
    timeout: CEREMONY_TIMEOUT_MS,
  })
  const cookie = await storeChallenge(env, request, {
    kind: 'authentication',
    value: options.challenge,
    tokenHash: null,
    userId: null,
  })
  return withCookies(json(options), [cookie])
}

/** `POST /v1/auth/signin/finish`: verifies the passkey, then opens a session. */
async function signInFinish(request: Request, env: ConsoleEnv): Promise<Response> {
  const body = await readBody(request)
  const credential = credentialOf(body)
  const now = requestNow(env, request)
  const challenge = await takeChallenge(env, request, 'authentication')
  // A challenge that belongs to a reauth (it names a session) can't open one.
  if (!challenge || challenge.token_hash !== null) throw new HttpError('unauthorized', 'sign-in failed; try again')
  const passkey = await findPasskey(env, credential.id)
  const counter = passkey ? await verifyAssertion(request, credential, passkey, challenge.challenge) : null
  if (!passkey || counter === null) throw new HttpError('unauthorized', 'sign-in failed; try again')

  const session = await sessionInsert(env.DB, passkey.user_id, now)
  const [, opened] = await env.DB.batch([
    env.DB.prepare('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?').bind(
      counter,
      now.toISOString(),
      passkey.id,
    ),
    session.statement,
  ])
  // No session row means the passkey's member has been removed.
  if (opened?.meta.changes !== 1) throw new HttpError('unauthorized', 'sign-in failed; try again')
  const dev = isDevRequest(env, request)
  return withCookies(json({ ok: true }), [
    sessionCookie(env, request, session.token),
    clearCookie(cookieNames(dev).challenge, dev),
  ])
}

/** Ends the session and clears every cookie this console sets. It is idempotent: no session is still a success. */
async function signOut(request: Request, env: ConsoleEnv): Promise<Response> {
  const dev = isDevRequest(env, request)
  const names = cookieNames(dev)
  const raw = readCookies(request)[names.session]
  if (raw)
    await env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?')
      .bind(await sha256Url(raw))
      .run()
  return withCookies(json({ ok: true }), [
    clearCookie(names.session, dev),
    clearCookie(names.cache, dev),
    clearCookie(names.challenge, dev),
  ])
}

/** The signed-in member's session, read fresh from the database, or 401. */
async function requireSession(env: ConsoleEnv, request: Request) {
  const found = await readSession(env, request, { fresh: true })
  if (!found) throw new HttpError('unauthorized', 'sign in first')
  return found.session
}

/** `POST /v1/auth/reauth/options`: authentication options that list only the signed-in member's passkeys. */
async function reauthOptions(request: Request, env: ConsoleEnv): Promise<Response> {
  await readBody(request)
  const session = await requireSession(env, request)
  const { results } = await env.DB.prepare('SELECT id, transports FROM passkeys WHERE user_id = ?')
    .bind(session.userId)
    .all<{ id: string; transports: string | null }>()
  const options = await generateAuthenticationOptions({
    rpID: relyingParty(request).rpID,
    userVerification: 'required',
    timeout: CEREMONY_TIMEOUT_MS,
    allowCredentials: results.map((row) => ({ id: row.id, transports: transportsOf(row.transports) })),
  })
  const cookie = await storeChallenge(env, request, {
    kind: 'authentication',
    value: options.challenge,
    // The challenge is tied to this session, so no other session and no sign-in can use it.
    tokenHash: `session:${session.hash}`,
    userId: session.userId,
  })
  return withCookies(json(options), [cookie])
}

/**
 * `POST /v1/auth/reauth/finish`: verifies an assertion from one of the session's own member's passkeys and sets the
 * session's `reauth_at` to now.
 */
async function reauthFinish(request: Request, env: ConsoleEnv): Promise<Response> {
  const body = await readBody(request)
  const credential = credentialOf(body)
  const session = await requireSession(env, request)
  const challenge = await takeChallenge(env, request, 'authentication')
  if (!challenge || challenge.token_hash !== `session:${session.hash}` || challenge.user_id !== session.userId) {
    throw new HttpError('unauthorized', 'the passkey check failed; try again')
  }
  const passkey = await findPasskey(env, credential.id)
  if (passkey && passkey.user_id !== session.userId) throw new HttpError('forbidden', 'that passkey is not yours')
  const counter = passkey ? await verifyAssertion(request, credential, passkey, challenge.challenge) : null
  if (!passkey || counter === null) throw new HttpError('unauthorized', 'the passkey check failed; try again')

  const at = requestNow(env, request).toISOString()
  const [, reauthed] = await env.DB.batch([
    env.DB.prepare('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?').bind(counter, at, passkey.id),
    env.DB.prepare('UPDATE sessions SET reauth_at = ? WHERE id_hash = ? AND user_id = ?').bind(
      at,
      session.hash,
      session.userId,
    ),
  ])
  if (reauthed?.meta.changes !== 1) throw new HttpError('unauthorized', 'sign in first')
  const dev = isDevRequest(env, request)
  return withCookies(json({ ok: true }), [clearCookie(cookieNames(dev).challenge, dev)])
}

const HANDLERS: Record<string, Handler> = {
  '/v1/auth/claim/options': claimOptions,
  '/v1/auth/claim/finish': claimFinish,
  '/v1/auth/invite/options': inviteOptions,
  '/v1/auth/invite/finish': inviteFinish,
  '/v1/auth/signin/options': signInOptions,
  '/v1/auth/signin/finish': signInFinish,
  '/v1/auth/signout': signOut,
  '/v1/auth/reauth/options': reauthOptions,
  '/v1/auth/reauth/finish': reauthFinish,
}

export async function handleAuth(request: Request, env: ConsoleEnv): Promise<Response> {
  const handler = HANDLERS[new URL(request.url).pathname]
  if (!handler) return errorResponse('not_found', 'no such route')
  if (request.method !== 'POST') return methodNotAllowed()
  // Only browsers call these routes. Each IP gets 30 requests a minute per route, and a request needs the console's own
  // origin, a custom header and JSON.
  await limitAuth(env, request)
  requireBrowserRules(request)
  return handler(request, env)
}
