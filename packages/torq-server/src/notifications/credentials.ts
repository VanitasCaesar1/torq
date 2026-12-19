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
  /** Called after a credential is stored or removed, so the senders drop their sessions and close the breaker. */
  changed?: (appId: string, provider: NotifyProvider) => void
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
    // An upload is the fix a refused credential waits for, so its alert closes with it.
    resolveBreakerItem(db, appId, provider, actor, now)
  })()
  deps.changed?.(appId, provider)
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
  /** The reason of the open breaker of a stored credential, or null. */
  breakerOf: (provider: NotifyProvider, environment: NotifyEnvironment) => string | null = () => null,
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
    const refused = unreadable ? 'credential_unreadable' : breakerOf(row.provider, row.environment)
    items.push({
      provider: row.provider,
      environment: row.environment,
      meta: JSON.parse(row.meta) as Record<string, string>,
      fingerprint: row.fingerprint,
      breaker: refused === null ? { state: 'closed', reason: null } : { state: 'open', reason: refused },
      unreadable,
      createdAt: row.created_at,
    })
  }
  return { items }
}

/** `DELETE …/credentials/:provider`: every environment of the provider. Removing what is not there is not an error. */
export function removeCredential(
  db: Database,
  appId: string,
  provider: string,
  actor: string,
  now: Date,
  changed?: (appId: string, provider: NotifyProvider) => void,
): void {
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
  changed?.(appId, provider)
}

const PROVIDER_NAME: Record<NotifyProvider, string> = { apns: 'APNs', fcm: 'FCM' }
const fingerprintOfItem = (appId: string, provider: NotifyProvider) => `push_credential:${appId}:${provider}`

/**
 * Opens the alert for a refused credential (a `push_credential` check item), the way the checks open one: a new
 * per-app number, severity `alert`, the audit row `item.opened`. An item that was resolved opens again and is sent
 * again on the next check run; one that is still open only takes the newest reason. The checks never touch it: their
 * read skips this kind, so a run can neither count it clean nor resolve it. Call it inside a transaction.
 */
export function openBreakerItem(
  db: Database,
  appId: string,
  provider: NotifyProvider,
  reason: string,
  now: Date,
): void {
  const at = now.toISOString()
  const fingerprint = fingerprintOfItem(appId, provider)
  const title = `The ${PROVIDER_NAME[provider]} credential for ${appId} is refused`
  const detail = JSON.stringify({ provider, reason })
  const actor = 'notify:breaker'
  const existing = db.query('SELECT id, state FROM items WHERE fingerprint = ?').get(fingerprint) as {
    id: number
    state: string
  } | null
  const audit = (number: number, extra: string) =>
    db
      .query('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, NULL, ?)')
      .run(at, actor, 'item.opened', JSON.stringify({ appId, number, kind: 'push_credential', ...JSON.parse(extra) }))
  if (existing && existing.state !== 'resolved') {
    db.query('UPDATE items SET detail = ?, last_at = ? WHERE id = ?').run(detail, at, existing.id)
    return
  }
  if (existing) {
    db.query(
      `UPDATE items SET state = 'open', title = ?, detail = ?, first_at = ?, last_at = ?, clean_runs = 0,
         quiet_until = NULL, last_notified_at = NULL, acted_by = ?, acted_at = ? WHERE id = ?`,
    ).run(title, detail, at, at, actor, at, existing.id)
    const { number } = db.query('SELECT number FROM items WHERE id = ?').get(existing.id) as { number: number }
    audit(number, '{"reopened":true}')
    return
  }
  db.query(
    `INSERT INTO items (app_id, number, kind, severity, fingerprint, state, title, detail, first_at, last_at,
       clean_runs, acted_by, acted_at)
     VALUES (?1, (SELECT COALESCE((SELECT last FROM item_counters WHERE app_id = ?1), 0) + 1), 'push_credential', 'alert', ?2,
       'open', ?3, ?4, ?5, ?5, 0, ?6, ?5)`,
  ).run(appId, fingerprint, title, detail, at, actor)
  const { number } = db.query('SELECT number FROM items WHERE fingerprint = ?').get(fingerprint) as { number: number }
  audit(number, '{}')
}

/** Resolves the alert of a credential when it is uploaded again. `actor` is the member or token that uploaded it. */
export function resolveBreakerItem(
  db: Database,
  appId: string,
  provider: NotifyProvider,
  actor: string,
  now: Date,
): void {
  const at = now.toISOString()
  const fingerprint = fingerprintOfItem(appId, provider)
  const item = db
    .query("SELECT number FROM items WHERE fingerprint = ? AND state IN ('open', 'acknowledged')")
    .get(fingerprint) as { number: number } | null
  if (!item) return
  db.query("UPDATE items SET state = 'resolved', acted_by = ?, acted_at = ? WHERE fingerprint = ?").run(
    actor,
    at,
    fingerprint,
  )
  db.query('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, NULL, ?)').run(
    at,
    actor,
    'item.resolved',
    JSON.stringify({ appId, number: item.number, kind: 'push_credential' }),
  )
}
