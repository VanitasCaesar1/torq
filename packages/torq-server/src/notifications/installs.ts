// Installs and identity (notifications.md, section 2). An install registers once, gets a random secret that only its
// SHA-256 is stored for, and sends that secret with every later call. A user token binds the install to a user.
import type { Database } from 'bun:sqlite'
import type {
  LaunchRequest,
  NotifyInstall,
  NotifyInstallsResponse,
  NotifyPermission,
  NotifyRegisterInstallRequest,
  NotifyRegisterInstallResponse,
} from 'torq-protocol'
import { SLUG, isRecord } from 'torq-protocol'
import { constantTimeEqual } from '../auth'
import { randomToken, sha256Url } from '../encoding'
import { NotifyHttpError } from './errors'
import { verifyUserToken } from './user-token'

/** The header that carries the install secret on every call after the first. */
export const SECRET_HEADER = 'x-torq-install-secret'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PERMISSIONS: readonly NotifyPermission[] = ['granted', 'denied', 'provisional', 'undetermined']

const bad = (message: string) => new NotifyHttpError('invalid_request', message)

/** A string field of at most `max` characters, or null when it is absent. */
function optional(body: Record<string, unknown>, name: string, max: number): string | null {
  const value = body[name]
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value === '' || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw bad(`${name} must be text of 1 to ${max} characters, on one line`)
  }
  return value
}

/** `appId` and `installId` from a body, which every device route takes. */
export function readInstallIds(body: unknown): { appId: string; installId: string } {
  if (!isRecord(body)) throw bad('body must be an object')
  const { appId, installId } = body
  if (typeof appId !== 'string' || !SLUG.test(appId)) throw bad('appId is invalid')
  if (typeof installId !== 'string' || !UUID.test(installId)) throw bad('installId must be a UUID')
  return { appId, installId }
}

/**
 * The binary version's parts, zero-padded, so a range such as `>=1.4.0` is a text comparison. `2.4.0/45` (version/build)
 * is `000002.000004.000000.000045`. Null for a version that is not numeric.
 */
export function binaryKey(version: string): string | null {
  const [name = '', build = '0', ...rest] = version.split('/')
  const parts = name.split('.')
  if (
    rest.length > 0 ||
    parts.length > 4 ||
    !/^\d{1,6}$/.test(build) ||
    parts.some((part) => !/^\d{1,6}$/.test(part))
  ) {
    return null
  }
  while (parts.length < 3) parts.push('0')
  return [...parts, build].map((part) => part.padStart(6, '0')).join('.')
}

export interface ParsedRegistration extends Required<Pick<NotifyRegisterInstallRequest, 'appId' | 'installId'>> {
  platform: 'ios' | 'android'
  framework: 'nitro-ui' | 'react-native'
  sdkVersion: string
  provider: 'apns' | 'fcm'
  deviceToken: string | null
  tokenKind: 'token' | 'fid'
  apnsEnvironment: 'production' | 'sandbox' | null
  permission: NotifyPermission
  locale: string | null
  timezone: string | null
  channel: string | null
  binaryVersion: string | null
}

export function parseRegistration(body: unknown): ParsedRegistration {
  const ids = readInstallIds(body)
  const input = body as Record<string, unknown>
  const { platform, framework, provider, permission } = input
  if (platform !== 'ios' && platform !== 'android') throw bad('platform must be ios or android')
  if (framework !== 'nitro-ui' && framework !== 'react-native') throw bad('framework must be nitro-ui or react-native')
  if (provider !== 'apns' && provider !== 'fcm') throw bad('provider must be apns or fcm')
  if (provider === 'apns' && platform !== 'ios') throw bad('apns is for iOS; Android uses fcm')
  if (typeof permission !== 'string' || !PERMISSIONS.includes(permission as NotifyPermission)) {
    throw bad('permission must be granted, denied, provisional or undetermined')
  }
  const tokenKind = input.tokenKind ?? 'token'
  if (tokenKind !== 'token' && tokenKind !== 'fid') throw bad('tokenKind must be token or fid')
  const apnsEnvironment = input.apnsEnvironment ?? null
  if (apnsEnvironment !== null && apnsEnvironment !== 'production' && apnsEnvironment !== 'sandbox') {
    throw bad('apnsEnvironment must be production or sandbox')
  }
  if (apnsEnvironment !== null && provider !== 'apns') throw bad('apnsEnvironment is for apns installs')
  const sdkVersion = optional(input, 'sdkVersion', 32)
  if (sdkVersion === null) throw bad('sdkVersion is required')
  const channel = optional(input, 'channel', 64)
  if (channel !== null && !SLUG.test(channel)) throw bad('channel is invalid')
  return {
    ...ids,
    platform,
    framework,
    sdkVersion,
    provider,
    deviceToken: optional(input, 'deviceToken', 2048),
    tokenKind,
    apnsEnvironment,
    permission: permission as NotifyPermission,
    locale: optional(input, 'locale', 35),
    timezone: optional(input, 'timezone', 64),
    channel,
    binaryVersion: optional(input, 'binaryVersion', 64),
  }
}

