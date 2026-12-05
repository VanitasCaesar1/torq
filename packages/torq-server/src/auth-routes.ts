// The sign-in routes under /v1/auth/ (dashboard.md, "Sign-in"), on @simplewebauthn/server.
//
// Everything that changes state is one D1 batch, so a claim, its passkey, its member, its session and its audit row
// commit together or not at all. Nothing is written until the passkey has been verified: a cancelled passkey prompt
// leaves the link usable until it expires.
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransportFuture,
  RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { isDevRequest, requestNow } from './clock'
import { clearCookie, cookieNames, readCookies, setCookie, withCookies } from './cookies'
import { randomToken, sha256Url, toArrayBuffer, toBase64Url } from './encoding'
import type { ConsoleEnv } from './env'
import { HttpError, errorResponse, json, methodNotAllowed, readJson } from './http'
import { limitAuth } from './rate-limit'
import { requireBrowserRules } from './request-rules'
import { readSession, sessionCookie, sessionInsert } from './session'

const CHALLENGE_SECONDS = 5 * 60
const CEREMONY_TIMEOUT_MS = 60_000
const MAX_NAME_LENGTH = 60

type Handler = (request: Request, env: ConsoleEnv) => Promise<Response>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body = await readJson(request, { requireJsonType: true })
  if (!isRecord(body)) throw new HttpError('invalid_request', 'body must be an object')
  return body
}

/** The relying party id is the console's host name, and the origin is the console's own. */
function relyingParty(request: Request): { rpID: string; origin: string } {
  const url = new URL(request.url)
  return { rpID: url.hostname, origin: url.origin }
}

/** `Torq <deployment name>`, where a deployment nobody has named is known by its console's host. */
async function relyingPartyName(env: ConsoleEnv, request: Request): Promise<string> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'name'").first<{ value: string }>()
  return `Torq ${row?.value ?? new URL(request.url).hostname}`
}

interface ChallengeRow {
  challenge: string
  token_hash: string | null
  user_id: string | null
}

/** Stores a challenge for 5 minutes, drops expired ones, and returns the cookie that names it. */
async function storeChallenge(
  env: ConsoleEnv,
  request: Request,
  challenge: {
    kind: 'registration' | 'authentication'
    value: string
    tokenHash: string | null
    userId: string | null
  },
): Promise<string> {
  const now = requestNow(env, request)
  const id = randomToken(16)
  await env.DB.batch([
    // Expired challenges never get used; pruning here keeps the table small until the checks job takes it over.
    env.DB.prepare('DELETE FROM auth_challenges WHERE expires_at < ?').bind(now.toISOString()),
    env.DB.prepare(
      'INSERT INTO auth_challenges (id, kind, challenge, token_hash, user_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(
      id,
      challenge.kind,
      challenge.value,
      challenge.tokenHash,
      challenge.userId,
      new Date(now.getTime() + CHALLENGE_SECONDS * 1000).toISOString(),
    ),
  ])
  const dev = isDevRequest(env, request)
  return setCookie(cookieNames(dev).challenge, id, CHALLENGE_SECONDS, dev)
}

/**
 * Takes the challenge the browser's cookie names. A challenge is single use: the row is gone after the first read,
 * whether or not the answer turns out to be valid, and only a challenge of the same ceremony kind is returned.
 */
async function takeChallenge(
  env: ConsoleEnv,
  request: Request,
  kind: 'registration' | 'authentication',
): Promise<ChallengeRow | null> {
  const id = readCookies(request)[cookieNames(isDevRequest(env, request)).challenge]
  if (!id) return null
  const { results } = await env.DB.prepare(
    'DELETE FROM auth_challenges WHERE id = ? AND kind = ? AND expires_at > ? RETURNING challenge, token_hash, user_id',
  )
    .bind(id, kind, requestNow(env, request).toISOString())
    .all<ChallengeRow>()
  return results[0] ?? null
}

/** A WebAuthn response from the browser: an object with a string id. Its other fields are checked by the library. */
function credentialOf(body: Record<string, unknown>): { id: string } & Record<string, unknown> {
  const credential = body.credential
  if (!isRecord(credential) || typeof credential.id !== 'string') {
    throw new HttpError('invalid_request', 'credential is missing')
  }
  return credential as { id: string } & Record<string, unknown>
}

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

  // The member id is the WebAuthn user handle: 16 random bytes. No email or user name is used.
  const handle = crypto.getRandomValues(new Uint8Array(16))
  const userId = toBase64Url(handle)
  const { rpID } = relyingParty(request)
  const options = await generateRegistrationOptions({
    rpName: await relyingPartyName(env, request),
    rpID,
    userName: `member-${userId.slice(0, 8)}`,
    userID: handle,
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    supportedAlgorithmIDs: [-7, -257],
    timeout: CEREMONY_TIMEOUT_MS,
  })
  const cookie = await storeChallenge(env, request, {
    kind: 'registration',
    value: options.challenge,
    tokenHash: `claim:${tokenHash}`,
    userId,
  })
  return withCookies(json(options), [cookie])
}

/** A name is 1 to 60 characters once trimmed. */
function memberName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : ''
  if (name === '' || Array.from(name).length > MAX_NAME_LENGTH) {
    throw new HttpError('invalid_request', `name must be 1 to ${MAX_NAME_LENGTH} characters`)
  }
  return name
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

type KnownPasskey = {
  id: string
  user_id: string
  public_key: ArrayBuffer | number[]
  sign_count: number
  transports: string | null
}

async function findPasskey(env: ConsoleEnv, credentialId: string): Promise<KnownPasskey | null> {
  return env.DB.prepare('SELECT id, user_id, public_key, sign_count, transports FROM passkeys WHERE id = ?')
    .bind(credentialId)
    .first<KnownPasskey>()
}

function transportsOf(text: string | null): AuthenticatorTransportFuture[] | undefined {
  return text ? (text.split(',') as AuthenticatorTransportFuture[]) : undefined
}

/** Checks an assertion against a stored passkey. Returns the new signature counter, or null. */
async function verifyAssertion(
  request: Request,
  credential: Record<string, unknown>,
  passkey: KnownPasskey,
  challenge: string,
): Promise<number | null> {
  const { rpID, origin } = relyingParty(request)
  const handle = (credential.response as { userHandle?: unknown } | undefined)?.userHandle
  // A discoverable credential names its member. If it names another one, the assertion isn't this passkey's.
  if (typeof handle === 'string' && handle !== passkey.user_id) return null
  const verified = await verifyAuthenticationResponse({
    response: credential as unknown as AuthenticationResponseJSON,
    expectedChallenge: challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
    credential: {
      id: passkey.id,
      publicKey: new Uint8Array(passkey.public_key),
      counter: passkey.sign_count,
      transports: transportsOf(passkey.transports),
    },
  }).catch(() => null)
  return verified?.verified ? verified.authenticationInfo.newCounter : null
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
