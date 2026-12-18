// Provider credentials (notifications.md, N5 and section 1): an APNs `.p8` key, or an FCM service account. The secret
// part is sealed before it reaches the database, and no answer, log line or error message repeats it: the list shows
// only metadata and a fingerprint, and a bad upload says what is wrong without quoting what was sent.
import type { Database } from 'bun:sqlite'
import type {
  NotifyCredential,
  NotifyCredentialsResponse,
  NotifyEnvironment,
  NotifyProvider,
  NotifyPutCredentialResponse,
} from 'torq-protocol'
import { pemToDer } from 'torq-protocol'
import { NotifyHttpError } from './errors'
import { credentialAad, fingerprintOf, sealCheck, storeCheck, type Secrets } from './secrets'

export interface CredentialDeps {
  db: Database
  secrets: Secrets
  now: Date
  /** The audit actor, such as `admin-token`. */
  actor: string
}

const ENVIRONMENTS: readonly NotifyEnvironment[] = ['sandbox', 'production', 'all']
const MAX_P8_CHARS = 4000
const MAX_SERVICE_ACCOUNT_CHARS = 20_000
const APPLE_ID = /^[A-Z0-9]{10}$/
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,154}$/
const PROJECT_ID = /^[A-Za-z0-9:._-]{1,128}$/

const invalidCredential = (message: string) => new NotifyHttpError('invalid_credential', message)

function text(body: Record<string, unknown>, name: string): string {
  const value = body[name]
  if (typeof value !== 'string' || value === '') throw new NotifyHttpError('invalid_request', `${name} is required`)
  return value
}

/** An APNs auth key is an ECDSA P-256 key in PKCS #8. A key on another curve, or not a key, is refused. */
async function checkP8(keyP8: string): Promise<void> {
  if (keyP8.length > MAX_P8_CHARS) throw invalidCredential('keyP8 is too long to be an APNs key')
  try {
    await crypto.subtle.importKey(
      'pkcs8',
      pemToDer(keyP8, 'PRIVATE KEY'),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    )
  } catch {
    throw invalidCredential('keyP8 must be an Apple .p8 key: a P-256 key in PKCS #8 form (BEGIN PRIVATE KEY)')
  }
}