interface InstallAuthRow {
  app_id: string
  secret_hash: string
  secret_used_at: string | null
  user_id: string | null
}

const secretRefused = () =>
  new NotifyHttpError('install_secret', 'the install secret is missing or wrong; register again with a new install id')

/**
 * Registers an install or updates its registration. The first call for an install id takes no secret and returns a
 * new one. While the install has made no call with its secret, a call without one gets a new secret, so a lost first
 * answer does not lock it out. After that a call needs the right secret. A token that was registered under another
 * install id (a reinstall) moves here: the old row is deleted, which unbinds its user.
 */
export async function registerInstall(
  db: Database,
  request: ParsedRegistration,
  secret: string | null,
  now: Date,
): Promise<NotifyRegisterInstallResponse> {
  const given = secret === null ? null : await sha256Url(secret)
  const issued = randomToken(32)
  const issuedHash = await sha256Url(issued)
  const at = now.toISOString()
  const binary = request.binaryVersion === null ? null : binaryKey(request.binaryVersion)

  return db.transaction((): NotifyRegisterInstallResponse => {
    const row = db
      .query('SELECT app_id, secret_hash, secret_used_at, user_id FROM notify_installs WHERE install_id = ?')
      .get(request.installId) as InstallAuthRow | null
    let newSecret = false
    let used = false
    if (row) {
      if (row.app_id !== request.appId) throw secretRefused()
      if (given !== null) {
        if (!constantTimeEqual(given, row.secret_hash)) throw secretRefused()
        used = true
      } else if (row.secret_used_at === null) {
        newSecret = true
      } else {
        throw secretRefused()
      }
    } else {
      // A secret for an install this server does not know: it was replaced or erased. The SDK starts again.
      if (given !== null) throw secretRefused()
      newSecret = true
    }

    if (request.deviceToken !== null) {
      const others = db
        .query('SELECT install_id FROM notify_installs WHERE provider = ? AND device_token = ? AND install_id != ?')
        .all(request.provider, request.deviceToken, request.installId) as { install_id: string }[]
      for (const other of others) deleteInstall(db, request.appId, other.install_id)
    }

    if (row) {
      db.query(
        `UPDATE notify_installs SET platform = ?1, framework = ?2, sdk_version = ?3, provider = ?4,
           token_at = CASE WHEN device_token IS ?5 THEN token_at ELSE ?16 END, device_token = ?5, token_kind = ?6,
           apns_environment = ?7, permission = ?8, locale = COALESCE(?9, locale), timezone = COALESCE(?10, timezone),
           channel = COALESCE(?11, channel), binary_version = COALESCE(?12, binary_version),
           binary_key = COALESCE(?13, binary_key), secret_hash = ?14, secret_used_at = COALESCE(secret_used_at, ?15),
           updated_at = ?16
         WHERE install_id = ?17`,
      ).run(
        request.platform,
        request.framework,
        request.sdkVersion,
        request.provider,
        request.deviceToken,
        request.tokenKind,
        request.apnsEnvironment,
        request.permission,
        request.locale,
        request.timezone,
        request.channel,
        request.binaryVersion,
        binary,
        newSecret ? issuedHash : row.secret_hash,
        used ? at : null,
        at,
        request.installId,
      )
    } else {
      db.query(
        `INSERT INTO notify_installs (install_id, app_id, platform, framework, sdk_version, provider, device_token,
           token_kind, apns_environment, secret_hash, permission, locale, timezone, channel, binary_version,
           binary_key, created_at, updated_at, token_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        request.installId,
        request.appId,
        request.platform,
        request.framework,
        request.sdkVersion,
        request.provider,
        request.deviceToken,
        request.tokenKind,
        request.apnsEnvironment,
        issuedHash,
        request.permission,
        request.locale,
        request.timezone,
        request.channel,
        request.binaryVersion,
        binary,
        at,
        at,
        request.deviceToken === null ? null : at,
      )
    }
    return newSecret ? { installSecret: issued } : {}
  })()
}

/** Deletes an install and what hangs off it alone: its failures and its own preferences. Its user is unbound with it. */
export function deleteInstall(db: Database, appId: string, installId: string): void {
  db.query('DELETE FROM notify_install_failures WHERE install_id = ?').run(installId)
  db.query('DELETE FROM notify_preferences WHERE app_id = ? AND recipient = ?').run(appId, `i:${installId}`)
  db.query('DELETE FROM notify_installs WHERE install_id = ?').run(installId)
}

/**
 * Checks the install secret of a call. An unknown install, another app's install and a wrong or missing secret all
 * answer the same `401 install_secret`. The first call that passes is stamped, which ends the recovery window.
 */
export async function verifyInstall(
  db: Database,
  appId: string,
  installId: string,
  secret: string | null,
  now: Date,
): Promise<{ userId: string | null }> {
  if (secret === null || secret === '') throw secretRefused()
  const given = await sha256Url(secret)
  const row = db
    .query('SELECT app_id, secret_hash, secret_used_at, user_id FROM notify_installs WHERE install_id = ?')
    .get(installId) as InstallAuthRow | null
  // The hash is compared even for an install that is not there, so the time does not tell which ones exist.
  const equal = constantTimeEqual(given, row?.secret_hash ?? '')
  if (!row || row.app_id !== appId || !equal) throw secretRefused()
  if (row.secret_used_at === null) {
    db.query('UPDATE notify_installs SET secret_used_at = ? WHERE install_id = ? AND secret_used_at IS NULL').run(
      now.toISOString(),
      installId,
    )
  }
  return { userId: row.user_id }
}

/**
 * `POST /v1/notify/identify`: binds the install to the user the token names. An install bound to another user is
 * rebound, and the previous user's inbox is no longer readable from it. The install's own `i:` preferences are
 * dropped; its `i:` inbox stays with the install and is no longer shown once it has a user.
 */
export async function identify(
  db: Database,
  ids: { appId: string; installId: string },
  secret: string | null,
  userToken: string,
  now: Date,
): Promise<void> {
  await verifyInstall(db, ids.appId, ids.installId, secret, now)
  const userId = await verifyUserToken(db, ids.appId, userToken, now)
  const at = now.toISOString()
  db.transaction(() => {
    const bound = db
      .query('UPDATE notify_installs SET user_id = ?, updated_at = ? WHERE install_id = ? AND app_id = ?')
      .run(userId, at, ids.installId, ids.appId)
    // The install was erased between the two checks.
    if (bound.changes === 0) throw secretRefused()
    db.query('INSERT OR IGNORE INTO notify_users (app_id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?)').run(
      ids.appId,
      userId,
      at,
      at,
    )
    db.query('DELETE FROM notify_preferences WHERE app_id = ? AND recipient = ?').run(ids.appId, `i:${ids.installId}`)
  })()
}

/** `DELETE /v1/notify/identify`: sign-out. The install keeps working as an anonymous one. */
export async function signOut(
  db: Database,
  ids: { appId: string; installId: string },
  secret: string | null,
  now: Date,
): Promise<void> {
  await verifyInstall(db, ids.appId, ids.installId, secret, now)
  db.query('UPDATE notify_installs SET user_id = NULL, updated_at = ? WHERE install_id = ? AND app_id = ?').run(
    now.toISOString(),
    ids.installId,
    ids.appId,
  )
}

/** What a launch said about an install, kept in memory until the engine writes it. */
export interface LaunchValues {
  appId: string
  channel: string
  binaryVersion: string
  updateId: string | null
  failedUpdateIds: string[]
  /** Unix milliseconds of the launch. */
  at: number
}

/** The most installs the launch map holds. At the cap the oldest entry is dropped. */
export const MAX_LAUNCHES = 10_000

export interface LaunchMap {
  /** Records a launch's values. It does no I/O, so a launch answer never waits for it. */
  record(launch: LaunchRequest, now?: number): void
  get(installId: string): LaunchValues | undefined
  /** Takes up to `max` of the oldest entries out of the map, for the engine to write. */
  drain(max: number): [installId: string, values: LaunchValues][]
  readonly size: number
}

export function createLaunchMap(max: number = MAX_LAUNCHES): LaunchMap {
  const map = new Map<string, LaunchValues>()
  return {
    record(launch, now = Date.now()) {
      // A map keeps insertion order, so deleting first makes the newest launch the last entry.
      map.delete(launch.installId)
      if (map.size >= max) {
        const oldest = map.keys().next()
        if (!oldest.done) map.delete(oldest.value)
      }
      map.set(launch.installId, {
        appId: launch.appId,
        channel: launch.channel,
        binaryVersion: launch.binaryVersion,
        updateId: launch.currentUpdateId,
        failedUpdateIds: launch.failedUpdateIds.slice(0, 20),
        at: now,
      })
    },
    get: (installId) => map.get(installId),
    drain(max) {
      const taken: [string, LaunchValues][] = []
      for (const entry of map) {
        if (taken.length >= max) break
        taken.push(entry)
      }
      for (const [installId] of taken) map.delete(installId)
      return taken
    },
    get size() {
      return map.size
    },
  }
}

interface ListRow {
  install_id: string
  platform: 'ios' | 'android'
  framework: string
  sdk_version: string
  provider: 'apns' | 'fcm'
  device_token: string | null
  token_kind: 'token' | 'fid'
  apns_environment: string | null
  user_id: string | null
  permission: NotifyPermission
  locale: string | null
  timezone: string | null
  channel: string | null
  binary_version: string | null
  update_id: string | null
  created_at: string
  updated_at: string
  last_launch_day: string | null
  token_error: string | null
}

const PAGE = 100

/**
 * `GET …/installs?user&install&cursor`: installs of the app, by user, by id or all, in id order. The device token and
 * the secret hash are not selected, so no answer can carry them.
 */
export function listInstalls(
  db: Database,
  appId: string,
  filter: { user: string | null; install: string | null; cursor: string | null },
): NotifyInstallsResponse {
  const where = ['app_id = ?']
  const binds: string[] = [appId]
  if (filter.user !== null) {
    where.push('user_id = ?')
    binds.push(filter.user)
  }
  if (filter.install !== null) {
    where.push('install_id = ?')
    binds.push(filter.install)
  }
  if (filter.cursor !== null) {
    where.push('install_id > ?')
    binds.push(filter.cursor)
  }
  const rows = db
    .query(
      `SELECT install_id, platform, framework, sdk_version, provider, device_token IS NOT NULL AS device_token,
         token_kind, apns_environment, user_id, permission, locale, timezone, channel, binary_version, update_id,
         created_at, updated_at, last_launch_day, token_error
       FROM notify_installs WHERE ${where.join(' AND ')} ORDER BY install_id LIMIT ${PAGE + 1}`,
    )
    .all(...binds) as unknown as (Omit<ListRow, 'device_token'> & { device_token: number })[]
  const page = rows.slice(0, PAGE)
  const items: NotifyInstall[] = page.map((row) => ({
    installId: row.install_id,
    platform: row.platform,
    framework: row.framework,
    sdkVersion: row.sdk_version,
    provider: row.provider,
    hasToken: row.device_token === 1,
    tokenKind: row.token_kind,
    apnsEnvironment: row.apns_environment,
    userId: row.user_id,
    permission: row.permission,
    locale: row.locale,
    timezone: row.timezone,
    channel: row.channel,
    binaryVersion: row.binary_version,
    updateId: row.update_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastLaunchDay: row.last_launch_day,
    tokenError: row.token_error,
  }))
  return { items, next: rows.length > PAGE ? (page.at(-1)?.install_id ?? null) : null }
}