/** Seals and stores one credential, and rewrites the check row under the current key, in one transaction. */
async function store(
  deps: CredentialDeps,
  appId: string,
  provider: NotifyProvider,
  environment: NotifyEnvironment,
  meta: Record<string, string>,
  plaintext: string,
): Promise<NotifyPutCredentialResponse> {
  const { db, secrets, now, actor } = deps
  const at = now.toISOString()
  const fingerprint = await fingerprintOf(plaintext)
  const sealed = await secrets.seal(credentialAad(appId, provider), plaintext)
  const check = await sealCheck(secrets)
  db.transaction(() => {
    db.query(
      `INSERT OR REPLACE INTO notify_credentials
         (app_id, provider, environment, meta, ciphertext, iv, fingerprint, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(appId, provider, environment, JSON.stringify(meta), sealed.ciphertext, sealed.iv, fingerprint, actor, at)
    // The upload is made under the current key, so the check row is too: a server that started on a changed key is whole again.
    storeCheck(db, check, now)
    db.query('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(
      at,
      actor,
      'notify.credential.put',
      `${appId}:${provider}`,
      JSON.stringify({ environment, fingerprint }),
    )
  })()
  return { fingerprint }
}

/** `PUT …/credentials/apns`: `{ keyP8, keyId, teamId, topic, environment? }`. */
export async function putApns(
  deps: CredentialDeps,
  appId: string,
  body: Record<string, unknown>,
): Promise<NotifyPutCredentialResponse> {
  const keyP8 = text(body, 'keyP8')
  const keyId = text(body, 'keyId')
  const teamId = text(body, 'teamId')
  const topic = text(body, 'topic')
  const environment = body.environment ?? 'all'
  if (!ENVIRONMENTS.includes(environment as NotifyEnvironment)) {
    throw new NotifyHttpError('invalid_request', 'environment must be sandbox, production or all')
  }
  if (!APPLE_ID.test(keyId)) throw new NotifyHttpError('invalid_request', 'keyId must be 10 letters and digits')
  if (!APPLE_ID.test(teamId)) throw new NotifyHttpError('invalid_request', 'teamId must be 10 letters and digits')
  if (!BUNDLE_ID.test(topic)) throw new NotifyHttpError('invalid_request', "topic must be the app's bundle id")
  await checkP8(keyP8)
  return store(deps, appId, 'apns', environment as NotifyEnvironment, { keyId, teamId, topic }, keyP8)
}

/** `PUT …/credentials/fcm`: `{ serviceAccount }`, the service account file's own object. */
export async function putFcm(
  deps: CredentialDeps,
  appId: string,
  body: Record<string, unknown>,
): Promise<NotifyPutCredentialResponse> {
  const account = body.serviceAccount
  if (typeof account !== 'object' || account === null || Array.isArray(account)) {
    throw new NotifyHttpError('invalid_request', 'serviceAccount must be the service account JSON object')
  }
  const {
    project_id: projectId,
    client_email: clientEmail,
    private_key: privateKey,
  } = account as Record<string, unknown>
  if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId)) {
    throw invalidCredential('the service account file needs a project id')
  }
  if (typeof clientEmail !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(clientEmail) || clientEmail.length > 255) {
    throw invalidCredential('the service account file needs a client email')
  }
  if (typeof privateKey !== 'string' || privateKey === '') {
    throw invalidCredential('the service account file needs a private key')
  }
  const plaintext = JSON.stringify(account)
  if (plaintext.length > MAX_SERVICE_ACCOUNT_CHARS) throw invalidCredential('the service account file is too large')
  try {
    await crypto.subtle.importKey(
      'pkcs8',
      pemToDer(privateKey, 'PRIVATE KEY'),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign'],
    )
  } catch {
    throw invalidCredential("the service account's private key must be the RSA key from the file Firebase gave you")
  }
  return store(deps, appId, 'fcm', 'all', { projectId, clientEmail }, plaintext)
}

interface CredentialRow {
  provider: NotifyProvider
  environment: NotifyEnvironment
  meta: string
  ciphertext: string
  iv: string
  fingerprint: string
  created_at: string
}

/**
 * `GET …/credentials`: metadata, the fingerprint and the breaker state. A credential the current key can not open is
 * `unreadable`, and its breaker is open until it is uploaded again.
 */
export async function listCredentials(
  db: Database,
  secrets: Secrets,
  appId: string,
): Promise<NotifyCredentialsResponse> {
  const rows = db
    .query(
      `SELECT provider, environment, meta, ciphertext, iv, fingerprint, created_at FROM notify_credentials
       WHERE app_id = ? ORDER BY provider, environment`,
    )
    .all(appId) as CredentialRow[]
  const items: NotifyCredential[] = []
  for (const row of rows) {
    const unreadable = (await secrets.open(credentialAad(appId, row.provider), row)) === null
    items.push({
      provider: row.provider,
      environment: row.environment,
      meta: JSON.parse(row.meta) as Record<string, string>,
      fingerprint: row.fingerprint,
      breaker: unreadable ? { state: 'open', reason: 'credential_unreadable' } : { state: 'closed', reason: null },
      unreadable,
      createdAt: row.created_at,
    })
  }
  return { items }
}

/** `DELETE …/credentials/:provider`: every environment of the provider. Removing what is not there is not an error. */
export function removeCredential(db: Database, appId: string, provider: string, actor: string, now: Date): void {
  if (provider !== 'apns' && provider !== 'fcm') {
    throw new NotifyHttpError('invalid_request', 'the provider must be apns or fcm')
  }
  const at = now.toISOString()
  db.transaction(() => {
    const removed = db.query('DELETE FROM notify_credentials WHERE app_id = ? AND provider = ?').run(appId, provider)
    if (removed.changes === 0) return
    db.query('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(
      at,
      actor,
      'notify.credential.removed',
      `${appId}:${provider}`,
      null,
    )
  })()
}
